import type { TtsChunk, TtsHealth, TtsProvider } from "./types.js";
import { TtsError } from "./types.js";
import { abortableSleep, isAbortError, retryAfterMs } from "../http.js";
import type { Logger } from "../../logger.js";

const MAX_TEXT_CHARS = 2000;
const SAMPLE_RATE = 24_000;

export interface DeepgramTtsOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  sampleRate?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  logger?: Logger;
}

/**
 * Deepgram Aura-2 over HTTPS: one request per sentence, raw 24 kHz s16le PCM
 * streamed back in chunks, cancelled through the AbortSignal on barge-in.
 * Each request that needs a new connection pays TCP + TLS first (about 600 ms
 * from our test network), so DeepgramWsTts is the default and this is its fallback.
 */
export class DeepgramTts implements TtsProvider {
  readonly name = "deepgram-aura";
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly sampleRate: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly logger?: Logger;

  constructor(options: DeepgramTtsOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? "aura-2-thalia-en";
    this.baseUrl = (options.baseUrl ?? "https://api.deepgram.com/v1").replace(/\/$/, "");
    this.sampleRate = options.sampleRate ?? SAMPLE_RATE;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? abortableSleep;
    this.logger = options.logger;
  }

  async health(): Promise<TtsHealth> {
    return { ok: this.apiKey.length > 0, voice: this.model, sampleRate: this.sampleRate };
  }

  async *synthesize(text: string, { signal }: { signal: AbortSignal }): AsyncIterable<TtsChunk> {
    const clean = text.trim();
    if (!clean) return;
    if (clean.length > MAX_TEXT_CHARS) {
      throw new TtsError(`text is ${clean.length} chars, over the ${MAX_TEXT_CHARS} limit`, "text_too_long");
    }

    const url = new URL(`${this.baseUrl}/speak`);
    url.searchParams.set("model", this.model);
    url.searchParams.set("encoding", "linear16");
    url.searchParams.set("sample_rate", String(this.sampleRate));
    url.searchParams.set("container", "none");

    let attempt = 0;
    let response: Response;
    while (true) {
      if (signal.aborted) throw abortError();
      try {
        response = await this.fetchImpl(url.toString(), {
          method: "POST",
          headers: {
            Authorization: `Token ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ text: clean }),
          signal,
        });
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw abortError();
        throw new TtsError(`Deepgram TTS network error: ${describe(error)}`, "unreachable");
      }

      if (response.status === 429) {
        const waitMs = retryAfterMs(response.headers);
        await response.text().catch(() => "");
        if (attempt === 0 && waitMs < 5_000) {
          await this.sleep(waitMs, signal);
          attempt += 1;
          continue;
        }
        throw new TtsError("Deepgram TTS rate limit exceeded", "upstream", 429);
      }
      break;
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new TtsError(
        `Deepgram TTS HTTP ${response.status}: ${body.slice(0, 200)}`,
        "upstream",
        response.status,
      );
    }
    if (!response.body) throw new TtsError("Deepgram TTS response has no body", "bad_response");

    const reader = response.body.getReader();
    let carryByte: number | null = null;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        let buf = Buffer.from(value);
        if (carryByte !== null) {
          buf = Buffer.concat([Buffer.from([carryByte]), buf]);
          carryByte = null;
        }
        if (buf.byteLength % 2 === 1) {
          carryByte = buf[buf.byteLength - 1] ?? null;
          buf = buf.subarray(0, buf.byteLength - 1);
        }
        if (buf.byteLength > 0) {
          yield { pcm: buf, sampleRate: this.sampleRate, channels: 1 };
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw abortError();
      throw new TtsError(`Deepgram TTS stream failed: ${describe(error)}`, "upstream");
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
    }
  }
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
