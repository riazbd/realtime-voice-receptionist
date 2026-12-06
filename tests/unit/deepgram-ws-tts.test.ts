import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { DeepgramWsTts } from "../../src/server/providers/tts/deepgram-ws";
import type { TtsChunk, TtsProvider } from "../../src/server/providers/tts/types";

interface FakeOptions {
  /** Audio frames sent per Flush. Odd sizes exercise the byte-carry. */
  frames?: number[];
  frameDelayMs?: number;
  /** Close the connection when it receives a Flush, before any audio. */
  dieOnFlush?: boolean;
  rejectStatus?: number;
}

/** Just enough of Deepgram's /v1/speak WebSocket: Speak, Flush -> audio + Flushed, Clear -> Cleared. */
async function fakeDeepgram(options: FakeOptions = {}) {
  const connections: Array<{ ws: WebSocket; messages: Array<{ type: string; text?: string }>; url: string; auth?: string }> = [];
  const server = new WebSocketServer({
    port: 0,
    verifyClient: (_info, done) => (options.rejectStatus ? done(false, options.rejectStatus) : done(true)),
  });
  server.on("connection", (ws, req) => {
    const conn = { ws, messages: [] as Array<{ type: string; text?: string }>, url: req.url ?? "", auth: req.headers.authorization };
    connections.push(conn);
    let cleared = false;
    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string; text?: string };
      conn.messages.push(msg);
      if (msg.type === "Flush") {
        if (options.dieOnFlush) return ws.close();
        cleared = false;
        for (const size of options.frames ?? [3, 5, 4]) {
          if (options.frameDelayMs) await new Promise((r) => setTimeout(r, options.frameDelayMs));
          if (cleared || ws.readyState !== ws.OPEN) return;
          ws.send(Buffer.alloc(size, 1));
        }
        ws.send(JSON.stringify({ type: "Flushed", sequence_id: 0 }));
      } else if (msg.type === "Clear") {
        cleared = true;
        ws.send(JSON.stringify({ type: "Cleared", sequence_id: 0 }));
      }
    });
  });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}/v1`,
    connections,
    flushes: () => connections.map((c) => c.messages.filter((m) => m.type === "Flush").length),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

class RecordingFallback implements TtsProvider {
  readonly name = "http";
  texts: string[] = [];
  async *synthesize(text: string): AsyncIterable<TtsChunk> {
    this.texts.push(text);
    yield { pcm: Buffer.alloc(4), sampleRate: 24_000, channels: 1 };
  }
}

async function bytesOf(tts: TtsProvider, text: string, signal = new AbortController().signal) {
  const chunks: Buffer[] = [];
  for await (const c of tts.synthesize(text, { signal })) chunks.push(c.pcm);
  return chunks;
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(fake: FakeOptions = {}, extra: Partial<ConstructorParameters<typeof DeepgramWsTts>[0]> = {}) {
  const server = await fakeDeepgram(fake);
  const fallback = new RecordingFallback();
  const tts = new DeepgramWsTts({ apiKey: "dg", fallback, wsBaseUrl: server.url, ...extra });
  cleanups.push(server.close, () => tts.close());
  return { server, fallback, tts };
}

describe("DeepgramWsTts", () => {
  it("streams even-length PCM over one reused socket with the right query and auth", async () => {
    const { server, tts, fallback } = await setup();
    for (const text of ["One.", "Two.", "Three."]) {
      const chunks = await bytesOf(tts, text);
      expect(chunks.every((c) => c.byteLength % 2 === 0)).toBe(true);
      expect(chunks.reduce((n, c) => n + c.byteLength, 0)).toBe(12);
    }
    expect(fallback.texts).toEqual([]);
    // One socket did the work; at most one more was opened as a warm spare.
    expect(server.connections.length).toBeLessThanOrEqual(2);
    expect(server.flushes().reduce((a, b) => a + b, 0)).toBe(3);
    const speaks = server.connections.flatMap((c) => c.messages.filter((m) => m.type === "Speak").map((m) => m.text));
    expect(speaks).toEqual(["One.", "Two.", "Three."]);
    expect(server.connections[0]!.url).toContain("encoding=linear16");
    expect(server.connections[0]!.url).toContain("sample_rate=24000");
    expect(server.connections[0]!.auth).toBe("Token dg");
  });

  it("opens a warm spare on health() so the first sentence skips the handshake", async () => {
    const { server, tts } = await setup();
    await tts.health();
    await new Promise((r) => setTimeout(r, 100));
    expect(server.connections.length).toBe(1);
    await bytesOf(tts, "Hello.");
    expect(server.connections[0]!.messages.some((m) => m.type === "Speak")).toBe(true);
  });

  it("on barge-in sends Clear and reuses the socket once Deepgram confirms", async () => {
    const { server, tts } = await setup({ frames: [4, 4, 4, 4, 4, 4], frameDelayMs: 30 }, { spareSockets: 0 });
    const controller = new AbortController();
    const got: Buffer[] = [];
    await expect(
      (async () => {
        for await (const c of tts.synthesize("A long sentence.", { signal: controller.signal })) {
          got.push(c.pcm);
          controller.abort();
        }
      })(),
    ).rejects.toThrow(/aborted/);
    expect(got.length).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(server.connections[0]!.messages.map((m) => m.type)).toContain("Clear");

    await bytesOf(tts, "Next.");
    expect(server.connections.length).toBe(1);
  });

  it("falls back to HTTP when the socket dies before any audio", async () => {
    const { tts, fallback } = await setup({ dieOnFlush: true });
    const chunks = await bytesOf(tts, "Hello there.");
    expect(chunks.length).toBe(1);
    expect(fallback.texts).toEqual(["Hello there."]);
  });

  it("falls back to HTTP when Deepgram rejects the socket", async () => {
    const { tts, fallback } = await setup({ rejectStatus: 401 });
    await bytesOf(tts, "Hello.");
    expect(fallback.texts).toEqual(["Hello."]);
  });

  it("spreads sentences across sockets to stay under 18 flushes per socket per minute", async () => {
    const { server, tts, fallback } = await setup({ frames: [2] }, { now: () => 1_000 });
    for (let i = 0; i < 20; i++) await bytesOf(tts, `Sentence ${i}.`);
    expect(fallback.texts).toEqual([]);
    expect(Math.max(...server.flushes())).toBeLessThanOrEqual(18);
    expect(server.flushes().reduce((a, b) => a + b, 0)).toBe(20);
  });
});
