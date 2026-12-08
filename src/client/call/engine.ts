import type { MicVAD } from "@ricky0123/vad-web";
import micWorkletUrl from "./mic-worklet.ts?worker&url";
import { encodeWav, TARGET_SAMPLE_RATE } from "../../shared/wav";
import type { ErrorCode, ServerMessage, TurnTimings } from "../../shared/protocol";
import { StreamingPlayer, type SentenceInfo } from "./player";

export type EngineEvent =
  | { type: "status"; status: "connecting" | "live" | "ended"; reason?: string }
  | { type: "mic"; mic: "starting" | "on" | "blocked" }
  | { type: "providers"; stt: string; llm: string; tts: string; streaming: boolean }
  | { type: "you-speaking"; speaking: boolean }
  | { type: "interim"; text: string }
  | { type: "caller"; turnId: string; text: string; typed: boolean }
  | { type: "reply-start"; utteranceId: string }
  | { type: "reply-text"; utteranceId: string; delta: string }
  | { type: "sentence"; utteranceId: string; sentenceId: number; text: string; at: number }
  | { type: "sentence-length"; utteranceId: string; sentenceId: number; ms: number }
  | { type: "reply-end"; utteranceId: string; text: string; timings: TurnTimings; answer: boolean }
  | { type: "heard-in"; utteranceId: string; ms: number }
  | { type: "activity"; id: string; tool: string; label: string; ok: boolean }
  | { type: "interrupted"; utteranceId: string; heard: string; generated: string }
  | { type: "playing"; playing: boolean }
  | { type: "notice"; tone: "info" | "warn" | "error"; message: string };

type Listener = (event: EngineEvent) => void;

/** The VAD waits this long in silence before deciding speech ended. */
const REDEMPTION_MS = 600;
/** Mic audio kept while Riley talks, replayed on barge-in so the first words aren't clipped. */
const BARGE_IN_PREROLL_FRAMES = 15; // 15 x 20 ms
const RESUME_AFTER_REPLY_MS = 300;

/**
 * One browser call to Riley: the WebSocket, the microphone, voice activity
 * detection, playback and barge-in. Knows nothing about React; the UI subscribes
 * to plain events.
 */
export class CallEngine {
  private ws: WebSocket | null = null;
  private ctx: AudioContext | null = null;
  private player: StreamingPlayer | null = null;
  private vad: MicVAD | null = null;
  private stream: MediaStream | null = null;
  private capture: AudioWorkletNode | null = null;
  private micAnalyserNode: AnalyserNode | null = null;
  private streaming = false;
  private ended = false;
  private windingDown = false;
  /** Riley's reply in progress (between assistant_start and the end of its audio). */
  private activeUtterance: string | null = null;
  /** While Riley talks, mic audio is held back (kept in a short pre-roll instead). */
  private holdMic = false;
  private preroll: ArrayBuffer[] = [];
  private resumeTimer: number | null = null;
  /**
   * performance.now() of the caller's last voiced audio (or of a typed line).
   * Taken per VAD frame, because streaming STT often finalizes the turn before
   * the VAD's own end-of-speech wait has run out.
   */
  private lastVoiceAt: number | null = null;
  /** Speech end of the turn Riley is answering; consumed by the reply's first audio. */
  private pendingReplyFrom: number | null = null;
  private replyHeard = new Set<string>();
  /** Replies the caller cut off; any audio still in flight for them is dropped. */
  private interrupted = new Set<string>();
  private dropAudio = false;
  private activityCount = 0;

  constructor(private readonly listener: Listener) {}

  get micAnalyser(): AnalyserNode | null {
    return this.micAnalyserNode;
  }

  get voiceAnalyser(): AnalyserNode | null {
    return this.player?.analyser ?? null;
  }

