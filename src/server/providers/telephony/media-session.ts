import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { AppConfig } from "../../config.js";
import type { Database } from "../../db/pool.js";
import type { Logger } from "../../logger.js";
import type { LlmProvider } from "../llm/types.js";
import type { SttProvider, StreamingSttSession } from "../stt/types.js";
import type { TtsProvider } from "../tts/types.js";
import type { ToolExecutor } from "../../tools/executor.js";
import { unavailableTools } from "../../tools/executor.js";
import { Guardrails } from "../../domain/guardrails.js";
import { ConversationAgent } from "../../agent/conversation-agent.js";
import { ConversationHistory } from "../../agent/history.js";
import { buildSystemPrompt } from "../../agent/prompt.js";
import { inboundGreeting, SILENCE_PROMPTS } from "../../agent/phrases.js";
import type { DashboardHub } from "../../ws/dashboard.js";
import type { PhoneChannel } from "./types.js";
import type { ServerMessage, TurnTimings } from "../../../shared/protocol.js";
import { muLawToPcm16, pcm16ToTwilioMuLaw, resamplePcm16 } from "../../audio/codec.js";
import { encodeWav, TARGET_SAMPLE_RATE } from "../../../shared/wav.js";
import type { CarrierControl, CarrierStart, CarrierWire } from "./carrier.js";
import { OutboundOpening, buildVoicemailMessage, buildVoicemailSms } from "./amd.js";
import { buildHandoffSummary } from "./warm-transfer.js";

const FRAME_BYTES = 160; // 20 ms of 8 kHz μ-law (1 byte per sample)

/** Re-prompt a silent caller, then end the call politely instead of holding the line open. */
export interface SilenceStep {
  afterMs: number;
  say: string;
  hangup?: boolean;
}

export const SILENCE_STEPS: readonly SilenceStep[] = [
  { afterMs: 9_000, say: SILENCE_PROMPTS[0] },
  { afterMs: 10_000, say: SILENCE_PROMPTS[1] },
  { afterMs: 10_000, say: SILENCE_PROMPTS[2], hangup: true },
];

/** Give an outbound callee this long to say hello (or AMD to decide) before greeting anyway. */
const OUTBOUND_GREETING_TIMEOUT_MS = 5_000;
/** Upper bound on waiting for the carrier to confirm queued audio finished playing. */
const DRAIN_TIMEOUT_MS = 8_000;

/** Live sessions by carrier call id, so carrier webhooks (AMD verdicts) can reach them. */
export class CallRegistry {
  private readonly sessions = new Map<string, CarrierMediaSession>();
  register(carrierCallId: string, session: CarrierMediaSession): void {
    this.sessions.set(carrierCallId, session);
  }
  unregister(carrierCallId: string, session: CarrierMediaSession): void {
    if (this.sessions.get(carrierCallId) === session) this.sessions.delete(carrierCallId);
  }
  get(carrierCallId: string): CarrierMediaSession | undefined {
    return this.sessions.get(carrierCallId);
  }
  get size(): number {
    return this.sessions.size;
  }
}

export interface CarrierSessionDeps {
  config: AppConfig;
  logger: Logger;
  stt: SttProvider;
  llm: LlmProvider;
  tts: TtsProvider;
  hub: DashboardHub;
  tools?: ToolExecutor;
  db?: Database | null;
  wire: CarrierWire;
  control?: CarrierControl | null;
  registry?: CallRegistry;
  /** Clinic number read out in voicemails. */
  callbackNumber?: string;
  /** Test hooks: shorter timers. */
  timing?: CarrierTiming;
}

export interface CarrierTiming {
  silenceSteps?: readonly SilenceStep[];
  outboundGreetingTimeoutMs?: number;
}

/**
 * One phone call over a carrier media stream (Twilio or Telnyx): μ-law 8 kHz in,
 * streaming STT, the shared ConversationAgent + tools + Postgres, TTS back out
 * as 20 ms μ-law frames.
 *
 * Playback position comes from carrier `mark` echoes, not from when we sent
 * the audio: frames are sent faster than real time, so "sent" is not "heard".
 * Barge-in history truncation, the silence timer and "wait before transferring"
 * all depend on knowing what the caller has actually heard.
 */
