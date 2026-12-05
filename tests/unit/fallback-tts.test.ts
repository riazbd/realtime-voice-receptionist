import { describe, expect, it } from "vitest";
import { FallbackTts } from "../../src/server/providers/tts/fallback";
import { TtsError, type TtsChunk, type TtsProvider } from "../../src/server/providers/tts/types";

function makeChunk(bytes: number[]): TtsChunk {
  return { pcm: Buffer.from(bytes), sampleRate: 24_000, channels: 1 };
}

describe("FallbackTts", () => {
  it("uses primary TTS when it succeeds", async () => {
    const primary: TtsProvider = {
      name: "primary",
      async *synthesize() {
        yield makeChunk([1, 2]);
      },
    };
    const fallback: TtsProvider = {
      name: "fallback",
      async *synthesize() {
        yield makeChunk([9, 9]);
      },
    };

    const tts = new FallbackTts(primary, fallback);
    const out: Buffer[] = [];
    for await (const c of tts.synthesize("Hi", { signal: new AbortController().signal })) {
      out.push(c.pcm);
    }
    expect(Buffer.concat(out)).toEqual(Buffer.from([1, 2]));
  });

  it("fails over automatically to local fallback when primary errors before audio", async () => {
    const primary: TtsProvider = {
      name: "deepgram-aura",
      async *synthesize() {
        throw new TtsError("Deepgram TTS HTTP 402: insufficient credits", "upstream", 402);
      },
    };
    const fallback: TtsProvider = {
      name: "kokoro",
      async *synthesize() {
        yield makeChunk([3, 4, 5, 6]);
      },
    };

    const tts = new FallbackTts(primary, fallback);
    const out: Buffer[] = [];
    for await (const c of tts.synthesize("Hi", { signal: new AbortController().signal })) {
      out.push(c.pcm);
    }
    expect(Buffer.concat(out)).toEqual(Buffer.from([3, 4, 5, 6]));
  });

  it("does not trigger fallback when the turn was aborted (barge-in)", async () => {
    const controller = new AbortController();
    let fallbackCalled = false;

    const primary: TtsProvider = {
      name: "deepgram-aura",
      async *synthesize() {
        controller.abort();
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      },
    };
    const fallback: TtsProvider = {
      name: "kokoro",
      async *synthesize() {
        fallbackCalled = true;
        yield makeChunk([1, 2]);
      },
    };

    const tts = new FallbackTts(primary, fallback);
    await expect(async () => {
      for await (const _ of tts.synthesize("Hi", { signal: controller.signal })) {
        /* drain */
      }
    }).rejects.toThrow(/aborted/);
    expect(fallbackCalled).toBe(false);
  });
});
