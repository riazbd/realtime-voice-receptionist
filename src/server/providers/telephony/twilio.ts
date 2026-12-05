import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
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
import type { DashboardHub } from "../../ws/dashboard.js";
import type { PhoneChannel } from "./types.js";
import type { ServerMessage } from "../../../shared/protocol.js";
import { muLawToPcm16, pcm16ToTwilioMuLaw, resamplePcm16 } from "../../audio/codec.js";
import { encodeWav, TARGET_SAMPLE_RATE } from "../../../shared/wav.js";

const TWILIO_FRAME_BYTES = 160; // 20 ms at 8 kHz mu-law (1 byte/sample)

/**
 * Verify X-Twilio-Signature (HMAC-SHA1 of URL + sorted POST params).
 * https://www.twilio.com/docs/usage/security#validating-requests
 */
export function verifyTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, unknown>,
  signature: string | undefined,
): boolean {
  if (!authToken || !signature) return false;
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    const val = params[key];
    data += key + (val === undefined || val === null ? "" : String(val));
  }
  const digest = createHmac("sha1", authToken).update(data, "utf8").digest("base64");
  const a = Buffer.from(digest, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Build TwiML that connects a Twilio call to our bidirectional Media Stream WebSocket. */
export function buildStreamTwiml(options: {
  wsUrl: string;
  callerNumber?: string;
  callSid?: string;
  direction?: "inbound" | "outbound";
  customGreeting?: string;
}): string {
  const params = [
    options.callerNumber ? `<Parameter name="callerNumber" value="${escapeXml(options.callerNumber)}" />` : "",
    options.callSid ? `<Parameter name="callSid" value="${escapeXml(options.callSid)}" />` : "",
    options.direction ? `<Parameter name="direction" value="${escapeXml(options.direction)}" />` : "",
    options.customGreeting ? `<Parameter name="greeting" value="${escapeXml(options.customGreeting)}" />` : "",
  ]
    .filter(Boolean)
    .join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${escapeXml(options.wsUrl)}">${params}</Stream>
  </Connect>
</Response>`;
}

export function buildTransferTwiml(targetNumber: string, announce?: string): string {
  const say = announce ? `<Say>${escapeXml(announce)}</Say>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${say}
  <Dial>${escapeXml(targetNumber)}</Dial>
</Response>`;
}

/** Minimal Twilio REST API client (no heavy SDK dependency). */
export class TwilioRestClient {
  private readonly authHeader: string;
  private readonly baseUrl: string;

  constructor(
    private readonly accountSid: string,
    authToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.authHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
    this.baseUrl = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
  }

  get configured(): boolean {
    return this.accountSid.length > 0;
  }

  async createOutboundCall(opts: {
    to: string;
    from: string;
    url: string;
    statusCallback?: string;
  }): Promise<{ sid: string; status: string }> {
    const form = new URLSearchParams({
      To: opts.to,
      From: opts.from,
      Url: opts.url,
      MachineDetection: "Enable",
    });
    if (opts.statusCallback) {
      form.set("StatusCallback", opts.statusCallback);
      form.append("StatusCallbackEvent", "completed");
      form.append("StatusCallbackEvent", "busy");
      form.append("StatusCallbackEvent", "no-answer");
    }
    const res = await this.fetchImpl(`${this.baseUrl}/Calls.json`, {
      method: "POST",
      headers: {
        Authorization: this.authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const json = (await res.json()) as { sid?: string; status?: string; message?: string };
    if (!res.ok || !json.sid) {
      throw new Error(json.message ?? `Twilio call creation failed (HTTP ${res.status})`);
    }
    return { sid: json.sid, status: json.status ?? "queued" };
  }

  async transferCall(callSid: string, targetNumber: string): Promise<void> {
    const form = new URLSearchParams({
      Twiml: buildTransferTwiml(targetNumber, "Transferring you to our front desk now."),
    });
    const res = await this.fetchImpl(`${this.baseUrl}/Calls/${encodeURIComponent(callSid)}.json`, {
      method: "POST",
      headers: {
        Authorization: this.authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Twilio transfer failed HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
  }

  async sendSms(opts: { to: string; from: string; body: string }): Promise<{ sid: string; status: string }> {
    const form = new URLSearchParams({
      To: opts.to,
      From: opts.from,
      Body: opts.body,
    });
    const res = await this.fetchImpl(`${this.baseUrl}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: this.authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const json = (await res.json()) as { sid?: string; status?: string; message?: string };
    if (!res.ok || !json.sid) {
      throw new Error(json.message ?? `Twilio SMS failed (HTTP ${res.status})`);
    }
    return { sid: json.sid, status: json.status ?? "queued" };
  }
}

interface TwilioMediaEvent {
  event: string;
  streamSid?: string;
  start?: {
    streamSid: string;
    callSid: string;
    customParameters?: Record<string, string>;
  };
  media?: {
    payload: string;
    timestamp?: string;
  };
  mark?: {
    name: string;
  };
}

