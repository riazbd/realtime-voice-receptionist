import type { SttProvider, SttRequest, SttResult } from "./types.js";
import { SttError } from "./types.js";
import {
  abortableSleep,
  abortError,
  isAbortError,
  retryAfterMs,
} from "../http.js";
import type { Logger } from "../../logger.js";

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // Groq free-tier limit

export interface GroqWhisperOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  logger?: Logger;
}

/**
 * Groq speech-to-text (OpenAI-compatible /audio/transcriptions).
 * One retry on 429, honouring retry-after. No SDK: the request is tiny and we
 * need exact control over the abort signal and retry policy.
 */
export class GroqWhisperStt implements SttProvider {
  readonly name = "groq-whisper";
  readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly logger?: Logger;

  constructor(options: GroqWhisperOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.groq.com/openai/v1").replace(/\/$/, "");
    this.model = options.model ?? "whisper-large-v3";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? abortableSleep;
    this.logger = options.logger;
  }

  async transcribe({ wav, signal, language = "en" }: SttRequest): Promise<SttResult> {
    if (wav.byteLength > MAX_UPLOAD_BYTES) {
      throw new SttError(
        `audio is ${(wav.byteLength / 1024 / 1024).toFixed(1)} MB, over the 25 MB limit`,
        "audio_too_large",
      );
    }

    const started = performance.now();
    let attempt = 0;

    while (true) {
      if (signal.aborted) throw abortError();
      const form = new FormData();
      // Node's Blob accepts a Uint8Array view; `any` avoids ArrayBufferLike variance noise.
      form.append("file", new Blob([wav as unknown as BlobPart], { type: "audio/wav" }), "utterance.wav");
      form.append("model", this.model);
      form.append("language", language);
      form.append("response_format", "json");
      form.append("temperature", "0");

      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}/audio/transcriptions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}` },
          body: form,
          signal,
        });
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw abortError();
        throw new SttError(`Groq STT network error: ${describe(error)}`, "upstream", undefined, true);
      }

      if (response.status === 429) {
        const waitMs = retryAfterMs(response.headers);
        this.logger?.warn("groq stt rate limited", { waitMs, attempt });
        if (attempt === 0 && waitMs < 8_000) {
          await this.sleep(waitMs, signal);
          attempt += 1;
          continue;
        }
        throw new SttError("Groq STT rate limit exceeded", "rate_limited", 429, true);
      }

      if (!response.ok) {
        const body = await safeText(response);
        const code =
          response.status === 401 || response.status === 403
            ? "auth"
            : response.status === 400 || response.status === 413
              ? "bad_request"
              : "upstream";
        throw new SttError(
          `Groq STT HTTP ${response.status}: ${body.slice(0, 300)}`,
          code,
          response.status,
          response.status >= 500,
        );
      }

      let json: { text?: unknown };
      try {
        json = (await response.json()) as { text?: unknown };
      } catch {
        throw new SttError("Groq STT returned invalid JSON", "upstream", undefined, true);
      }

      const text = typeof json.text === "string" ? json.text.trim() : "";
      return { text, ms: Math.round(performance.now() - started) };
    }
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
