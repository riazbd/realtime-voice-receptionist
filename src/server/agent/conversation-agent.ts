import { randomUUID } from "node:crypto";
import { describeActivity } from "./activity.js";
import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { LlmMessage, LlmProvider, LlmToolCall } from "../providers/llm/types.js";
import { LlmError } from "../providers/llm/types.js";
import type { TtsProvider } from "../providers/tts/types.js";
import type { PhoneChannel } from "../providers/telephony/types.js";
import { linkTimeout } from "../providers/http.js";
import { selectToolSchemas } from "../tools/schemas.js";
import type { ToolCall, ToolExecutor, ToolResult } from "../tools/executor.js";
import { AsyncQueue } from "./async-queue.js";
import { SentenceChunker, speechSegments, splitClauses } from "./sentences.js";
import { closingLine, FILLER_TOOLS, LOOKUP_FILLERS, pickFiller } from "./phrases.js";
import type { ConversationHistory } from "./history.js";
import type { Guardrails } from "../domain/guardrails.js";
import { formatClinicTime } from "../domain/time.js";
import type { TurnTimings } from "../../shared/protocol.js";

const MAX_TOOL_ROUNDS = 3;
const TTS_SENTENCE_TIMEOUT_MS = 20_000;
const MAX_SPOKEN_SENTENCES = 2;
const MAX_SPOKEN_WORDS = 45;

/**
 * Phrases that assert a booking already exists. If no `book_appointment` result
 * in this turn said `booked: true`, saying one of these is a hallucination: the
 * model saw availability or a needs-confirmation token and skipped ahead.
 */
const BOOKING_CLAIM =
  /\b(i'?ve|i have|we'?ve|we have)\s+(just\s+)?(booked|scheduled|reserved|got you down)\b|\byou'?re\s+(all set|booked|confirmed|scheduled)\b|\byour\s+appointment\s+is\s+(confirmed|booked|set)\b|\bit'?s\s+(all\s+set|confirmed|booked)\b/i;

export interface ToolEventNotice {
  tool: string;
  args: unknown;
  ok: boolean;
  summary: string;
  /** Plain-English line for people watching the call (see activity.ts). */
  label: string;
  ms: number;
  at: string;
}

export interface BargeInDetailNotice {
  utteranceId: string;
  generated: string;
  heard: string;
  playedMs: number;
}

export interface AgentDependencies {
  callId: string;
  callerNumber: string | undefined;
  config: AppConfig;
  logger: Logger;
  llm: LlmProvider;
  tts: TtsProvider;
  channel: PhoneChannel;
  history: ConversationHistory;
  tools: ToolExecutor;
  guardrails: Guardrails;
  systemPrompt: string;
  onToolEvent?: (event: ToolEventNotice) => void;
  onBargeIn?: (detail: BargeInDetailNotice) => void;
}

interface TurnOptions {
  turnId: string | null;
  sttMs: number | null;
  turnStartedAt: number;
}

interface TtsStats {
  startedAt: number;
  firstAudioAt: number | null;
  /** When the first real (non-filler) sentence reached TTS, and when its audio came back. */
  answerStartedAt: number | null;
  firstAnswerAudioAt: number | null;
}

const FILLER_SET = new Set<string>(LOOKUP_FILLERS);

interface SentenceInfo {
  text: string;
  sentenceId: number;
  durationMs?: number;
}

interface ToolSnapshot {
  name: string;
  ok: boolean;
  data: Record<string, unknown> | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function availabilityTimes(data: Record<string, unknown>, tz: string): string[] {
  let source = data;
  const nextOpen = asRecord(data.nextOpen);
  if (data.closed && nextOpen) source = nextOpen;
  const slots = Array.isArray(source.slots) ? source.slots : [];
  const times: string[] = [];
  for (const slot of slots) {
    const iso = asRecord(slot)?.startsAt;
    if (typeof iso !== "string") continue;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) continue;
    const label = formatClinicTime(date, tz);
    if (!times.includes(label)) times.push(label);
  }
  return times.slice(0, 3);
}

function joinTimes(times: string[]): string {
  if (times.length <= 1) return times[0] ?? "";
  if (times.length === 2) return `${times[0]} or ${times[1]}`;
  return `${times.slice(0, -1).join(", ")}, or ${times[times.length - 1]}`;
}