export class CarrierMediaSession implements PhoneChannel {
  private streamId: string | null = null;
  private carrierCallId: string | null = null;
  private callId: string | null = null;
  private callerNumber: string | undefined;
  private params: Record<string, string> = {};
  private ended = false;
  private ttsSampleRate = 24_000;

  /** The utterance currently audible (or queued) on the call. */
  private playingUtteranceId: string | null = null;
  private playingSentenceId = 0;
  private sentenceStartAt = 0;

  private sttStream: StreamingSttSession | null = null;
  private agent: ConversationAgent | null = null;
  private queue: Promise<void> = Promise.resolve();
  private turnIndex = 0;
  private readonly history = new ConversationHistory();
  private readonly guardrails = new Guardrails();

  private silenceTimer: NodeJS.Timeout | null = null;
  private silenceStage = 0;
  private drainSeq = 0;
  private readonly drainWaiters = new Map<string, () => void>();

  private opening: OutboundOpening | null = null;
  private openingTimer: NodeJS.Timeout | null = null;
  private transferReason: string | undefined;
  private transferStarted = false;

  // Energy-based utterance fallback when the STT provider is not streaming (Groq/Mock).
  private fallbackChunks: Buffer[] = [];
  private fallbackInSpeech = false;
  private fallbackSilentFrames = 0;

  constructor(
    private readonly socket: WebSocket,
    private readonly deps: CarrierSessionDeps,
  ) {
    socket.on("message", (raw) => this.onMessage(raw.toString()));
    socket.on("close", () => this.dispose(`${deps.wire.carrier}_socket_closed`));
    socket.on("error", (err) => {
      deps.logger.warn("carrier media ws error", { carrier: deps.wire.carrier, error: err.message });
      this.dispose(`${deps.wire.carrier}_socket_error`);
    });
  }

  // ---- PhoneChannel (agent -> caller) ----------------------------------------

  send(message: ServerMessage): void {
    if (!this.canSend()) return;
    if (message.type === "tts_start") {
      this.ttsSampleRate = message.sampleRate;
      // A new utterance starts playing now. Later sentences of the same
      // utterance are synthesized ahead of playback, so they advance on marks.
      if (message.utteranceId !== this.playingUtteranceId) {
        this.playingUtteranceId = message.utteranceId;
        this.playingSentenceId = message.sentenceId;
        this.sentenceStartAt = performance.now();
      }
    } else if (message.type === "tts_end") {
      this.sendRaw(this.deps.wire.mark(this.streamId!, `s:${message.utteranceId}:${message.sentenceId}`));
    } else if (message.type === "assistant_end") {
      this.sendRaw(this.deps.wire.mark(this.streamId!, `end:${message.utteranceId}`));
    }
  }

  sendAudio(pcm: Buffer): void {
    if (!this.canSend()) return;
    const muLaw = pcm16ToTwilioMuLaw(pcm, this.ttsSampleRate);
    for (let offset = 0; offset < muLaw.length; offset += FRAME_BYTES) {
      this.sendRaw(this.deps.wire.media(this.streamId!, muLaw.subarray(offset, offset + FRAME_BYTES)));
    }
  }

  close(_code: number, _reason: string): void {
    if (this.socket.readyState === 1) this.socket.close();
  }

  // ---- Carrier webhooks -------------------------------------------------------

  /** Async AMD verdict for an outbound call (Twilio `AnsweredBy`). */
  onAnsweredBy(answeredBy: string | undefined): void {
    if (!this.opening || this.ended) return;
    const action = this.opening.onAnsweredBy(answeredBy);
    this.deps.logger.info("amd verdict", { callId: this.callId, answeredBy, action });
    this.runOpening(action);
  }

  // ---- Inbound media ------------------------------------------------------------

