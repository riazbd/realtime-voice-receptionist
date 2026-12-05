import type { TtsChunk, TtsHealth, TtsProvider } from "./types.js";
import { TtsError } from "./types.js";
import { isAbortError } from "../http.js";
import type { Logger } from "../../logger.js";

const MAX_TEXT_CHARS = 600;

export interface KokoroTtsOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
  logger?: Logger;
}

/**
 * Streams raw PCM from the local Kokoro sidecar. Kokoro-82M runs entirely
 * on-device via ONNX Runtime, so there is no API key and no network after the
 * model is downloaded. The sidecar keeps the model resident (~1-2 s load),
 * so turns see ~200 ms first-audio latency after warmup.
 */
export class KokoroTts implements TtsProvider {
  readonly name = "kokoro";
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: Logger;

  constructor(options: KokoroTtsOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
  }

  async health(): Promise<TtsHealth> {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (!response.ok) return { ok: false };
      const body = (await response.json()) as {
        ok?: boolean;
        voice?: string;
        sampleRate?: number;
        loadMs?: number;
        warmupMs?: number;
      };
      return {
        ok: body.ok === true,
        voice: body.voice,
        sampleRate: body.sampleRate,
        loadMs: body.loadMs,
        warmupMs: body.warmupMs,
      };
    } catch {
      return { ok: false };
    }
  }

  async *synthesize(text: string, { signal }: { signal: AbortSignal }): AsyncIterable<TtsChunk> {
    const clean = text.trim();
    if (!clean) return;
    if (clean.length > MAX_TEXT_CHARS) {
      throw new TtsError(`text is ${clean.length} chars, over the ${MAX_TEXT_CHARS} limit`, "text_too_long");
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/synthesize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: clean }),
        signal,
      });
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw abortError();
      throw new TtsError(`Kokoro sidecar unreachable: ${describe(error)}`, "unreachable");
    }

    if (!response.ok) {
      const body = await safeText(response);
      throw new TtsError(
        `Kokoro HTTP ${response.status}: ${body.slice(0, 200)}`,
        "upstream",
        response.status,
      );
    }

    const sampleRate = Number(response.headers.get("x-sample-rate") ?? "0");
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new TtsError("Kokoro response is missing X-Sample-Rate", "bad_response");
    }
    if (!response.body) throw new TtsError("Kokoro response has no body", "bad_response");

    const reader = response.body.getReader();
    let chunks = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        chunks += 1;
        yield { pcm: Buffer.from(value), sampleRate, channels: 1 };
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw abortError();
      throw new TtsError(`Kokoro stream failed: ${describe(error)}`, "upstream");
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* stream already closed */
      }
    }

    if (chunks === 0) this.logger?.warn("kokoro returned no audio", { chars: clean.length });
  }
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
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