/**
 * Deterministic reply built from the last tool result. Used only when the model
 * claimed a booking that no tool confirmed, so the caller still hears real
 * times (or the exact readback) instead of a hallucinated confirmation.
 */
function safeToolReply(snapshot: ToolSnapshot | null, tz: string): string | null {
  const data = snapshot?.data;
  if (!data) return null;
  if (snapshot.ok && data.booked === true && typeof data.when === "string") {
    return `You're all set for ${data.when}. Would you like a text confirmation?`;
  }
  if (typeof data.readback === "string" && data.readback.trim()) {
    return `${data.readback.trim().replace(/[.!?]+$/, "")}—does that sound right?`;
  }
  const times = availabilityTimes(data, tz);
  if (!times.length) return null;
  const prefix = data.closed ? "We're closed then, but " : "";
  return `${prefix}we have ${joinTimes(times)}. Which time works for you?`;
}

/**
 * Orchestrates one spoken reply: stream LLM text → sentence chunks → Piper →
 * PCM frames. TTS for sentence N runs while the model generates N+1.
 *
 * History is appended only after playback, so phase 4 can truncate on barge-in
 * without the model believing it said unheard text.
 */
export class ConversationAgent {
  private controller: AbortController | null = null;
  private queue: AsyncQueue<string> | null = null;
  /** Utterance id currently being spoken, for interrupt truncation. */
  private interruptedUtteranceId: string | null = null;
  /** Sentence texts per utterance, for barge-in truncation. */
  private utteranceSentences = new Map<string, SentenceInfo[]>();
  /** Sentence durations per utterance, for barge-in truncation. */
  private utteranceDurations = new Map<string, Map<number, number>>();
  /**
   * A booking that has a confirmation token but no clear "yes" yet. Kept across
   * turns so the final confirmation does not depend on the LLM being available
   * (the free tier rate-limits long calls).
   */
  private pendingBooking: { token: string; args: Record<string, unknown> } | null = null;
  /** True once an appointment is confirmed on this call; blocks a second booking. */
  private bookingCompleted = false;
  /** Rotates filler lines so the caller doesn't hear the same one twice in a row. */
  private fillerCount = 0;

  constructor(private readonly deps: AgentDependencies) {}

  async greet(text: string): Promise<void> {
    await this.speakText(text, { turnId: null, sttMs: null, turnStartedAt: performance.now() });
  }

  async speakCanned(text: string): Promise<void> {
    await this.speakText(text, { turnId: null, sttMs: null, turnStartedAt: performance.now() });
  }

  /**
   * Deterministic final step: when the previous tool round returned a
   * confirmation token and the caller now says yes, complete the booking in
   * code instead of asking the model to call the tool again.
   */
  private async tryAutoConfirm(options: TurnOptions): Promise<string | null> {
    if (this.bookingCompleted) return null;
    const pending = this.pendingBooking;
    if (!pending || !this.deps.guardrails.isAffirmative()) return null;
    this.pendingBooking = null;

    const toolCallId = `auto-${randomUUID()}`;
    const args = { ...pending.args, confirmationToken: pending.token };
    const started = performance.now();
    const result = await this.deps.tools.execute(
      { id: toolCallId, name: "book_appointment", args },
      {
        callId: this.deps.callId,
        turnId: options.turnId,
        toolCallId,
        callerNumber: this.deps.callerNumber,
        guardrails: this.deps.guardrails,
      },
    );
    const notice: ToolEventNotice = {
      tool: "book_appointment",
      args,
      ok: result.ok,
      summary: summarizeResult(result),
      label: describeActivity("book_appointment", args, result),
      ms: Math.round(performance.now() - started),
      at: new Date().toISOString(),
    };
    this.deps.history.addNote(`book_appointment → ${notice.summary}`);
    this.deps.onToolEvent?.(notice);
    this.deps.channel.send({ type: "tool_event", callId: this.deps.callId, ...notice });

    const data = asRecord(result.data);
    if (result.ok && data?.booked === true) {
      this.bookingCompleted = true;
      return safeToolReply({ name: "book_appointment", ok: true, data }, this.deps.config.clinicTz);
    }
    if (result.error === "slot_unavailable") return "I'm sorry, that time was just taken. What other day works for you?";
    // Anything else (expired confirmation, changed details): the outcome is in
    // the history note, so let the model sort it out with the caller.
    return null;
  }

