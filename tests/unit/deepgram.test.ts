import { describe, expect, it, vi } from "vitest";
import { DeepgramStt } from "../../src/server/providers/stt/deepgram";
import { DeepgramTts } from "../../src/server/providers/tts/deepgram";

describe("DeepgramStt", () => {
  it("transcribes WAV via REST fallback", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toContain("model=nova-3");
      return new Response(
        JSON.stringify({
          results: { channels: [{ alternatives: [{ transcript: "Book a cleaning tomorrow." }] }] },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const stt = new DeepgramStt({ apiKey: "dg_test", fetchImpl: fetchMock });
    const res = await stt.transcribe({ wav: new Uint8Array(64), signal: new AbortController().signal });
    expect(res.text).toBe("Book a cleaning tomorrow.");
  });

  it("maps 401/403 to auth error", async () => {
    const fetchMock = vi.fn(async () => new Response("bad key", { status: 401 })) as unknown as typeof fetch;
    const stt = new DeepgramStt({ apiKey: "bad", fetchImpl: fetchMock });
    await expect(
      stt.transcribe({ wav: new Uint8Array(64), signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: "auth" });
  });
});

describe("DeepgramTts", () => {
  it("streams aligned s16le PCM chunks from Aura-2", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // Odd byte boundaries test carry-byte alignment
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5, 6]));
        controller.close();
      },
    });
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toContain("model=aura-2-thalia-en");
      expect(String(url)).toContain("encoding=linear16");
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const tts = new DeepgramTts({ apiKey: "dg_test", fetchImpl: fetchMock });
    const chunks: Buffer[] = [];
    for await (const c of tts.synthesize("Hello!", { signal: new AbortController().signal })) {
      expect(c.pcm.byteLength % 2).toBe(0);
      expect(c.sampleRate).toBe(24_000);
      chunks.push(c.pcm);
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
  });
});
