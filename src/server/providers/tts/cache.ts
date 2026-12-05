import type { Logger } from "../../logger.js";
import type { TtsChunk, TtsHealth, TtsProvider } from "./types.js";

/**
 * Replays audio for a fixed set of phrases (greeting, fillers, silence
 * prompts) instead of synthesizing them on every call.
 *
 * Only allow-listed phrases are cached: free-form replies may contain patient
 * details and are never stored. A phrase is cached the first time it is fully
 * synthesized (prewarm at startup, or first use); an aborted synthesis is not.
 */
export class PhraseCacheTts implements TtsProvider {
  readonly name: string;
  private readonly cache = new Map<string, TtsChunk[]>();
  private readonly phrases: Set<string>;

  constructor(
    private readonly inner: TtsProvider,
    phrases: Iterable<string>,
    private readonly logger?: Logger,
  ) {
    this.name = inner.name;
    this.phrases = new Set([...phrases].map(normalize));
  }

  get cachedCount(): number {
    return this.cache.size;
  }

  async *synthesize(text: string, options: { signal: AbortSignal }): AsyncIterable<TtsChunk> {
    const key = normalize(text);
    const hit = this.cache.get(key);
    if (hit) {
      for (const chunk of hit) {
        if (options.signal.aborted) return;
        yield chunk;
      }
      return;
    }
    if (!this.phrases.has(key)) {
      yield* this.inner.synthesize(text, options);
      return;
    }
    const collected: TtsChunk[] = [];
    for await (const chunk of this.inner.synthesize(text, options)) {
      collected.push(chunk);
      yield chunk;
    }
    if (!options.signal.aborted && collected.length > 0) this.cache.set(key, collected);
  }

  health(): Promise<TtsHealth> {
    return this.inner.health ? this.inner.health() : Promise.resolve({ ok: true });
  }

  /**
   * Synthesize every phrase once. Waits for the provider to report healthy
   * (a local sidecar can take a few seconds to load), then fills the cache.
   */
  async prewarm(opts: { waitForHealthyMs?: number } = {}): Promise<number> {
    const deadline = Date.now() + (opts.waitForHealthyMs ?? 60_000);
    while (this.inner.health && Date.now() < deadline) {
      const health = await this.inner.health().catch(() => ({ ok: false }));
      if (health.ok) break;
      await new Promise((r) => setTimeout(r, 1_000));
    }
    const started = Date.now();
    for (const phrase of this.phrases) {
      if (this.cache.has(phrase)) continue;
      try {
        for await (const _ of this.synthesize(phrase, { signal: AbortSignal.timeout(30_000) })) {
          /* fills the cache */
        }
      } catch (error) {
        this.logger?.warn("phrase prewarm failed", { error: error instanceof Error ? error.message : String(error) });
        break; // provider not usable yet; phrases will cache on first use
      }
    }
    this.logger?.info("tts phrase cache ready", { phrases: this.cache.size, ms: Date.now() - started });
    return this.cache.size;
  }
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}