  async respond(transcript: string, options: TurnOptions): Promise<{ timings: TurnTimings; toolCalls: number } | null> {
    if (this.controller?.signal.aborted) return null;

    const controller = new AbortController();
    this.controller = controller;
    const signal = controller.signal;

    const utteranceId = randomUUID();
    const queue = new AsyncQueue<string>();
    this.queue = queue;
    const ttsStats: TtsStats = { startedAt: 0, firstAudioAt: null, answerStartedAt: null, firstAnswerAudioAt: null };

    this.deps.history.appendUser(transcript);
    this.deps.guardrails.noteUser(transcript);
    this.deps.channel.send({ type: "assistant_start", utteranceId, ...turnFields(options.turnId) });

    const playback = this.playSentences(queue, utteranceId, signal, ttsStats);
    const autoConfirmed = await this.tryAutoConfirm(options);
    const messages = this.deps.history.buildMessages(this.deps.systemPrompt);
    if (this.bookingCompleted) {
      messages.push({
        role: "system",
        content: "An appointment is already confirmed on this call. Do not book again. If the caller agrees to a text, use send_sms.",
      });
    }
    if (this.deps.guardrails.shouldOfferHuman) {
      messages.push({ role: "system", content: "Two attempts failed. Offer a human briefly now." });
    }
    const llmStartedAt = performance.now();
    let firstTokenAt: number | null = null;
    let spoken = "";
    const spokenParts: string[] = [];
    let toolRounds = 0;
    let rateLimited = false;
    let bookingConfirmed = false;
    let lastSnapshot: ToolSnapshot | null = null;
    // One budget for the whole turn: only the final, post-tool answer is spoken.
    const budget = new ReplyBudget(MAX_SPOKEN_SENTENCES, MAX_SPOKEN_WORDS);
    // Queue a sentence for TTS; long ones go as clauses so audio starts sooner.
    const speak = (sentence: string): void => {
      for (const segment of splitClauses(sentence)) queue.push(segment);
    };
    let claimDropped = false;
    let fillerText = "";
    /** Budget + booking-claim guard for one sentence of a final answer. */
    const acceptFinal = (sentence: string): void => {
      if (claimDropped) return;
      if (!bookingConfirmed && BOOKING_CLAIM.test(sentence)) {
        claimDropped = true;
        const fallback =
          safeToolReply(lastSnapshot, this.deps.config.clinicTz) ??
          "Nothing is booked yet—let me confirm the details first. What day and time works for you?";
        this.deps.logger.warn("dropped unconfirmed booking claim", { turnId: options.turnId, tool: lastSnapshot?.name });
        this.deps.channel.send({ type: "assistant_delta", utteranceId, text: fallback });
        for (const part of speechSegments(fallback)) queue.push(part);
        spokenParts.push(fallback);
        return;
      }
      const allowed = budget.add(sentence);
      if (allowed) {
        speak(allowed);
        spokenParts.push(allowed);
      }
    };

    try {
      while (!autoConfirmed) {
        const chunker = new SentenceChunker();
        const toolCalls: ToolCall[] = [];
        const roundSentences: string[] = [];
        // After a tool result no tools are offered, so this round can only be
        // the final answer: stream each sentence to TTS as soon as it is
        // complete instead of waiting for the whole reply. The first round may
        // still turn into a tool call, so its prose is held back.
        const streamToTts = toolRounds > 0;

        for await (const event of this.deps.llm.stream({
          messages,
          // Tools only on the first round, and only the ones this caller's
          // words point at. After a tool result the model just needs to phrase
          // the answer; omitting the schemas keeps the free tier's 8K
          // tokens/minute budget from running dry, and prevents it from
          // booking before the caller has confirmed.
          tools: toolRounds === 0 ? selectToolSchemas(transcript, this.bookingCompleted) : [],
          signal,
          maxTokens: this.deps.config.llmMaxTokens,
        })) {
          if (signal.aborted) break;
          if (event.type === "text") {
            if (firstTokenAt === null) firstTokenAt = performance.now();
            this.deps.channel.send({ type: "assistant_delta", utteranceId, text: event.text });
            const sentences = chunker.push(event.text);
            if (streamToTts) for (const sentence of sentences) acceptFinal(sentence);
            else roundSentences.push(...sentences);
          } else if (event.type === "tool_call") {
            toolCalls.push({
              id: event.id,
              name: event.name,
              args: event.args,
              rawArguments: event.rawArguments,
              parseError: event.parseError,
            });
          }
        }
        if (streamToTts) for (const sentence of chunker.flush()) acceptFinal(sentence);
        else roundSentences.push(...chunker.flush());

        if (signal.aborted) break;

        if (toolCalls.length === 0) {
          // Final answer, capped to one question / two sentences. If any
          // sentence claims a booking that never happened, the whole reply is
          // replaced: keeping only the trailing question would leave a dangling
          // "Does that work?" after a booking that does not exist.
          if (!streamToTts) {
            const claimed = !bookingConfirmed && roundSentences.some((sentence) => BOOKING_CLAIM.test(sentence));
            for (const sentence of claimed ? roundSentences.filter((x) => BOOKING_CLAIM.test(x)).slice(0, 1) : roundSentences) {
              acceptFinal(sentence);
            }
          }
          break;
        }

        // Tool round. Discard any prose the model emitted before the tool call:
        // it often role-plays the caller ("My phone number is...") or answers
        // before it has the real availability. Only the post-tool answer is
        // spoken, so the caller never hears the hallucinated dialogue.
        if (toolRounds >= MAX_TOOL_ROUNDS - 1) {
          this.deps.logger.warn("tool round limit reached", { turnId: options.turnId });
          break;
        }

        // A lookup means a database call plus a second LLM round before the
        // answer exists. Acknowledge right away (cached audio, ~0 ms TTS)
        // instead of leaving the caller in silence.
        if (!fillerText && toolCalls.some((call) => FILLER_TOOLS.has(call.name))) {
          fillerText = pickFiller(this.fillerCount++);
          this.deps.channel.send({ type: "assistant_delta", utteranceId, text: `${fillerText} ` });
          queue.push(fillerText);
        }

        const assistantToolCalls: LlmToolCall[] = toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.rawArguments ?? JSON.stringify(call.args ?? {}) },
          ...(call.extraContent !== undefined ? { extra_content: call.extraContent } : {}),
        }));
        messages.push({ role: "assistant", content: null, tool_calls: assistantToolCalls });

        for (const call of toolCalls) {
          const toolStarted = performance.now();
          const result = await this.deps.tools.execute(call, {
            callId: this.deps.callId,
            turnId: options.turnId,
            toolCallId: call.id,
            callerNumber: this.deps.callerNumber,
            guardrails: this.deps.guardrails,
          });
          const toolMs = Math.round(performance.now() - toolStarted);
          const summary = summarizeResult(result);
          const snapshot: ToolSnapshot = {
            name: call.name,
            ok: result.ok,
            data: asRecord(result.data),
          };
          lastSnapshot = snapshot;
          if (snapshot.ok && snapshot.data?.booked === true) {
            bookingConfirmed = true;
            this.bookingCompleted = true;
            this.pendingBooking = null;
          }
          if (
            snapshot.ok &&
            snapshot.data?.needs_confirmation === true &&
            typeof snapshot.data.token === "string"
          ) {
            const args = asRecord(call.args) ?? {};
            this.pendingBooking = { token: snapshot.data.token, args };
          }
          this.deps.history.addNote(`${call.name} → ${summary}`);
          const toolNotice: ToolEventNotice = {
            tool: call.name,
            args: call.args,
            ok: result.ok,
            summary,
            label: describeActivity(call.name, call.args, result),
            ms: toolMs,
            at: new Date().toISOString(),
          };
          this.deps.onToolEvent?.(toolNotice);
          this.deps.channel.send({
            type: "tool_event",
            callId: this.deps.callId,
            ...toolNotice,
          });
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: JSON.stringify(result),
          });
        }
        toolRounds += 1;

        // Hanging up needs no second round: speak the goodbye the model wrote
        // alongside the call, or the cached sign-off, and finish the turn.
        if (toolCalls.every((call) => call.name === "end_call")) {
          const goodbye = roundSentences.filter((sentence) => sentence.trim());
          if (goodbye.length) {
            for (const sentence of goodbye) acceptFinal(sentence);
          } else {
            const line = closingLine(this.deps.config.clinicName);
            this.deps.channel.send({ type: "assistant_delta", utteranceId, text: line });
            for (const part of speechSegments(line)) queue.push(part);
            spokenParts.push(line);
          }
          break;
        }
      }
    } catch (error) {
      if (!signal.aborted) {
        rateLimited = error instanceof LlmError && error.code === "rate_limited";
        this.deps.logger.warn("llm turn failed", {
          turnId: options.turnId,
          error: error instanceof Error ? error.message : String(error),
        });
        this.deps.channel.send({
          type: "error",
          code: rateLimited ? "llm_rate_limited" : "llm_failed",
          message: rateLimited
            ? "The language service is rate limited."
            : "The language service had a problem.",
          recoverable: true,
        });
      }
    }

    if (autoConfirmed) {
      this.deps.channel.send({ type: "assistant_delta", utteranceId, text: autoConfirmed });
      for (const part of speechSegments(autoConfirmed)) queue.push(part);
      spokenParts.push(autoConfirmed);
    }
    spoken = spokenParts.join(" ").trim();
    if (!spoken && !signal.aborted) {
      // If a tool already produced a real answer, speak that instead of a bare
      // apology. A rate-limited turn can still move the booking forward.
      spoken =
        safeToolReply(lastSnapshot, this.deps.config.clinicTz) ??
        (rateLimited
          ? "I'm sorry, I'm getting a lot of calls right now. Could you give me a few seconds and try again?"
          : "Sorry, I'm having trouble on my end. Could you say that again?");
      this.deps.channel.send({ type: "assistant_delta", utteranceId, text: spoken });
      for (const part of speechSegments(spoken)) queue.push(part);
    }
    queue.close();
    await playback;

    // If barge-in truncated history, the heard text was already appended.
    if (this.interruptedUtteranceId === utteranceId) {
      this.interruptedUtteranceId = null;
    } else if (spoken.trim()) {
      this.deps.history.appendAssistant(fillerText ? `${fillerText} ${spoken.trim()}` : spoken.trim());
      this.deps.guardrails.noteAssistant(spoken);
    }

    const timings = {
      sttMs: options.sttMs,
      llmFirstTokenMs: firstTokenAt === null ? null : Math.round(firstTokenAt - llmStartedAt),
      // TTS cost of the answer itself; a cached filler would read ~0 ms.
      ttsFirstAudioMs:
        ttsStats.firstAnswerAudioAt !== null && ttsStats.answerStartedAt !== null
          ? Math.round(ttsStats.firstAnswerAudioAt - ttsStats.answerStartedAt)
          : ttsStats.firstAudioAt === null
            ? null
            : Math.round(ttsStats.firstAudioAt - ttsStats.startedAt),
      totalMs:
        ttsStats.firstAudioAt === null
          ? Math.round(performance.now() - options.turnStartedAt)
          : Math.round(ttsStats.firstAudioAt - options.turnStartedAt),
      answerMs:
        ttsStats.firstAnswerAudioAt === null ? null : Math.round(ttsStats.firstAnswerAudioAt - options.turnStartedAt),
    };

    this.deps.channel.send({
      type: "assistant_end",
      utteranceId,
      ...turnFields(options.turnId),
      text: fillerText ? `${fillerText} ${spoken.trim()}`.trim() : spoken.trim(),
      timings,
    });

    this.deps.logger.info("turn complete", {
      callId: this.deps.callId,
      turnId: options.turnId,
      ...timings,
      chars: spoken.trim().length,
    });

    if (this.queue === queue) this.queue = null;

    return { timings, toolCalls: toolRounds };
  }

  /** Abort in-flight LLM and TTS work (hangup, or phase 4 barge-in). */
  stop(): void {
    this.controller?.abort();
    this.controller = null;
    this.queue?.close();
    this.queue = null;
  }

  /**
   * Barge-in: abort the in-flight turn, cancel pending LLM/TTS work, and keep
   * only what the caller actually heard in history.
   */
  interrupt(utteranceId: string, sentenceId: number, playedMs: number): void {
    this.interruptedUtteranceId = utteranceId;
    this.stop();

    const sentences = this.utteranceSentences.get(utteranceId) ?? [];
    const durations = this.utteranceDurations.get(utteranceId);

    let heard = "";
    for (let i = 0; i < sentences.length; i++) {
      const info = sentences[i];
      if (!info) continue;
      if (i < sentenceId) {
        // Fully played sentences are kept verbatim.
        heard += (heard ? " " : "") + info.text;
      } else if (i === sentenceId) {
        // Current sentence: keep the proportion that was actually heard.
        const durationMs = durations?.get(sentenceId) ?? estimateDuration(info.text);
        const proportion = Math.min(1, Math.max(0, playedMs) / durationMs);
        const heardChars = Math.round(info.text.length * proportion);
        const chunk = info.text.slice(0, heardChars);
        // Cut at a word boundary so we don't midsyllable.
        const lastSpace = chunk.lastIndexOf(" ");
        heard += (heard ? " " : "") + (lastSpace > 0 && heardChars < info.text.length ? chunk.slice(0, lastSpace) : chunk);
      } else {
        // Not yet played — discard.
        break;
      }
    }

    if (heard.trim()) {
      this.deps.history.appendAssistant(heard.trim());
      this.deps.guardrails.noteAssistant(heard);
    }

    const generated = sentences.map((s) => s.text).join(" ").trim();
    if (generated) {
      const detail: BargeInDetailNotice = {
        utteranceId,
        generated,
        heard: heard.trim(),
        playedMs,
      };
      this.deps.onBargeIn?.(detail);
      this.deps.channel.send({ type: "barge_in_detail", ...detail });
    }

    this.utteranceSentences.delete(utteranceId);
    this.utteranceDurations.delete(utteranceId);
  }

  private async speakText(text: string, options: TurnOptions): Promise<void> {
    if (this.controller?.signal.aborted) return;

    const controller = new AbortController();
    this.controller = controller;
    const signal = controller.signal;
    const utteranceId = randomUUID();
    const queue = new AsyncQueue<string>();
    this.queue = queue;
    const stats: TtsStats = { startedAt: 0, firstAudioAt: null, answerStartedAt: null, firstAnswerAudioAt: null };

    this.deps.channel.send({ type: "assistant_start", utteranceId, ...turnFields(options.turnId) });
    this.deps.channel.send({ type: "assistant_delta", utteranceId, text });

    const chunker = new SentenceChunker();
    for (const sentence of chunker.push(text)) queue.push(sentence);
    for (const sentence of chunker.flush()) queue.push(sentence);
    queue.close();

    const playback = this.playSentences(queue, utteranceId, signal, stats);
    await playback;

    if (this.interruptedUtteranceId === utteranceId) {
      this.interruptedUtteranceId = null;
    } else {
      this.deps.history.appendAssistant(text);
      this.deps.guardrails.noteAssistant(text);
    }

    const timings = {
      sttMs: null,
      llmFirstTokenMs: null,
      ttsFirstAudioMs:
        stats.firstAudioAt === null ? null : Math.round(stats.firstAudioAt - stats.startedAt),
      totalMs:
        stats.firstAudioAt === null
          ? null
          : Math.round(stats.firstAudioAt - options.turnStartedAt),
    };
    this.deps.channel.send({
      type: "assistant_end",
      utteranceId,
      ...turnFields(options.turnId),
      text,
      timings,
    });

    if (this.queue === queue) this.queue = null;
  }

  private async playSentences(
    queue: AsyncQueue<string>,
    utteranceId: string,
    signal: AbortSignal,
    stats: TtsStats,
  ): Promise<void> {
    let sentenceId = 0;
    let reportedError = false;
    const sentenceInfos: SentenceInfo[] = [];
    const durations = new Map<number, number>();
    this.utteranceSentences.set(utteranceId, sentenceInfos);
    this.utteranceDurations.set(utteranceId, durations);

    for await (const raw of queue) {
      if (signal.aborted) break;
      const text = raw.trim();
      if (!text) continue;

      // Measure TTS from the moment it has text, not from turn start (which
      // would silently include LLM time).
      if (stats.startedAt === 0) stats.startedAt = performance.now();
      if (stats.answerStartedAt === null && !FILLER_SET.has(text)) stats.answerStartedAt = performance.now();
      sentenceInfos.push({ text, sentenceId });

      const scoped = linkTimeout(signal, TTS_SENTENCE_TIMEOUT_MS);
      let audioStarted = false;
      let bytes = 0;
      let sampleRate = 0;

      try {
        for await (const chunk of this.deps.tts.synthesize(text, { signal: scoped.signal })) {
          if (!audioStarted) {
            sampleRate = chunk.sampleRate;
            this.deps.channel.send({
              type: "tts_start",
              utteranceId,
              sentenceId,
              text,
              sampleRate,
              channels: 1,
              encoding: "s16le",
            });
            audioStarted = true;
          }
          bytes += chunk.pcm.byteLength;
          this.deps.channel.sendAudio(chunk.pcm);
          if (stats.firstAudioAt === null) stats.firstAudioAt = performance.now();
          if (stats.firstAnswerAudioAt === null && !FILLER_SET.has(text)) stats.firstAnswerAudioAt = performance.now();
        }

        if (audioStarted) {
          const durationMs = sampleRate > 0 ? Math.round((bytes / 2 / sampleRate) * 1000) : 0;
          durations.set(sentenceId, durationMs);
          this.deps.channel.send({
            type: "tts_end",
            utteranceId,
            sentenceId,
            durationMs,
            bytes,
          });
        }
      } catch (error) {
        if (!signal.aborted && !reportedError) {
          reportedError = true;
          this.deps.logger.warn("tts sentence failed", {
            utteranceId,
            sentenceId,
            error: error instanceof Error ? error.message : String(error),
            timedOut: scoped.timedOut(),
          });
          this.deps.channel.send({
            type: "error",
            code: "tts_failed",
            message: "Voice playback had a problem.",
            recoverable: true,
          });
        }
      } finally {
        scoped.dispose();
      }

      if (audioStarted) sentenceId += 1;
    }
  }
}