  private onMessage(raw: string): void {
    const event = this.deps.wire.parse(raw);
    switch (event.kind) {
      case "start":
        this.onStart(event.start);
        break;
      case "media":
        this.onMedia(event.mulaw);
        break;
      case "mark":
        this.onMark(event.name);
        break;
      case "stop":
        this.dispose(`${this.deps.wire.carrier}_stream_stopped`);
        break;
    }
  }

  private onMark(name: string): void {
    const [kind, utteranceId, sid] = name.split(":");
    if (kind === "s" && utteranceId === this.playingUtteranceId) {
      // Sentence `sid` finished playing; the next one starts now.
      const parsed = Number(sid);
      if (Number.isInteger(parsed)) {
        this.playingSentenceId = parsed + 1;
        this.sentenceStartAt = performance.now();
      }
    } else if (kind === "end") {
      // Carriers also return pending marks when we `clear` on barge-in; those
      // belong to an interrupted utterance and must not start the silence clock
      // while the caller is still talking.
      if (utteranceId === this.playingUtteranceId) {
        this.playingUtteranceId = null;
        this.armSilence();
      }
    } else if (kind === "drain") {
      const resolve = this.drainWaiters.get(name);
      this.drainWaiters.delete(name);
      resolve?.();
    }
  }

  private onStart(start: CarrierStart): void {
    this.streamId = start.streamId;
    this.carrierCallId = start.carrierCallId;
    this.params = start.params;
    this.callerNumber = start.params.callerNumber || undefined;
    if (this.carrierCallId) this.deps.registry?.register(this.carrierCallId, this);

    this.callId = randomUUID();
    void this.deps.db
      ?.query("INSERT INTO calls (id, caller_number) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
        this.callId,
        this.callerNumber ?? null,
      ])
      .catch(() => {});

    this.agent = new ConversationAgent({
      callId: this.callId,
      callerNumber: this.callerNumber,
      config: this.deps.config,
      logger: this.deps.logger,
      llm: this.deps.llm,
      tts: this.deps.tts,
      channel: this,
      history: this.history,
      tools: this.deps.tools ?? unavailableTools,
      guardrails: this.guardrails,
      systemPrompt: buildSystemPrompt(this.deps.config, this.callerNumber),
      onToolEvent: (evt) => {
        if (evt.tool === "transfer_to_human" && evt.args && typeof evt.args === "object") {
          const reason = (evt.args as Record<string, unknown>).reason;
          if (typeof reason === "string") this.transferReason = reason;
        }
        this.deps.hub.publish({
          kind: "tool_call",
          callId: this.callId!,
          tool: evt.tool,
          ok: evt.ok,
          ms: evt.ms,
          summary: evt.summary,
          label: evt.label,
          at: evt.at,
        });
        if (evt.ok && ["book_appointment", "reschedule", "take_message", "send_sms"].includes(evt.tool)) {
          this.deps.hub.publish({ kind: "clinic_updated", reason: evt.tool, at: evt.at });
        }
      },
      onBargeIn: (detail) => {
        this.deps.hub.publish({
          kind: "barge_in",
          callId: this.callId!,
          utteranceId: detail.utteranceId,
          generated: detail.generated,
          heard: detail.heard,
          playedMs: detail.playedMs,
          at: new Date().toISOString(),
        });
      },
    });

    this.deps.hub.publish({
      kind: "call_started",
      callId: this.callId,
      channel: this.deps.wire.carrier,
      at: new Date().toISOString(),
    });

    if (this.deps.stt.openStream) {
      this.sttStream = this.deps.stt.openStream({
        encoding: "mulaw",
        sampleRate: 8000,
        callbacks: {
          onSpeechStarted: () => this.onCallerSpeech(),
          onFinal: ({ text, sttMs, audioMs }) => this.onTranscript(text, sttMs, audioMs),
          onError: (err) => {
            this.deps.logger.warn("carrier stt error", { callId: this.callId, error: err.message });
          },
        },
      });
    }