  async start(): Promise<void> {
    this.emit({ type: "status", status: "connecting" });
    try {
      this.ctx = new AudioContext({ latencyHint: "interactive" });
      if (this.ctx.state === "suspended") await this.ctx.resume();
      this.player = new StreamingPlayer(this.ctx, {
        onSentenceStart: (info, at) => this.onSentenceAudible(info, at),
        onSentenceLength: (info, ms) =>
          this.emit({ type: "sentence-length", utteranceId: info.utteranceId, sentenceId: info.sentenceId, ms }),
        onPlayingChange: (playing) => {
          this.emit({ type: "playing", playing });
          if (!playing && this.activeUtterance === null) this.scheduleMicResume();
        },
      });
    } catch {
      this.fail("Your browser could not start audio playback.");
      return;
    }

    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/phone`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") {
        if (event.data instanceof ArrayBuffer && !this.dropAudio) this.player?.append(event.data);
        return;
      }
      try {
        this.onServer(JSON.parse(event.data) as ServerMessage);
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = () => {
      if (this.ws === ws && !this.ended) this.finish("The call dropped. Call again to pick up where you left off.");
    };

    const opened = await new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(false), 6_000);
      ws.addEventListener("open", () => {
        window.clearTimeout(timer);
        resolve(true);
      });
      ws.addEventListener("error", () => {
        window.clearTimeout(timer);
        resolve(false);
      });
    });
    if (!opened) {
      this.fail("Riley's line isn't answering right now. Try again in a minute.");
      return;
    }

    this.holdMic = true; // Riley greets first
    ws.send(JSON.stringify({ type: "call_start", callerNumber: "+1 555 010 0100" }));
    this.emit({ type: "status", status: "live" });
    void this.startMic();
  }

  /** Send a typed line, as if spoken. Interrupts Riley if she's talking. */
  say(text: string): void {
    const line = text.trim();
    if (!line || !this.isOpen()) return;
    if (this.activeUtterance) this.bargeIn();
    this.lastVoiceAt = performance.now();
    this.ws!.send(JSON.stringify({ type: "simulate_utterance", text: line }));
  }

  hangUp(): void {
    if (this.isOpen()) this.ws!.send(JSON.stringify({ type: "hangup" }));
    this.finish();
  }

  private async startMic(): Promise<void> {
    this.emit({ type: "mic", mic: "starting" });
    const ctx = this.ctx;
    if (!ctx) return;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      if (this.ended) return;
      this.emit({ type: "mic", mic: "blocked" });
      return;
    }
    if (this.ended) return this.releaseMic();

    const source = ctx.createMediaStreamSource(this.stream);
    this.micAnalyserNode = ctx.createAnalyser();
    this.micAnalyserNode.fftSize = 1024;
    source.connect(this.micAnalyserNode);

    let capturing = false;
    try {
      await ctx.audioWorklet.addModule(micWorkletUrl);
      const capture = new AudioWorkletNode(ctx, "mic-capture", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      capture.port.onmessage = (event: MessageEvent<ArrayBuffer>) => this.onMicFrame(event.data);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      source.connect(capture).connect(mute).connect(ctx.destination);
      this.capture = capture;
      capturing = true;
    } catch {
      // Without the worklet, utterance mode (VAD clips) still works.
    }

    let detecting = false;
    try {
      const stream = this.stream;
      // Loaded on demand: the model runtime is most of the page's JavaScript.
      const { MicVAD } = await loadVad();
      if (this.ended) return this.releaseMic();
      this.vad = await MicVAD.new({
        model: "v5",
        baseAssetPath: "/vad/",
        onnxWASMBasePath: "/vad/",
        audioContext: ctx,
        startOnLoad: false,
        redemptionMs: REDEMPTION_MS,
        preSpeechPadMs: 250,
        minSpeechMs: 250,
        positiveSpeechThreshold: 0.5,
        negativeSpeechThreshold: 0.35,
        getStream: async () => stream,
        pauseStream: async () => {},
        resumeStream: async () => stream,
        onSpeechStart: () => this.emit({ type: "you-speaking", speaking: true }),
        onSpeechRealStart: () => {
          // Confirmed speech (not a cough or a click) while Riley talks: let the caller in.
          if (this.activeUtterance) this.bargeIn();
        },
        onFrameProcessed: (probs) => {
          if (probs.isSpeech >= 0.5) this.lastVoiceAt = performance.now();
        },
        onVADMisfire: () => this.emit({ type: "you-speaking", speaking: false }),
        onSpeechEnd: (audio) => this.onSpeechEnd(audio),
      });
      if (this.ended) return this.releaseMic();
      await this.vad.start();
      detecting = true;
    } catch {
      /* reported below */
    }
    if (this.ended) return;

    this.emit({ type: "mic", mic: capturing || detecting ? "on" : "blocked" });
    if (!detecting && capturing) {
      this.emit({
        type: "notice",
        tone: "warn",
        message: "Riley can hear you, but this browser couldn't load voice detection, so talking over her won't stop her. You can still type.",
      });
    }
  }

  private onMicFrame(frame: ArrayBuffer): void {
    if (!this.streaming || !this.isOpen()) return;
    if (this.holdMic) {
      this.preroll.push(frame);
      if (this.preroll.length > BARGE_IN_PREROLL_FRAMES) this.preroll.shift();
      return;
    }
    this.ws!.send(frame);
  }

  private onSpeechEnd(audio: Float32Array): void {
    this.emit({ type: "you-speaking", speaking: false });
    if (this.streaming || !this.isOpen() || this.holdMic) return;
    // Batch STT: send the whole clip the VAD captured.
    if (audio.length < TARGET_SAMPLE_RATE * 0.2) return;
    const turnId = crypto.randomUUID();
    this.ws!.send(JSON.stringify({ type: "audio_utterance", turnId, sampleRate: TARGET_SAMPLE_RATE, encoding: "wav" }));
    this.ws!.send(encodeWav(audio, TARGET_SAMPLE_RATE));
  }

  private bargeIn(): void {
    const utteranceId = this.activeUtterance;
    if (!utteranceId || !this.isOpen()) return;
    const where = this.player?.stopAll(utteranceId) ?? null;
    this.interrupted.add(utteranceId);
    this.ws!.send(
      JSON.stringify({ type: "interrupt", utteranceId, sentenceId: where?.sentenceId ?? 0, playedMs: where?.playedMs ?? 0 }),
    );
    this.activeUtterance = null;
    this.releaseHold(true);
  }

  private onSentenceAudible(info: SentenceInfo, at: number): void {
    this.emit({ type: "sentence", ...info, at });
    if (this.pendingReplyFrom !== null && !this.replyHeard.has(info.utteranceId)) {
      const ms = Math.round(at - this.pendingReplyFrom);
      this.pendingReplyFrom = null;
      this.replyHeard.add(info.utteranceId);
      if (ms > 0 && ms < 20_000) this.emit({ type: "heard-in", utteranceId: info.utteranceId, ms });
    }
  }

  private onServer(message: ServerMessage): void {
    switch (message.type) {
      case "call_started":
        this.streaming = message.sttMode === "streaming";
        this.emit({ type: "providers", ...message.providers, streaming: this.streaming });
        if (this.streaming) {
          this.ws!.send(JSON.stringify({ type: "audio_stream_start", sampleRate: TARGET_SAMPLE_RATE, encoding: "s16le" }));
        }
        break;
      case "stt_interim":
        this.emit({ type: "interim", text: message.text });
        break;
      case "stt_result": {
        const typed = message.sttMs === 0 && message.audioMs === 0;
        // From the caller's last voiced audio; if that is unknown or stale, from now.
        const now = performance.now();
        this.pendingReplyFrom = this.lastVoiceAt !== null && now - this.lastVoiceAt < 5_000 ? this.lastVoiceAt : now;
        this.emit({ type: "interim", text: "" });
        if (message.text) this.emit({ type: "caller", turnId: message.turnId, text: message.text, typed });
        break;
      }
      case "assistant_start":
        this.activeUtterance = message.utteranceId;
        this.holdMic = true;
        if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer);
        this.resumeTimer = null;
        this.emit({ type: "reply-start", utteranceId: message.utteranceId });
        break;
      case "assistant_delta":
        this.emit({ type: "reply-text", utteranceId: message.utteranceId, delta: message.text });
        break;
      case "tts_start":
        if (this.ctx?.state === "suspended") void this.ctx.resume();
        this.dropAudio = this.interrupted.has(message.utteranceId);
        if (this.dropAudio) break;
        this.player?.beginSentence(
          { utteranceId: message.utteranceId, sentenceId: message.sentenceId, text: message.text ?? "" },
          message.sampleRate,
        );
        break;
      case "tts_end":
        if (!this.dropAudio) this.player?.endSentence();
        break;
      case "assistant_end":
        this.emit({
          type: "reply-end",
          utteranceId: message.utteranceId,
          text: message.text,
          timings: message.timings,
          // The greeting answers nobody, so it is not timed.
          answer: message.turnId !== undefined,
        });
        if (this.activeUtterance === message.utteranceId) this.activeUtterance = null;
        this.scheduleMicResume();
        break;
      case "agent_text":
        break;
      case "tool_event":
        this.emit({
          type: "activity",
          id: `a${++this.activityCount}`,
          tool: message.tool,
          label: message.label ?? message.summary,
          ok: message.ok,
        });
        break;
      case "barge_in_detail":
        this.emit({ type: "interrupted", utteranceId: message.utteranceId, heard: message.heard, generated: message.generated });
        break;
      case "error": {
        const text = friendlyError(message.code, message.message);
        if (text) this.emit({ type: "notice", tone: message.code === "internal" ? "error" : "warn", message: text });
        break;
      }
      case "call_ended": {
        // Riley's goodbye is usually still playing: let it finish, then hang up.
        const left = this.player?.remainingMs() ?? 0;
        if (left > 0) this.windDown(endReason(message.reason), left);
        else this.finish(endReason(message.reason));
        break;
      }
      default:
        break;
    }
  }

  /** Let the mic through once Riley's queued audio has played out. */
  private scheduleMicResume(): void {
    if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer);
    const wait = (this.player?.remainingMs() ?? 0) + RESUME_AFTER_REPLY_MS;
    this.resumeTimer = window.setTimeout(() => {
      this.resumeTimer = null;
      if (this.activeUtterance === null) this.releaseHold(false);
    }, wait);
  }

  private releaseHold(withPreroll: boolean): void {
    this.holdMic = false;
    if (withPreroll && this.streaming && this.isOpen()) for (const frame of this.preroll) this.ws!.send(frame);
    this.preroll = [];
  }

  /** The server has hung up: stop listening, play out what is queued, then end. */
  private windDown(reason: string, ms: number): void {
    if (this.ended || this.windingDown) return;
    this.windingDown = true;
    this.holdMic = true;
    if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    if (this.ws) this.ws.onclose = null;
    this.releaseMic();
    window.setTimeout(() => this.finish(reason), ms + 250);
  }

  private fail(message: string): void {
    this.finish(message);
  }

  private finish(reason?: string): void {
    if (this.ended) return;
    this.ended = true;
    if (this.resumeTimer !== null) window.clearTimeout(this.resumeTimer);
    this.player?.stopAll();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      try {
        ws.close(1000, "hangup");
      } catch {
        /* closed */
      }
    }
    this.releaseMic();
    const ctx = this.ctx;
    this.ctx = null;
    void ctx?.close().catch(() => {});
    this.emit({ type: "status", status: "ended", reason });
  }

  private releaseMic(): void {
    const vad = this.vad;
    this.vad = null;
    if (vad) void Promise.resolve(vad.destroy()).catch(() => {});
    this.capture?.port.close();
    this.capture?.disconnect();
    this.capture = null;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    this.micAnalyserNode = null;
  }

  private isOpen(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  private emit(event: EngineEvent): void {
    this.listener(event);
  }
}

let vadModule: Promise<typeof import("@ricky0123/vad-web")> | null = null;
/** Start fetching voice detection early (e.g. when the pointer nears the call button). */
export function loadVad() {
  vadModule ??= import("@ricky0123/vad-web");
  return vadModule;
}

function friendlyError(code: ErrorCode, raw: string): string | null {
  switch (code) {
    case "bad_audio":
      return null; // a too-short blip; nothing for the caller to do
    case "stt_rate_limited":
      return "Riley's hearing service is busy. Say that again in a few seconds.";
    case "llm_rate_limited":
      return "Riley is handling a lot of calls right now. Try again in a moment.";
    case "stt_failed":
      return "Riley didn't catch that. Please say it again.";
    case "tts_failed":
      return "Riley's voice dropped out. Her reply is shown on screen.";
    case "llm_failed":
      return "Riley couldn't answer that one. Try asking again.";
    default:
      return raw || "Something went wrong on Riley's side.";
  }
}

function endReason(reason: string): string {
  switch (reason) {
    case "transferred":
      return "Riley handed the call to the front desk.";
    case "silence":
    case "silence_timeout":
      return "Riley ended the call after a long silence.";
    case "hangup":
    case "caller_hangup":
      return "Call ended.";
    case "completed":
      return "Riley said goodbye and ended the call.";
    case "busy":
      return "Riley is on other calls right now. Try again in a minute.";
    case "time_limit":
      return "This demo call reached its time limit. Call again anytime.";
    default:
      return "Riley ended the call.";
  }
}