function summarizeResult(result: ToolResult): string {
  if (!result.ok) {
    const payload = `ok=false ${result.error ?? "error"}${result.message ? `: ${result.message}` : ""}`;
    return payload.slice(0, 220);
  }
  const data = result.data as Record<string, unknown> | null | undefined;
  if (data && typeof data === "object" && "resolvedFor" in data) {
    const slots = Array.isArray(data.slots) ? data.slots.length : 0;
    const count = typeof data.count === "number" ? data.count : slots;
    const closed = data.closed ? " (closed)" : "";
    const when = typeof data.timeOfDay === "string" ? data.timeOfDay : "any time";
    const nextOpen = data.nextOpen as Record<string, unknown> | undefined;
    const next = nextOpen?.resolvedFor ? `; next open ${String(nextOpen.resolvedFor)}` : "";
    return `ok=true ${String(data.resolvedFor)}${closed} ${when}: ${count} slots${next}`.slice(0, 220);
  }
  return `ok=true ${JSON.stringify(result.data ?? null)}`.slice(0, 220);
}

function turnFields(turnId: string | null): { turnId?: string } {
  return turnId ? { turnId } : {};
}

/** Rough chars-per-second estimate for English speech (~13 char/s). */
function estimateDuration(text: string): number {
  return Math.max(300, Math.round((text.length / 13) * 1000));
}

