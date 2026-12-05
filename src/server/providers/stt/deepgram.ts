import WebSocket from "ws";
import type {
  SttProvider,
  SttRequest,
  SttResult,
  StreamingSttOptions,
  StreamingSttSession,
} from "./types.js";
import { SttError } from "./types.js";
import { abortableSleep, abortError, isAbortError, retryAfterMs } from "../http.js";
import type { Logger } from "../../logger.js";

export interface DeepgramSttOptions {
  apiKey: string;
  model?: string;
  restBaseUrl?: string;
  wsBaseUrl?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  logger?: Logger;
}

/**
 * Deepgram Nova-3 STT provider supporting both real-time WebSocket streaming
 * (sub-300 ms endpointing + interim transcripts) and REST WAV fallback.
 */
export class DeepgramStt implements SttProvider {
  readonly name = "deepgram";
  readonly model: string;
  readonly supportsStreaming = true;
  private readonly apiKey: string;
  private readonly restBaseUrl: string;
  private readonly wsBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly logger?: Logger;

  constructor(options: DeepgramSttOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? "nova-3";
    this.restBaseUrl = (options.restBaseUrl ?? "https://api.deepgram.com/v1").replace(/\/$/, "");
    this.wsBaseUrl = (options.wsBaseUrl ?? "wss://api.deepgram.com/v1").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? abortableSleep;
    this.logger = options.logger;
  }

