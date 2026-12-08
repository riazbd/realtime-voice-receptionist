import type { RawData, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { SttProvider, StreamingSttSession } from "../providers/stt/types.js";
import { SttError } from "../providers/stt/types.js";
import type { LlmProvider } from "../providers/llm/types.js";
import type { TtsProvider } from "../providers/tts/types.js";
import type { ToolExecutor } from "../tools/executor.js";
import { unavailableTools } from "../tools/executor.js";
import { Guardrails } from "../domain/guardrails.js";
import type { Database } from "../db/pool.js";
import { BrowserWsChannel } from "../providers/telephony/browser-ws.js";
import { ConversationAgent } from "../agent/conversation-agent.js";
import { ConversationHistory } from "../agent/history.js";
import { buildSystemPrompt } from "../agent/prompt.js";
import { inboundGreeting, SILENCE_PROMPTS } from "../agent/phrases.js";
import {
  decodeClientMessage,
  type ClientMessage,
  type ErrorCode,
  type ServerMessage,
  type TurnTimings,
} from "../../shared/protocol.js";
import { parseWav, WavError, TARGET_SAMPLE_RATE } from "../../shared/wav.js";
import type { DashboardHub } from "./dashboard.js";

const STT_TIMEOUT_MS = 25_000;
const MIN_UTTERANCE_MS = 250;
const MAX_UTTERANCE_MS = 60_000;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
/** Re-prompt a quiet caller twice, then say goodbye. A browser caller may be reading the screen, so the first wait is long. */
const SILENCE_WAITS_MS = [25_000, 20_000, 20_000] as const;
const TIME_LIMIT_LINE = "We've reached the time limit for a demo call. Thanks so much for calling, goodbye!";
const CLINIC_MUTATING_TOOLS = new Set(["book_appointment", "reschedule", "take_message", "send_sms"]);

/** Test hooks: shorter silence and call-length timers. */
export interface BrowserCallTiming {
  silenceWaitsMs?: readonly number[];
  callLimitMs?: number;
}

interface PendingUtterance {
  turnId: string;
  sampleRate: number;
  receivedAt: number;
}

/**
 * One phone call over one WebSocket. Supports both continuous streaming STT
 * (Deepgram Nova-3) and utterance-level WAV uploads (Groq Whisper / Mock),
 * plus simulated text utterances for mic-free demos.
 */
export class PhoneSession {
  private callId: string | null = null;
  private callerNumber: string | undefined;
  private pending: PendingUtterance | null = null;
  private streamingAudio = false;
  private sttStream: StreamingSttSession | null = null;
  private queue: Promise<void> = Promise.resolve();
  private sttAbort: AbortController | null = null;
  private ended = false;
  private readonly channel: BrowserWsChannel;
  private readonly history = new ConversationHistory();
  private readonly guardrails = new Guardrails();
  private silenceTimer: NodeJS.Timeout | null = null;
  private callTimer: NodeJS.Timeout | null = null;
  private silenceStage = 0;
  private agent: ConversationAgent | null = null;
  private turnIndex = 0;

  constructor(
    private readonly socket: WebSocket,
    private readonly deps: {
      config: AppConfig;
      logger: Logger;
      stt: SttProvider;
      llm: LlmProvider;
      tts: TtsProvider;
      hub: DashboardHub;
      tools?: ToolExecutor;
      db?: Database | null;
      timing?: BrowserCallTiming;
    },
  ) {
    this.channel = new BrowserWsChannel(socket, deps.logger);

    this.socket.on("message", (data, isBinary) => {
      if (isBinary) this.onBinary(data);
      else this.onText(data.toString());
    });
    this.socket.on("close", () => this.dispose("socket_closed"));
    this.socket.on("error", (error) => {
      this.deps.logger.warn("phone socket error", { callId: this.callId, error: String(error) });
      this.dispose("socket_error");
    });
  }

  private onText(raw: string): void {
    const decoded = decodeClientMessage(raw);
    if (!decoded.ok) {
      this.sendError("bad_protocol", decoded.error, true);
      return;
    }
    const message = decoded.message;
    switch (message.type) {
      case "call_start":
        this.startCall(message);
        break;
      case "audio_utterance":
        this.expectAudio(message);
        break;
      case "audio_stream_start":
        this.startAudioStream(message);
        break;
      case "audio_stream_stop":
        this.stopAudioStream();
        break;
      case "simulate_utterance":
        this.handleSimulatedUtterance(message.text);
        break;
      case "interrupt":
        this.handleInterrupt(message);
        break;
      case "hangup":
        this.endCall("hangup");
        break;
      case "ping":
        this.send({ type: "pong", t: message.t });
        break;
    }
  }

  private handleInterrupt(message: Extract<ClientMessage, { type: "interrupt" }>): void {
    if (!this.callId) {
      this.sendError("not_in_call", "send call_start before interrupt", true);
      return;
    }
    const agent = this.agent;
    if (!agent) return;
    agent.interrupt(message.utteranceId, message.sentenceId, message.playedMs);
    this.deps.logger.info("barge-in interrupt", {
      callId: this.callId,
      utteranceId: message.utteranceId,
      sentenceId: message.sentenceId,
      playedMs: message.playedMs,
    });
  }

  private startCall(message: Extract<ClientMessage, { type: "call_start" }>): void {
    if (this.callId) {
      this.sendError("bad_protocol", "call already started", true);
      return;
    }
    this.callId = randomUUID();
    const callId = this.callId;
    this.callerNumber = message.callerNumber;
    void this.deps.db
      ?.query("INSERT INTO calls (id, caller_number) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
        callId,
        this.callerNumber ?? null,
      ])
      .catch((error: unknown) => this.deps.logger.warn("call row insert failed", { error: String(error) }));

    this.agent = new ConversationAgent({
      callId,
      callerNumber: this.callerNumber,
      config: this.deps.config,
      logger: this.deps.logger,
      llm: this.deps.llm,
      tts: this.deps.tts,
      channel: this.channel,
      history: this.history,
      tools: this.deps.tools ?? unavailableTools,
      guardrails: this.guardrails,
      systemPrompt: buildSystemPrompt(this.deps.config, this.callerNumber),
      onToolEvent: (evt) => {
        this.deps.hub.publish({
          kind: "tool_call",
          callId,
          tool: evt.tool,
          ok: evt.ok,
          ms: evt.ms,
          summary: evt.summary,
          label: evt.label,
          at: evt.at,
        });
        if (evt.ok && CLINIC_MUTATING_TOOLS.has(evt.tool)) {
          this.deps.hub.publish({ kind: "clinic_updated", reason: evt.tool, at: evt.at });
        }
      },
      onBargeIn: (detail) => {
        this.deps.hub.publish({
          kind: "barge_in",
          callId,
          utteranceId: detail.utteranceId,
          generated: detail.generated,
          heard: detail.heard,
          playedMs: detail.playedMs,
          at: new Date().toISOString(),
        });
      },
    });

    const wantStreaming =
      message.mode !== "utterance" && typeof this.deps.stt.openStream === "function";

    const greeting = inboundGreeting(this.deps.config.clinicName);

    this.deps.logger.info("call started", { callId, sttMode: wantStreaming ? "streaming" : "utterance" });
    this.send({
      type: "call_started",
      callId,
      greeting,
      providers: {
        stt: `${this.deps.stt.name}/${this.deps.stt.model}`,
        llm: this.deps.llm.name,
        tts: this.deps.tts.name,
      },
      sttMode: wantStreaming ? "streaming" : "utterance",
      twilioNumber: this.deps.config.twilioPhoneNumber || undefined,
    });
    this.deps.hub.publish({
      kind: "call_started",
      callId,
      channel: "browser",
      at: new Date().toISOString(),
    });

    const agent = this.agent;
    this.enqueue(async () => {
      await agent?.speakCanned(greeting);
      this.armSilence();
    });

    const limitMs = this.deps.timing?.callLimitMs ?? this.deps.config.maxCallSeconds * 1000;
    if (limitMs > 0) {
      // Queued behind any reply in progress, so Riley finishes her sentence first.
      this.callTimer = setTimeout(() => this.enqueue(() => this.sayGoodbye(TIME_LIMIT_LINE, "time_limit")), limitMs);
    }
  }

  private startAudioStream(message: Extract<ClientMessage, { type: "audio_stream_start" }>): void {
    const callId = this.callId;
    if (!callId) {
      this.sendError("not_in_call", "send call_start before audio_stream_start", true);
      return;
    }
    if (!this.deps.stt.openStream) {
      this.sendError("bad_protocol", "active STT provider does not support streaming", true);
      return;
    }
    this.sttStream?.close();
    this.streamingAudio = true;
    this.sttStream = this.deps.stt.openStream({
      encoding: "linear16",
      sampleRate: message.sampleRate,
      callbacks: {
        onSpeechStarted: () => {
          this.clearSilence();
        },
        onInterim: (text) => {
          if (!this.ended) this.send({ type: "stt_interim", text, isFinal: false });
        },
        onFinal: ({ text, sttMs, audioMs }) => {
          if (this.ended || !this.callId) return;
          this.clearSilence();
          const turnId = randomUUID();
          const turnStartedAt = performance.now() - sttMs;
          this.enqueue(() => this.processTranscript(callId, turnId, text, sttMs, audioMs, turnStartedAt));
        },
        onError: (err) => {
          this.deps.logger.warn("streaming stt error", { callId, code: err.code, message: err.message });
          this.sendError(
            err.code === "rate_limited" ? "stt_rate_limited" : "stt_failed",
            err.message,
            true,
          );
        },
      },
    });
  }

  private stopAudioStream(): void {
    this.streamingAudio = false;
    this.sttStream?.finalize();
    this.sttStream?.close();
    this.sttStream = null;
  }

  private handleSimulatedUtterance(text: string): void {
    const callId = this.callId;
    if (!callId) {
      this.sendError("not_in_call", "send call_start before simulate_utterance", true);
      return;
    }
    this.clearSilence();
    const turnId = randomUUID();
    const turnStartedAt = performance.now();
    this.enqueue(() => this.processTranscript(callId, turnId, text, 0, 0, turnStartedAt));
  }

  private expectAudio(message: Extract<ClientMessage, { type: "audio_utterance" }>): void {
    if (!this.callId) {
      this.sendError("not_in_call", "send call_start before audio", true);
      return;
    }
    if (message.sampleRate !== TARGET_SAMPLE_RATE) {
      this.sendError(
        "bad_audio",
        `expected ${TARGET_SAMPLE_RATE} Hz audio, got ${message.sampleRate} Hz`,
        true,
      );
      return;
    }
    if (this.pending) {
      this.sendError("bad_protocol", "previous audio frame was never delivered", true);
    }
    this.pending = {
      turnId: message.turnId,
      sampleRate: message.sampleRate,
      receivedAt: performance.now(),
    };
  }

  private onBinary(data: RawData): void {
    this.clearSilence();
    const callId = this.callId;
    if (!callId) {
      this.sendError("not_in_call", "send call_start before audio", true);
      return;
    }

    if (this.streamingAudio && this.sttStream && !this.pending) {
      this.sttStream.sendAudio(new Uint8Array(data as Buffer));
      return;
    }

    const pending = this.pending;
    if (!pending) {
      this.sendError("bad_protocol", "audio arrived without metadata", true);
      return;
    }
    this.pending = null;

    const bytes = new Uint8Array(data as Buffer);
    if (bytes.byteLength > MAX_AUDIO_BYTES) {
      this.sendError("bad_audio", "utterance too large", true);
      return;
    }

    let info;
    try {
      info = parseWav(bytes);
    } catch (error) {
      const message = error instanceof WavError ? error.message : "unreadable audio";
      this.deps.logger.warn("rejected audio", { callId, reason: message });
      this.sendError("bad_audio", message, true);
      return;
    }

    if (info.sampleRate !== TARGET_SAMPLE_RATE) {
      this.sendError("bad_audio", `WAV is ${info.sampleRate} Hz, expected ${TARGET_SAMPLE_RATE} Hz`, true);
      return;
    }
    if (info.durationMs < MIN_UTTERANCE_MS) {
      this.sendError("bad_audio", "utterance too short", true);
      return;
    }
    if (info.durationMs > MAX_UTTERANCE_MS) {
      this.sendError("bad_audio", "utterance too long", true);
      return;
    }

    this.enqueue(() =>
      this.handleUtterance(callId, pending.turnId, bytes, info.durationMs, pending.receivedAt),
    );
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error) => {
      this.deps.logger.error("turn task crashed", {
        callId: this.callId,
        error: error instanceof Error ? error.stack : String(error),
      });
    });
  }

  private async handleUtterance(
    callId: string,
    turnId: string,
    wav: Uint8Array,
    audioMs: number,
    turnStartedAt: number,
  ): Promise<void> {
    if (this.ended || this.callId !== callId) return;

    const controller = new AbortController();
    this.sttAbort = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, STT_TIMEOUT_MS);

    const started = performance.now();
    let result: { text: string; ms: number };
    try {
      result = await this.deps.stt.transcribe({ wav, signal: controller.signal });
    } catch (error) {
      if (this.ended) return;
      if (timedOut) {
        this.sendError("stt_failed", "transcription timed out, please try again", true);
        return;
      }
      if (error instanceof SttError) {
        const code: ErrorCode = error.code === "rate_limited" ? "stt_rate_limited" : "stt_failed";
        const expectedKey =
          this.deps.stt.name === "deepgram" ? "DEEPGRAM_API_KEY" : "GROQ_API_KEY";
        const message =
          error.code === "rate_limited"
            ? "The transcription service is rate limited. Please try again in a few seconds."
            : error.code === "auth"
              ? `The transcription service rejected the API key. Check ${expectedKey}.`
              : `Transcription failed: ${error.message}`;
        this.deps.logger.warn("stt failed", { callId, code: error.code, status: error.status });
        this.sendError(code, message, true);
        this.deps.hub.publish({
          kind: "error",
          callId,
          code: error.code,
          message: error.message,
          at: new Date().toISOString(),
        });
        return;
      }
      this.deps.logger.error("unexpected stt error", {
        callId,
        error: error instanceof Error ? error.stack : String(error),
      });
      await this.safeSpeak("Sorry, I had trouble hearing that. Could you try again?");
      return;
    } finally {
      clearTimeout(timer);
      if (this.sttAbort === controller) this.sttAbort = null;
    }

    if (this.ended || this.callId !== callId) return;
    const wallMs = Math.round(performance.now() - started);
    await this.processTranscript(callId, turnId, result.text, wallMs, audioMs, turnStartedAt);
  }

  private async processTranscript(
    callId: string,
    turnId: string,
    text: string,
    sttMs: number,
    audioMs: number,
    turnStartedAt: number,
  ): Promise<void> {
    if (this.ended || this.callId !== callId) return;

    this.deps.logger.info("transcribed", {
      callId,
      turnId,
      sttMs,
      audioMs,
      chars: text.length,
    });
    this.send({
      type: "stt_result",
      turnId,
      text,
      sttMs,
      audioMs,
      provider: this.deps.stt.name,
    });
    this.deps.hub.publish({
      kind: "stt_result",
      callId,
      turnId,
      text,
      sttMs,
      audioMs,
      at: new Date().toISOString(),
    });

    if (!text.trim()) {
      await this.safeSpeak("Sorry, I didn't catch that. Could you say that again?");
      return;
    }

    const agent = this.agent;
    if (!agent) return;
    const turnResult = await agent.respond(text, {
      turnId,
      sttMs,
      turnStartedAt,
    });
    if (turnResult) {
      const { timings, toolCalls } = turnResult;
      this.turnIndex += 1;
      await this.recordTurnMetrics(callId, turnId, text, timings, toolCalls);
      this.deps.hub.publish({
        kind: "turn_complete",
        callId,
        turnId,
        text,
        sttMs: timings.sttMs,
        llmTtftMs: timings.llmFirstTokenMs,
        ttsFirstAudioMs: timings.ttsFirstAudioMs,
        totalMs: timings.totalMs,
        toolCalls,
        at: new Date().toISOString(),
      });
    }
    if (this.guardrails.transferred) {
      setTimeout(() => this.endCall("transferred"), 4_000);
    } else {
      this.armSilence();
    }
  }

  private async recordTurnMetrics(
    callId: string,
    turnId: string,
    transcript: string,
    timings: TurnTimings,
    toolCalls: number,
  ): Promise<void> {
    if (!this.deps.db) return;
    try {
      await this.deps.db.query(
        `INSERT INTO turn_metrics
           (call_id, turn_index, transcript, stt_ms, llm_ttft_ms, tts_first_audio_ms, total_ms, tool_calls, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          callId,
          this.turnIndex,
          transcript.slice(0, 500),
          timings.sttMs ?? null,
          timings.llmFirstTokenMs ?? null,
          timings.ttsFirstAudioMs ?? null,
          timings.totalMs ?? null,
          toolCalls,
          "completed",
        ],
      );
    } catch (error) {
      this.deps.logger.warn("failed to record turn metrics", {
        callId,
        turnId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async safeSpeak(text: string): Promise<void> {
    const agent = this.agent;
    if (!agent) return;
    try {
      await agent.speakCanned(text);
    } catch (error) {
      this.deps.logger.warn("canned speech failed", { error: String(error) });
    }
  }

  private armSilence(): void {
    if (this.ended) return;
    this.clearSilenceTimer();
    const waits = this.deps.timing?.silenceWaitsMs ?? SILENCE_WAITS_MS;
    const wait = waits[Math.min(this.silenceStage, waits.length - 1)]!;
    this.silenceTimer = setTimeout(() => this.enqueue(() => this.onSilence()), wait);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  private clearCallTimer(): void {
    if (this.callTimer) {
      clearTimeout(this.callTimer);
      this.callTimer = null;
    }
  }

  private clearSilence(): void {
    this.clearSilenceTimer();
    this.silenceStage = 0;
  }

  private async onSilence(): Promise<void> {
    if (this.ended || !this.callId) return;
    const stage = this.silenceStage;
    this.silenceStage += 1;
    if (stage >= SILENCE_PROMPTS.length - 1) {
      await this.sayGoodbye(SILENCE_PROMPTS[SILENCE_PROMPTS.length - 1]!, "silence_timeout");
      return;
    }
    await this.safeSpeak(SILENCE_PROMPTS[stage]!);
    if (!this.ended) this.armSilence();
  }

  /** Say a last line, give the caller time to hear it, then hang up. */
  private async sayGoodbye(line: string, reason: string): Promise<void> {
    if (this.ended || !this.callId) return;
    this.clearSilence();
    await this.safeSpeak(line);
    // The audio is sent faster than it plays; wait roughly as long as it takes to say.
    const hearMs = this.deps.timing ? 50 : Math.min(9_000, 800 + line.length * 65);
    await new Promise((resolve) => setTimeout(resolve, hearMs));
    this.endCall(reason);
  }

  private endCall(reason: string): void {
    const callId = this.callId;
    if (!callId || this.ended) return;
    this.ended = true;
    this.stopAudioStream();
    this.sttAbort?.abort();
    this.agent?.stop();
    this.clearSilence();
    this.clearCallTimer();
    this.recordCallEnd(callId, reason);
    this.deps.logger.info("call ended", { callId, reason });
    this.send({ type: "call_ended", callId, reason });
    this.deps.hub.publish({
      kind: "call_ended",
      callId,
      reason,
      at: new Date().toISOString(),
    });
    setTimeout(() => this.channel.close(1000, "call ended"), 50);
  }

  private dispose(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.stopAudioStream();
    this.sttAbort?.abort();
    this.agent?.stop();
    this.clearSilence();
    this.clearCallTimer();
    if (this.callId) {
      this.recordCallEnd(this.callId, reason);
      this.deps.logger.info("call disconnected", { callId: this.callId, reason });
      this.deps.hub.publish({
        kind: "call_ended",
        callId: this.callId,
        reason,
        at: new Date().toISOString(),
      });
    }
  }

  private recordCallEnd(callId: string, reason: string): void {
    void this.deps.db
      ?.query(
        `UPDATE calls SET ended_at = now(), outcome = COALESCE(outcome, $2), failure_count = $3
         WHERE id = $1`,
        [callId, reason, this.guardrails.failures],
      )
      .catch((error: unknown) => this.deps.logger.warn("call row update failed", { error: String(error) }));
  }

  private sendError(code: ErrorCode, message: string, recoverable: boolean): void {
    this.send({ type: "error", code, message, recoverable });
    if (code === "internal" || code === "stt_failed") {
      this.deps.hub.publish({
        kind: "error",
        callId: this.callId,
        code,
        message,
        at: new Date().toISOString(),
      });
    }
  }

  private send(message: ServerMessage): void {
    this.channel.send(message);
  }
}
