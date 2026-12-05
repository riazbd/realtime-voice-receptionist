import type { TtsChunk, TtsHealth, TtsProvider } from "./types.js";
import type { Logger } from "../../logger.js";

/**
 * Wraps a primary cloud TTS (e.g. Deepgram Aura-2) with an automatic runtime
 * fallback (e.g. local Kokoro/Piper sidecar). If the primary fails before
 * emitting audio and the turn wasn't aborted, synthesis seamlessly fails over.
 */
export class FallbackTts implements TtsProvider {
  readonly name: string;

  constructor(
    private readonly primary: TtsProvider,
    private readonly fallback: TtsProvider,
    private readonly logger?: Logger,
  ) {
    this.name = `${primary.name}+${fallback.name}`;
  }

  async health(): Promise<TtsHealth> {
    const [p, f] = await Promise.all([
      this.primary.health ? this.primary.health() : Promise.resolve<TtsHealth>({ ok: true }),
      this.fallback.health ? this.fallback.health() : Promise.resolve<TtsHealth>({ ok: false }),
    ]);
    return {
      ok: p.ok || f.ok,
      voice: p.ok ? p.voice : f.voice,
      sampleRate: p.ok ? p.sampleRate : f.sampleRate,
      loadMs: f.loadMs,
      warmupMs: f.warmupMs,
    };
  }

  async *synthesize(text: string, options: { signal: AbortSignal }): AsyncIterable<TtsChunk> {
    let emitted = false;
    try {
      for await (const chunk of this.primary.synthesize(text, options)) {
        emitted = true;
        yield chunk;
      }
      return;
    } catch (error) {
      if (options.signal.aborted || isAbortError(error) || emitted) {
        throw error;
      }
      this.logger?.warn("primary TTS failed, falling back to local TTS", {
        primary: this.primary.name,
        fallback: this.fallback.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    yield* this.fallback.synthesize(text, options);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
