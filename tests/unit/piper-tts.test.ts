import { describe, expect, it, vi } from "vitest";
import { PiperTts } from "../../src/server/providers/tts/piper";
import { TtsError } from "../../src/server/providers/tts/types";

function pcmResponse(chunks: Uint8Array[], headers: Record<string, string> = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "x-sample-rate": "22050", ...headers },
  });
}

async function collect(iterable: AsyncIterable<{ pcm: Buffer; sampleRate: number }>) {
  const out: Array<{ pcm: Buffer; sampleRate: number }> = [];
  for await (const chunk of iterable) out.push(chunk);
  return out;
}

describe("PiperTts", () => {
  it("streams raw PCM chunks with the sidecar sample rate", async () => {
    const fetchMock = vi.fn(async () =>
      pcmResponse([new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6])]),
    ) as unknown as typeof fetch;

    const tts = new PiperTts({ baseUrl: "http://127.0.0.1:5001", fetchImpl: fetchMock });
    const chunks = await collect(tts.synthesize("Hello there.", { signal: new AbortController().signal }));

    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.sampleRate).toBe(22050);
    expect([...(chunks[0]?.pcm ?? [])]).toEqual([1, 2, 3, 4]);

    const [, init] = (fetchMock as any).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ text: "Hello there." });
  });

  it("does not call the sidecar for blank text", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    const tts = new PiperTts({ baseUrl: "http://x", fetchImpl: fetchMock });
    expect(await collect(tts.synthesize("   ", { signal: new AbortController().signal }))).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a response without a sample rate", async () => {
    const fetchMock = vi.fn(async () => pcmResponse([new Uint8Array([1])], { "x-sample-rate": "" })) as unknown as typeof fetch;
    const tts = new PiperTts({ baseUrl: "http://x", fetchImpl: fetchMock });
    await expect(
      collect(tts.synthesize("Hi.", { signal: new AbortController().signal })),
    ).rejects.toBeInstanceOf(TtsError);
  });

  it("maps an unreachable sidecar to a clear error", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const tts = new PiperTts({ baseUrl: "http://127.0.0.1:5999", fetchImpl: fetchMock });
    await expect(
      collect(tts.synthesize("Hi.", { signal: new AbortController().signal })),
    ).rejects.toThrow(/unreachable/);
  });

  it("reports health from /health", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, voice: "en_US-amy-medium", sampleRate: 22050 }), { status: 200 }),
    ) as unknown as typeof fetch;
    const tts = new PiperTts({ baseUrl: "http://x", fetchImpl: fetchMock });
    await expect(tts.health()).resolves.toMatchObject({ ok: true, voice: "en_US-amy-medium" });
  });
});