    if (start.params.amd === "1") {
      // Outbound: hold the greeting until we know a person picked up.
      this.opening = new OutboundOpening();
      this.openingTimer = setTimeout(
        () => this.runOpening(this.opening?.onTimeout() ?? "none"),
        this.deps.timing?.outboundGreetingTimeoutMs ?? OUTBOUND_GREETING_TIMEOUT_MS,
      );
    } else {
      this.speak(this.greeting());
    }
  }

  private greeting(): string {
    return this.params.greeting || inboundGreeting(this.deps.config.clinicName);
  }

  private onMedia(muLaw: Buffer): void {
    if (this.ended) return;
    if (this.sttStream) {
      this.sttStream.sendAudio(muLaw);
      return;
    }

    // Energy VAD fallback for batch STT providers (Groq/Mock).
    const pcm8k = muLawToPcm16(muLaw);
    let energy = 0;
    for (let i = 0; i < pcm8k.length; i += 2) energy += Math.abs(pcm8k.readInt16LE(i));
    const avgAmp = pcm8k.length > 0 ? energy / (pcm8k.length / 2) : 0;

    if (avgAmp > 450) {
      if (!this.fallbackInSpeech) {
        this.fallbackInSpeech = true;
        this.onCallerSpeech();
      }
      this.fallbackSilentFrames = 0;
      this.fallbackChunks.push(pcm8k);
    } else if (this.fallbackInSpeech) {
      this.fallbackChunks.push(pcm8k);
      this.fallbackSilentFrames += 1;
      if (this.fallbackSilentFrames >= 30) {
        // ~600 ms of silence ends the utterance.
        const joined8k = Buffer.concat(this.fallbackChunks);
        this.fallbackChunks = [];
        this.fallbackInSpeech = false;
        this.fallbackSilentFrames = 0;
        const pcm16k = resamplePcm16(joined8k, 8000, TARGET_SAMPLE_RATE);
        const samples = new Float32Array(pcm16k.length / 2);
        for (let i = 0; i < samples.length; i++) samples[i] = pcm16k.readInt16LE(i * 2) / 32768;
        const wav = encodeWav(samples, TARGET_SAMPLE_RATE);
        const audioMs = Math.round((samples.length / TARGET_SAMPLE_RATE) * 1000);
        const started = performance.now();
        void this.deps.stt
          .transcribe({ wav, signal: new AbortController().signal })
          .then((res) => {
            if (res.text.trim()) this.onTranscript(res.text, res.ms || Math.round(performance.now() - started), audioMs);
          })
          .catch((err) => this.deps.logger.warn("batch stt failed", { callId: this.callId, error: String(err) }));
      }
    }
  }

  /** Caller started talking: stop the silence clock and cut the agent off (barge-in). */
  private onCallerSpeech(): void {
    this.clearSilence();
    if (this.opening?.suppressReplies) return; // never cut a voicemail message short on noise
    if (!this.playingUtteranceId || !this.agent) return;
    const playedMs = Math.max(0, Math.round(performance.now() - this.sentenceStartAt));
    this.sendRaw(this.deps.wire.clear(this.streamId ?? ""));
    this.agent.interrupt(this.playingUtteranceId, this.playingSentenceId, playedMs);
    this.playingUtteranceId = null;
  }

  private onTranscript(text: string, sttMs: number, audioMs: number): void {
    if (this.ended) return;
    this.clearSilence();
    if (this.opening) {
      const { action, forward } = this.opening.onTranscript(text);
      this.runOpening(action);
      if (!forward) return;
    }
    if (this.transferStarted) return;
    this.enqueue(() => this.handleTranscript(text, sttMs, audioMs));
  }

  private async handleTranscript(text: string, sttMs: number, audioMs: number): Promise<void> {
    if (this.ended || !this.callId || !this.agent) return;
    const callId = this.callId;
    const turnId = randomUUID();
    this.deps.hub.publish({ kind: "stt_result", callId, turnId, text, sttMs, audioMs, at: new Date().toISOString() });
    const turnStartedAt = performance.now() - sttMs;
    const result = await this.agent.respond(text, { turnId, sttMs, turnStartedAt });
    if (result) {
      this.turnIndex += 1;
      await this.recordTurnMetrics(callId, text, result.timings, result.toolCalls);
      this.deps.hub.publish({
        kind: "turn_complete",
        callId,
        turnId,
        text,
        sttMs: result.timings.sttMs,
        llmTtftMs: result.timings.llmFirstTokenMs,
        ttsFirstAudioMs: result.timings.ttsFirstAudioMs,
        totalMs: result.timings.totalMs,
        toolCalls: result.toolCalls,
        at: new Date().toISOString(),
      });
    }
    if (this.guardrails.transferred && !this.transferStarted) {
      await this.startTransfer();
    } else if (this.guardrails.ending) {
      // Let the goodbye finish playing on the caller's phone, then hang up.
      this.clearSilence();
      await this.waitForPlaybackDrain();
      await this.hangup("completed");
    }
  }

  // ---- Transfer ------------------------------------------------------------------

  private async startTransfer(): Promise<void> {
    this.transferStarted = true;
    this.clearSilence();
    const control = this.deps.control;
    if (!control?.canTransfer || !this.carrierCallId) {
      // No one to transfer to: say so honestly and keep helping.
      this.transferStarted = false;
      this.guardrails.transferred = false;
      this.deps.logger.warn("transfer requested but no transfer target is configured", { callId: this.callId });
      await this.agent?.speakCanned(
        "I'm sorry, I can't connect you to the front desk right now. I can take a message and have them call you back. What's your name?",
      );
      return;
    }

    // Let "connecting you now" finish playing before the carrier moves the call.
    await this.waitForPlaybackDrain();
    try {
      const mode = await control.transfer({
        carrierCallId: this.carrierCallId,
        callId: this.callId!,
        callerNumber: this.callerNumber ?? "unknown",
        summary: buildHandoffSummary({
          callerNumber: this.callerNumber ?? "unknown",
          reason: this.transferReason,
          transcript: this.history.transcript,
        }),
      });
      this.deps.logger.info("transfer started", { callId: this.callId, mode });
    } catch (error) {
      this.deps.logger.warn("transfer failed", { callId: this.callId, error: String(error) });
      this.transferStarted = false;
      this.guardrails.transferred = false;
      await this.agent?.speakCanned(
        "I'm sorry, the transfer didn't go through. I can take a message for the front desk instead. What's your name?",
      );
    }
  }

  // ---- Outbound opening (AMD) -------------------------------------------------------

  private runOpening(action: "greet" | "voicemail" | "hangup" | "none"): void {
    if (action === "none" || this.ended) return;
    if (this.openingTimer) {
      clearTimeout(this.openingTimer);
      this.openingTimer = null;
    }
    if (action === "greet") {
      this.speak(this.greeting());
    } else if (action === "voicemail") {
      // Cut anything said over the voicemail greeting now, not after the queue drains.
      this.agent?.stop();
      this.sendRaw(this.deps.wire.clear(this.streamId ?? ""));
      this.playingUtteranceId = null;
      this.enqueue(() => this.leaveVoicemail());
    } else if (action === "hangup") {
      void this.hangup("fax_detected");
    }
  }

  private async leaveVoicemail(): Promise<void> {
    if (!this.agent || this.ended) return;
    const details = {
      clinicName: this.deps.config.clinicName,
      patientName: this.params.patientName,
      appointmentLabel: this.params.appointmentLabel,
      callbackNumber: this.deps.callbackNumber,
    };
    await this.agent.speakCanned(buildVoicemailMessage(details));
    await this.waitForPlaybackDrain();

    if (this.callerNumber && this.deps.tools && this.callId) {
      const result = await this.deps.tools.execute(
        { id: `voicemail-${randomUUID()}`, name: "send_sms", args: { phone: this.callerNumber, message: buildVoicemailSms(details) } },
        {
          callId: this.callId,
          turnId: null,
          toolCallId: "voicemail-sms",
          callerNumber: this.callerNumber,
          guardrails: this.guardrails,
        },
      );
      this.deps.logger.info("voicemail follow-up text", { callId: this.callId, ok: result.ok });
      if (result.ok) this.deps.hub.publish({ kind: "clinic_updated", reason: "send_sms", at: new Date().toISOString() });
    }
    this.opening?.finish();
    await this.hangup("voicemail_left");
  }

  // ---- Silence ---------------------------------------------------------------------

  private armSilence(): void {
    if (this.ended || this.transferStarted || this.opening?.suppressReplies) return;
    this.clearSilenceTimer();
    const step = this.silenceStep();
    this.silenceTimer = setTimeout(() => this.enqueue(() => this.onSilence()), step.afterMs);
  }

  private async onSilence(): Promise<void> {
    if (this.ended || !this.agent) return;
    const step = this.silenceStep();
    this.silenceStage += 1;
    await this.agent.speakCanned(step.say);
    if (step.hangup) {
      await this.waitForPlaybackDrain();
      await this.hangup("silence_timeout");
    }
  }

  private silenceStep(): SilenceStep {
    const steps = this.deps.timing?.silenceSteps ?? SILENCE_STEPS;
    return steps[Math.min(this.silenceStage, steps.length - 1)]!;
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  private clearSilence(): void {
    this.clearSilenceTimer();
    this.silenceStage = 0;
  }

  // ---- Helpers -----------------------------------------------------------------------

  /** Resolves when everything queued so far has played on the call (mark echo), or after a timeout. */
  private waitForPlaybackDrain(timeoutMs = DRAIN_TIMEOUT_MS): Promise<void> {
    if (!this.canSend()) return Promise.resolve();
    const name = `drain:${++this.drainSeq}`;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.drainWaiters.delete(name);
        resolve();
      }, timeoutMs);
      this.drainWaiters.set(name, () => {
        clearTimeout(timer);
        resolve();
      });
      this.sendRaw(this.deps.wire.mark(this.streamId!, name));
    });
  }

  private async hangup(reason: string): Promise<void> {
    if (this.callId) {
      await this.deps.db?.query("UPDATE calls SET outcome = $2 WHERE id = $1", [this.callId, reason]).catch(() => {});
    }
    if (this.deps.control && this.carrierCallId) {
      await this.deps.control
        .hangup(this.carrierCallId)
        .catch((err) => this.deps.logger.warn("hangup failed", { callId: this.callId, error: String(err) }));
    }
    this.dispose(reason);
  }

  private speak(text: string): void {
    this.enqueue(async () => {
      await this.agent?.speakCanned(text);
    });
  }

  private async recordTurnMetrics(callId: string, transcript: string, timings: TurnTimings, toolCalls: number): Promise<void> {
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
      this.deps.logger.warn("failed to record turn metrics", { callId, error: String(error) });
    }
  }

  private canSend(): boolean {
    return !this.ended && this.streamId !== null && this.socket.readyState === 1;
  }

  private sendRaw(frame: string): void {
    if (this.socket.readyState !== 1) return;
    try {
      this.socket.send(frame);
    } catch (error) {
      this.deps.logger.warn("carrier ws send failed", { error: String(error) });
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err) => {
      this.deps.logger.error("carrier turn failed", { callId: this.callId, error: String(err) });
    });
  }

  private dispose(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.clearSilence();
    if (this.openingTimer) clearTimeout(this.openingTimer);
    for (const resolve of this.drainWaiters.values()) resolve();
    this.drainWaiters.clear();
    this.sttStream?.close();
    this.sttStream = null;
    this.agent?.stop();
    if (this.carrierCallId) this.deps.registry?.unregister(this.carrierCallId, this);
    if (this.socket.readyState === 1) this.socket.close();
    if (this.callId) {
      void this.deps.db
        ?.query(
          `UPDATE calls SET ended_at = now(), outcome = COALESCE(outcome, $2), failure_count = $3 WHERE id = $1`,
          [this.callId, reason, this.guardrails.failures],
        )
        .catch(() => {});
      this.deps.hub.publish({ kind: "call_ended", callId: this.callId, reason, at: new Date().toISOString() });
    }
  }
}
