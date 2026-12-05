import type { TtsChunk, TtsProvider } from "./types.js";

/**
 * Deterministic silent audio for tests and for running the conversation without
 * the Python sidecar (TTS_PROVIDER=silent). It keeps the exact streaming shape
 * of a real provider so playback/ordering code is still exercised.
 */
export class SilentTts implements TtsProvider {
  readonly name = "silent";
  private readonly sampleRate: number;
  private readonly chunksPerSentence: number;
  private readonly msPerSentence: number;

  constructor(options: { sampleRate?: number; msPerSentence?: number; chunksPerSentence?: number } = {}) {
    this.sampleRate = options.sampleRate ?? 16_000;
    this.msPerSentence = options.msPerSentence ?? 400;
    this.chunksPerSentence = options.chunksPerSentence ?? 3;
  }

  async *synthesize(text: string, { signal }: { signal: AbortSignal }): AsyncIterable<TtsChunk> {
    if (!text.trim()) return;
    const totalSamples = Math.round((this.sampleRate * this.msPerSentence) / 1000);
    const perChunk = Math.max(1, Math.floor(totalSamples / this.chunksPerSentence));
    for (let i = 0; i < this.chunksPerSentence; i++) {
      if (signal.aborted) {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      const samples = i === this.chunksPerSentence - 1 ? totalSamples - perChunk * i : perChunk;
      yield {
        pcm: Buffer.alloc(Math.max(0, samples) * 2),
        sampleRate: this.sampleRate,
        channels: 1,
      };
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}