/**
 * Hard cap on how much a single LLM round may say. The model occasionally
 * role-plays the rest of the call in one completion ("How about Monday? Great,
 * Alex. Just to confirm... May I have your phone number?..."). A phone agent
 * must never say all of that, so we stop after two sentences or the first
 * question, whichever comes first.
 */
class ReplyBudget {
  private readonly sentences: string[] = [];
  private words = 0;
  private closed = false;

  constructor(
    private readonly maxSentences: number,
    private readonly maxWords: number,
  ) {}

  add(sentence: string): string | null {
    if (this.closed) return null;
    const text = sentence.trim();
    if (!text) return null;
    if (this.sentences.length >= this.maxSentences) {
      this.closed = true;
      return null;
    }

    const words = text.split(/\s+/).filter(Boolean);
    const remaining = this.maxWords - this.words;
    if (remaining <= 0) {
      this.closed = true;
      return null;
    }

    // Truncate a long list instead of dropping the whole reply (which would
    // make the agent say "sorry, trouble on my end" for a valid answer).
    const truncated = words.length > remaining;
    const out = truncated ? words.slice(0, remaining).join(" ") : text;
    this.sentences.push(out);
    this.words += out.split(/\s+/).filter(Boolean).length;
    // One question per reply: anything after the first question is dropped.
    if (truncated || out.includes("?")) this.closed = true;
    return out;
  }
}