  async transcribe({ wav, signal, language = "en" }: SttRequest): Promise<SttResult> {
    const started = performance.now();
    const url = new URL(`${this.restBaseUrl}/listen`);
    url.searchParams.set("model", this.model);
    url.searchParams.set("language", language);
    url.searchParams.set("smart_format", "true");

    let attempt = 0;
    while (true) {
      if (signal.aborted) throw abortError();
      let response: Response;
      try {
        response = await this.fetchImpl(url.toString(), {
          method: "POST",
          headers: {
            Authorization: `Token ${this.apiKey}`,
            "Content-Type": "audio/wav",
          },
          body: wav as unknown as BodyInit,
          signal,
        });
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw abortError();
        throw new SttError(`Deepgram STT network error: ${describe(error)}`, "upstream", undefined, true);
      }

      if (response.status === 429) {
        const waitMs = retryAfterMs(response.headers);
        if (attempt === 0 && waitMs < 8_000) {
          await this.sleep(waitMs, signal);
          attempt += 1;
          continue;
        }
        throw new SttError("Deepgram STT rate limit exceeded", "rate_limited", 429, true);
      }

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        const code =
          response.status === 401 || response.status === 403
            ? "auth"
            : response.status === 400 || response.status === 413
              ? "bad_request"
              : "upstream";
        throw new SttError(
          `Deepgram STT HTTP ${response.status}: ${body.slice(0, 300)}`,
          code,
          response.status,
          response.status >= 500,
        );
      }

      const json = (await response.json()) as {
        results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> };
      };
      const transcript =
        json.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() ?? "";
      return { text: transcript, ms: Math.round(performance.now() - started) };
    }
  }

  openStream(options: StreamingSttOptions): StreamingSttSession {
    const url = new URL(`${this.wsBaseUrl}/listen`);
    url.searchParams.set("model", this.model);
    url.searchParams.set("encoding", options.encoding);
    url.searchParams.set("sample_rate", String(options.sampleRate));
    url.searchParams.set("channels", "1");
    url.searchParams.set("language", options.language ?? "en");
    url.searchParams.set("interim_results", "true");
    url.searchParams.set("endpointing", "300");
    url.searchParams.set("utterance_end_ms", "1000");
    url.searchParams.set("vad_events", "true");
    url.searchParams.set("smart_format", "true");

    const socket = new WebSocket(url.toString(), {
      headers: { Authorization: `Token ${this.apiKey}` },
    });

    let open = false;
    let closed = false;
    const pendingAudio: Buffer[] = [];
    let finalSegments: string[] = [];
    let utteranceStartAt = 0;
    let utteranceBytes = 0;
    let lastAudioAt = 0;

    const bytesPerSecond =
      options.encoding === "mulaw" ? options.sampleRate : options.sampleRate * 2;

    const keepAlive = setInterval(() => {
      if (!open || closed || socket.readyState !== WebSocket.OPEN) return;
      try {
        socket.send(JSON.stringify({ type: "KeepAlive" }));
      } catch {
        /* ignore */
      }
    }, 5_000);

    const flushUtterance = (explicitText?: string) => {
      const combined = (explicitText ?? finalSegments.join(" ")).trim();
      const audioMs =
        bytesPerSecond > 0 ? Math.round((utteranceBytes / bytesPerSecond) * 1000) : 0;
      const sttMs =
        lastAudioAt > 0 ? Math.max(20, Math.round(performance.now() - lastAudioAt)) : 120;
      finalSegments = [];
      utteranceBytes = 0;
      utteranceStartAt = 0;
      if (combined) {
        options.callbacks.onFinal?.({ text: combined, sttMs, audioMs });
      }
    };

    socket.on("open", () => {
      open = true;
      for (const chunk of pendingAudio) {
        if (socket.readyState === WebSocket.OPEN) socket.send(chunk);
      }
      pendingAudio.length = 0;
    });

    socket.on("message", (raw) => {
      let msg: {
        type?: string;
        is_final?: boolean;
        speech_final?: boolean;
        channel?: { alternatives?: Array<{ transcript?: string }> };
      };
      try {
        msg = JSON.parse(raw.toString()) as typeof msg;
      } catch {
        return;
      }

      if (msg.type === "SpeechStarted") {
        if (utteranceStartAt === 0) utteranceStartAt = performance.now();
        options.callbacks.onSpeechStarted?.();
        return;
      }

      if (msg.type === "UtteranceEnd") {
        if (finalSegments.length > 0) flushUtterance();
        return;
      }

      if (msg.type === "Results") {
        const transcript = msg.channel?.alternatives?.[0]?.transcript?.trim() ?? "";
        if (!msg.is_final) {
          if (transcript) {
            const preview = [...finalSegments, transcript].join(" ").trim();
            options.callbacks.onInterim?.(preview);
          }
          return;
        }

        if (transcript) finalSegments.push(transcript);
        if (msg.speech_final) {
          flushUtterance();
        } else if (finalSegments.length > 0) {
          options.callbacks.onInterim?.(finalSegments.join(" ").trim());
        }
      }
    });

    socket.on("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 502;
      const code = status === 401 || status === 403 ? "auth" : status === 429 ? "rate_limited" : "upstream";
      const err = new SttError(`Deepgram WS rejected HTTP ${status}`, code, status, status >= 500);
      this.logger?.warn("deepgram ws rejected", { status });
      options.callbacks.onError?.(err);
    });

    socket.on("error", (error) => {
      if (closed) return;
      this.logger?.warn("deepgram ws error", { error: error.message });
      options.callbacks.onError?.(
        new SttError(`Deepgram stream error: ${error.message}`, "upstream", undefined, true),
      );
    });

    socket.on("close", () => {
      clearInterval(keepAlive);
      if (!closed) {
        closed = true;
        options.callbacks.onClose?.();
      }
    });

    return {
      sendAudio(audio: Uint8Array) {
        if (closed || audio.byteLength === 0) return;
        const copy = Buffer.from(audio);
        if (utteranceStartAt === 0) utteranceStartAt = performance.now();
        utteranceBytes += copy.byteLength;
        lastAudioAt = performance.now();
        if (!open) {
          if (pendingAudio.length < 120) pendingAudio.push(copy);
          return;
        }
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(copy);
        }
      },
      finalize() {
        if (closed) return;
        if (open && socket.readyState === WebSocket.OPEN) {
          try {
            socket.send(JSON.stringify({ type: "Finalize" }));
          } catch {
            /* ignore */
          }
        }
      },
      close() {
        if (closed) return;
        closed = true;
        clearInterval(keepAlive);
        try {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "CloseStream" }));
          }
          socket.close();
        } catch {
          /* already closed */
        }
      },
    };
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
