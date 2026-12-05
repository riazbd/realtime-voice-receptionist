import { describe, expect, it } from "vitest";
import { PhraseCacheTts } from "../../src/server/providers/tts/cache";
import type { TtsChunk, TtsProvider } from "../../src/server/providers/tts/types";
import { cacheablePhrases, inboundGreeting, LOOKUP_FILLERS } from "../../src/server/agent/phrases";
import { speechSegments } from "../../src/server/agent/sentences";

class CountingTts implements TtsProvider {
  readonly name = "counting";
  calls: string[] = [];
  async *synthesize(text: string, { signal }: { signal: AbortSignal }): AsyncIterable<TtsChunk> {
    this.calls.push(text);
    for (let i = 0; i < 3; i++) {
      if (signal.aborted) return;
      yield { pcm: Buffer.from([i, text.length]), sampleRate: 24000, channels: 1 };
    }
  }
}

async function drain(tts: TtsProvider, text: string, signal = new AbortController().signal): Promise<TtsChunk[]> {
  const out: TtsChunk[] = [];
  for await (const chunk of tts.synthesize(text, { signal })) out.push(chunk);
  return out;
}

describe("PhraseCacheTts", () => {
  it("synthesizes an allow-listed phrase once and replays identical audio", async () => {
    const inner = new CountingTts();
    const tts = new PhraseCacheTts(inner, ["One moment, let me check."]);
    const first = await drain(tts, "One moment, let me check.");
    const second = await drain(tts, " One moment,  let me check. ");
    expect(inner.calls).toHaveLength(1);
    expect(second).toEqual(first);
  });

  it("never caches free-form replies (they can contain patient details)", async () => {
    const inner = new CountingTts();
    const tts = new PhraseCacheTts(inner, ["Hello."]);
    await drain(tts, "Your appointment is Friday, Alex.");
    await drain(tts, "Your appointment is Friday, Alex.");
    expect(inner.calls).toHaveLength(2);
    expect(tts.cachedCount).toBe(0);
  });

  it("does not cache a synthesis that was cut off by barge-in", async () => {
    const inner = new CountingTts();
    const tts = new PhraseCacheTts(inner, ["Hello."]);
    const ctrl = new AbortController();
    for await (const _chunk of tts.synthesize("Hello.", { signal: ctrl.signal })) ctrl.abort();
    expect(tts.cachedCount).toBe(0);
  });

  it("prewarms every phrase", async () => {
    const inner = new CountingTts();
    const phrases = cacheablePhrases("Riverside Dental");
    const tts = new PhraseCacheTts(inner, phrases);
    await expect(tts.prewarm({ waitForHealthyMs: 0 })).resolves.toBe(phrases.length);
  });

  it("caches the greeting as the same segments the agent sends to TTS", () => {
    const phrases = cacheablePhrases("Riverside Dental");
    for (const segment of speechSegments(inboundGreeting("Riverside Dental"))) expect(phrases).toContain(segment);
    for (const filler of LOOKUP_FILLERS) expect(phrases).toContain(filler);
  });
});