/**
 * Bidirectional Twilio Media Streams session (G.711 mu-law 8 kHz <-> Voice Pipeline).
 * Bridges real phone calls onto the exact same ConversationAgent + tools + Postgres stack.
 */
export class TwilioMediaStreamSession implements PhoneChannel {
  private streamSid: string | null = null;
  private twilioCallSid: string | null = null;
  private callId: string | null = null;
  private callerNumber = "+1 555 010 0100";
  private ended = false;
  private ttsSampleRate = 24_000;
  private currentUtteranceId: string | null = null;
  private currentSentenceId = 0;
  private sentenceStartAt = 0;
  private sttStream: StreamingSttSession | null = null;
  private agent: ConversationAgent | null = null;
  private queue: Promise<void> = Promise.resolve();
  private turnIndex = 0;
  private readonly history = new ConversationHistory();
  private readonly guardrails = new Guardrails();

  // Energy-based utterance fallback when STT provider is non-streaming (Groq/Mock)
  private fallbackChunks: Buffer[] = [];
  private fallbackInSpeech = false;
  private fallbackSilentFrames = 0;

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
      twilioClient?: TwilioRestClient | null;
    },
  ) {
    socket.on("message", (raw) => this.onMessage(raw.toString()));
    socket.on("close", () => this.dispose("twilio_socket_closed"));
    socket.on("error", (err) => {
      deps.logger.warn("twilio media ws error", { error: err.message });
      this.dispose("twilio_socket_error");
    });
  }

  send(message: ServerMessage): void {
    if (this.ended || !this.streamSid || this.socket.readyState !== 1) return;
    if (message.type === "tts_start") {
      this.ttsSampleRate = message.sampleRate;
      this.currentUtteranceId = message.utteranceId;
      this.currentSentenceId = message.sentenceId;
      this.sentenceStartAt = performance.now();
    } else if (message.type === "tts_end") {
      this.socket.send(
        JSON.stringify({
          event: "mark",
          streamSid: this.streamSid,
          mark: { name: `${message.utteranceId}:${message.sentenceId}` },
        }),
      );
    } else if (message.type === "assistant_end") {
      this.currentUtteranceId = null;
    }
  }

  sendAudio(pcm: Buffer): void {
    if (this.ended || !this.streamSid || this.socket.readyState !== 1) return;
    const muLaw = pcm16ToTwilioMuLaw(pcm, this.ttsSampleRate);
    for (let offset = 0; offset < muLaw.length; offset += TWILIO_FRAME_BYTES) {
      const frame = muLaw.subarray(offset, offset + TWILIO_FRAME_BYTES);
      this.socket.send(
        JSON.stringify({
          event: "media",
          streamSid: this.streamSid,
          media: { payload: frame.toString("base64") },
        }),
      );
    }
  }

  close(_code: number, _reason: string): void {
    if (this.socket.readyState === 1) this.socket.close();
  }

  private clearTwilioAudio(): void {
    if (!this.streamSid || this.socket.readyState !== 1) return;
    this.socket.send(JSON.stringify({ event: "clear", streamSid: this.streamSid }));
  }

  private onMessage(raw: string): void {
    let msg: TwilioMediaEvent;
    try {
      msg = JSON.parse(raw) as TwilioMediaEvent;
    } catch {
      return;
    }

    switch (msg.event) {
      case "start":
        this.onStart(msg);
        break;
      case "media":
        if (msg.media?.payload) this.onMedia(msg.media.payload);
        break;
      case "mark":
        if (msg.mark?.name) {
          const [, sid] = msg.mark.name.split(":");
          const parsed = Number(sid);
          if (Number.isInteger(parsed)) {
            this.currentSentenceId = parsed + 1;
            this.sentenceStartAt = performance.now();
          }
        }
        break;
      case "stop":
        this.dispose("twilio_stream_stopped");
        break;
    }
  }

  private onStart(msg: TwilioMediaEvent): void {
    this.streamSid = msg.start?.streamSid ?? msg.streamSid ?? null;
    this.twilioCallSid = msg.start?.callSid ?? null;
    this.callerNumber = msg.start?.customParameters?.callerNumber ?? "+1 555 010 0100";
    const customGreeting = msg.start?.customParameters?.greeting;

    this.callId = randomUUID();
    void this.deps.db
      ?.query("INSERT INTO calls (id, caller_number) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
        this.callId,
        this.callerNumber,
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
        this.deps.hub.publish({
          kind: "tool_call",
          callId: this.callId!,
          tool: evt.tool,
          ok: evt.ok,
          ms: evt.ms,
          summary: evt.summary,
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
      channel: "twilio",
      at: new Date().toISOString(),
    });

    if (this.deps.stt.openStream) {
      this.sttStream = this.deps.stt.openStream({
        encoding: "mulaw",
        sampleRate: 8000,
        callbacks: {
          onSpeechStarted: () => this.triggerBargeIn(),
          onFinal: ({ text, sttMs, audioMs }) => {
            this.enqueue(() => this.handleTranscript(text, sttMs, audioMs));
          },
          onError: (err) => {
            this.deps.logger.warn("twilio deepgram stt error", { error: err.message });
          },
        },
      });
    }

    const greeting =
      customGreeting ||
      `Hi, thanks for calling ${this.deps.config.clinicName}. This is Riley, the virtual receptionist. How can I help you today?`;
    this.enqueue(async () => {
      await this.agent?.speakCanned(greeting);
    });
  }

  private onMedia(base64Payload: string): void {
    if (this.ended) return;
    const muLaw = Buffer.from(base64Payload, "base64");
    if (this.sttStream) {
      this.sttStream.sendAudio(muLaw);
      return;
    }

    // Fallback energy VAD for batch STT providers (Groq/Mock)
    const pcm8k = muLawToPcm16(muLaw);
    let energy = 0;
    for (let i = 0; i < pcm8k.length; i += 2) {
      energy += Math.abs(pcm8k.readInt16LE(i));
    }
    const avgAmp = pcm8k.length > 0 ? energy / (pcm8k.length / 2) : 0;

    if (avgAmp > 450) {
      if (!this.fallbackInSpeech) {
        this.fallbackInSpeech = true;
        this.triggerBargeIn();
      }
      this.fallbackSilentFrames = 0;
      this.fallbackChunks.push(pcm8k);
    } else if (this.fallbackInSpeech) {
      this.fallbackChunks.push(pcm8k);
      this.fallbackSilentFrames += 1;
      if (this.fallbackSilentFrames >= 30) {
        // ~600 ms silence
        const joined8k = Buffer.concat(this.fallbackChunks);
        this.fallbackChunks = [];
        this.fallbackInSpeech = false;
        this.fallbackSilentFrames = 0;
        const pcm16k = resamplePcm16(joined8k, 8000, TARGET_SAMPLE_RATE);
        const samples = new Float32Array(pcm16k.length / 2);
        for (let i = 0; i < samples.length; i++) samples[i] = pcm16k.readInt16LE(i * 2) / 32768;
        const wav = encodeWav(samples, TARGET_SAMPLE_RATE);
        const audioMs = Math.round((samples.length / TARGET_SAMPLE_RATE) * 1000);
        this.enqueue(async () => {
          const ctrl = new AbortController();
          const res = await this.deps.stt.transcribe({ wav, signal: ctrl.signal });
          if (res.text.trim()) await this.handleTranscript(res.text, res.ms, audioMs);
        });
      }
    }
  }

  private triggerBargeIn(): void {
    if (!this.currentUtteranceId || !this.agent) return;
    const playedMs = Math.max(0, Math.round(performance.now() - this.sentenceStartAt));
    this.clearTwilioAudio();
    this.agent.interrupt(this.currentUtteranceId, this.currentSentenceId, playedMs);
    this.currentUtteranceId = null;
  }

  private async handleTranscript(text: string, sttMs: number, audioMs: number): Promise<void> {
    if (this.ended || !this.callId || !this.agent) return;
    const turnId = randomUUID();
    this.deps.hub.publish({
      kind: "stt_result",
      callId: this.callId,
      turnId,
      text,
      sttMs,
      audioMs,
      at: new Date().toISOString(),
    });
    const turnStartedAt = performance.now() - sttMs;
    const result = await this.agent.respond(text, { turnId, sttMs, turnStartedAt });
    if (result) {
      this.turnIndex += 1;
      this.deps.hub.publish({
        kind: "turn_complete",
        callId: this.callId,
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
    if (this.guardrails.transferred && this.twilioCallSid && this.deps.twilioClient?.configured && this.deps.config.twilioTransferNumber) {
      setTimeout(() => {
        void this.deps.twilioClient
          ?.transferCall(this.twilioCallSid!, this.deps.config.twilioTransferNumber)
          .catch((err) => this.deps.logger.warn("twilio transfer failed", { error: String(err) }));
      }, 2500);
    }
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err) => {
      this.deps.logger.error("twilio turn failed", { callId: this.callId, error: String(err) });
    });
  }

  private dispose(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.sttStream?.close();
    this.sttStream = null;
    this.agent?.stop();
    if (this.callId) {
      void this.deps.db
        ?.query(
          `UPDATE calls SET ended_at = now(), outcome = COALESCE(outcome, $2), failure_count = $3 WHERE id = $1`,
          [this.callId, reason, this.guardrails.failures],
        )
        .catch(() => {});
      this.deps.hub.publish({
        kind: "call_ended",
        callId: this.callId,
        reason,
        at: new Date().toISOString(),
      });
    }
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
