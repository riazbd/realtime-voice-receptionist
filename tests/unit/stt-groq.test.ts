import { describe, expect, it, vi } from "vitest";
import { GroqWhisperStt } from "../../src/server/providers/stt/groq-whisper";
import { SttError } from "../../src/server/providers/stt/types";
import { encodeWav } from "../../src/shared/wav";

const wav = encodeWav(new Float32Array(8000));

function adapter(
  fetchImpl: typeof fetch,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = async () => {},
) {
  return new GroqWhisperStt({
    apiKey: "gsk_test",
    fetchImpl,
    sleep,
    model: "whisper-large-v3",
  });
}

describe("GroqWhisperStt", () => {
  it("posts multipart audio and returns the transcript", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
      expect(init?.method).toBe("POST");
      const body = init?.body as FormData;
      expect(body).toBeInstanceOf(FormData);
      expect(body.get("model")).toBe("whisper-large-v3");
      expect(body.get("language")).toBe("en");
      expect(body.get("temperature")).toBe("0");
      expect((body.get("file") as File).size).toBe(wav.byteLength);
      return new Response(JSON.stringify({ text: "  book a cleaning  " }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const result = await adapter(fetchMock).transcribe({
      wav,
      signal: new AbortController().signal,
    });
    expect(result.text).toBe("book a cleaning");
    expect(result.ms).toBeGreaterThanOrEqual(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries once on 429 and honours retry-after", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("slow down", { status: 429, headers: { "retry-after": "2" } });
      }
      return new Response(JSON.stringify({ text: "second try" }), { status: 200 });
    }) as unknown as typeof fetch;
    const sleep = vi.fn(async () => {});

    const result = await adapter(fetchMock, sleep).transcribe({
      wav,
      signal: new AbortController().signal,
    });
    expect(result.text).toBe("second try");
    expect(sleep).toHaveBeenCalledWith(2000, expect.anything());
    expect(calls).toBe(2);
  });

  it("does not wait out an absurd retry-after; surfaces a rate limit error", async () => {
    const fetchMock = vi.fn(
      async () => new Response("no", { status: 429, headers: { "retry-after": "60" } }),
    ) as unknown as typeof fetch;
    const sleep = vi.fn(async () => {});

    await expect(
      adapter(fetchMock, sleep).transcribe({ wav, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ name: "SttError", code: "rate_limited", status: 429 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("maps auth failures to an actionable error", async () => {
    const fetchMock = vi.fn(
      async () => new Response("bad key", { status: 401 }),
    ) as unknown as typeof fetch;

    await expect(
      adapter(fetchMock).transcribe({ wav, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: "auth", status: 401 });
  });

  it("rejects audio over the 25 MB free-tier limit without a network call", async () => {
    const fetchMock = vi.fn() as unknown as typeof fetch;
    const huge = new Uint8Array(26 * 1024 * 1024);
    await expect(
      adapter(fetchMock).transcribe({ wav: huge, signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(SttError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("propagates aborts", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;

    const pending = adapter(fetchMock).transcribe({ wav, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
  });
});
