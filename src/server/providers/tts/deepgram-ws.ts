import WebSocket from "ws";
import type { TtsChunk, TtsHealth, TtsProvider } from "./types.js";
import { TtsError } from "./types.js";
import type { Logger } from "../../logger.js";

const MAX_TEXT_CHARS = 2000;
const WINDOW_MS = 60_000;
// Deepgram's documented per-socket limits are 20 Flush messages and 2,400 characters
// per 60 s, and a 1 hour session. Stay under them with some margin.
const MAX_FLUSHES_PER_WINDOW = 18;
const MAX_CHARS_PER_WINDOW = 2_200;
const MAX_SOCKET_AGE_MS = 50 * 60_000;
const CLEAR_TIMEOUT_MS = 1_500;

export interface DeepgramWsTtsOptions {
  apiKey: string;
  model?: string;
  sampleRate?: number;
  wsBaseUrl?: string;
  /** Used when no socket is usable (budget spent, connect failed) or a socket dies before any audio. */
  fallback: TtsProvider;
  /** Warm sockets kept open and idle, ready for the next sentence. */
  spareSockets?: number;
  maxSockets?: number;
  connectTimeoutMs?: number;
  logger?: Logger;
  now?: () => number;
}

interface PooledSocket {
  id: number;
  ws: WebSocket;
  openedAt: number;
  open: Promise<boolean>;
  alive: boolean;
  busy: boolean;
  flushes: number[];
  chars: Array<{ at: number; n: number }>;
  listener: ((data: WebSocket.RawData, isBinary: boolean) => void) | null;
  onDeath: (() => void) | null;
}

/**
 * Deepgram Aura-2 over its streaming WebSocket, with a small pool of open sockets.
 *
 * Why: from a network about 290 ms from Deepgram, a fresh HTTPS request spends about
 * 600 ms on TCP + TLS before synthesis starts, and Deepgram drops idle HTTP connections
 * after about 5 s, so nearly every turn paid it. A socket opened ahead of time stays
 * open while idle (tested past 70 s), so first audio costs one round trip plus
 * synthesis: about 330 ms instead of about 900 ms in our measurements.
 *
 * One sentence in flight per socket (Speak + Flush, read until Flushed). Barge-in sends
 * Clear and the socket goes back to the pool once Deepgram confirms with Cleared.
 */
export class DeepgramWsTts implements TtsProvider {
  readonly name = "deepgram-aura-ws";
  readonly model: string;
  private readonly apiKey: string;
  private readonly sampleRate: number;
  private readonly wsBaseUrl: string;
  private readonly fallback: TtsProvider;
  private readonly spareSockets: number;
  private readonly maxSockets: number;
  private readonly connectTimeoutMs: number;
  private readonly logger?: Logger;
  private readonly now: () => number;
  private readonly pool = new Set<PooledSocket>();
  private nextId = 1;
  private closed = false;

  constructor(options: DeepgramWsTtsOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? "aura-2-thalia-en";
    this.sampleRate = options.sampleRate ?? 24_000;
    this.wsBaseUrl = (options.wsBaseUrl ?? "wss://api.deepgram.com/v1").replace(/\/$/, "");
    this.fallback = options.fallback;
    this.spareSockets = options.spareSockets ?? 1;
    this.maxSockets = options.maxSockets ?? 6;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
  }

  async health(): Promise<TtsHealth> {
    this.topUp();
    return { ok: this.apiKey.length > 0, voice: this.model, sampleRate: this.sampleRate };
  }

  /** Sockets currently open (for tests and diagnostics). */
  get openSockets(): number {
    return [...this.pool].filter((s) => s.alive).length;
  }

  close(): void {
    this.closed = true;
    for (const s of this.pool) this.retire(s);
  }

  async *synthesize(text: string, { signal }: { signal: AbortSignal }): AsyncIterable<TtsChunk> {
    const clean = text.trim();
    if (!clean) return;
    if (clean.length > MAX_TEXT_CHARS) {
      throw new TtsError(`text is ${clean.length} chars, over the ${MAX_TEXT_CHARS} limit`, "text_too_long");
    }
    if (signal.aborted) throw abortError();

    const socket = await this.acquire(clean.length);
    if (!socket) {
      yield* this.fallback.synthesize(clean, { signal });
      return;
    }

    let yielded = false;
    try {
      for await (const chunk of this.speakOn(socket, clean, signal)) {
        yielded = true;
        yield chunk;
      }
    } catch (error) {
      if (error instanceof SocketLost && !yielded && !signal.aborted) {
        this.logger?.warn("deepgram tts socket lost before audio; using HTTP", { reason: error.message });
        yield* this.fallback.synthesize(clean, { signal });
        return;
      }
      throw error;
    }
  }

  private async *speakOn(socket: PooledSocket, text: string, signal: AbortSignal): AsyncIterable<TtsChunk> {
    const queue: Array<Buffer> = [];
    let finished = false;
    let failure: Error | null = null;
    let wake: (() => void) | null = null;
    const notify = () => {
      wake?.();
      wake = null;
    };

    socket.listener = (data, isBinary) => {
      if (isBinary) {
        queue.push(toBuffer(data));
        notify();
        return;
      }
      let msg: { type?: string; description?: string; err_msg?: string };
      try {
        msg = JSON.parse(data.toString()) as typeof msg;
      } catch {
        return;
      }
      if (msg.type === "Flushed") {
        finished = true;
        notify();
      } else if (msg.type === "Warning" || msg.type === "Error") {
        this.logger?.warn("deepgram tts socket message", { type: msg.type, detail: msg.description ?? msg.err_msg });
        if (msg.type === "Error") {
          failure = new SocketLost(msg.description ?? msg.err_msg ?? "error message");
          notify();
        }
      }
    };
    socket.onDeath = () => {
      failure = new SocketLost("socket closed");
      notify();
    };
    const onAbort = () => notify();
    signal.addEventListener("abort", onAbort);

    const at = this.now();
    socket.flushes.push(at);
    socket.chars.push({ at, n: text.length });
    let carry: number | null = null;
    let completed = false;
    try {
      socket.ws.send(JSON.stringify({ type: "Speak", text }));
      socket.ws.send(JSON.stringify({ type: "Flush" }));

      while (true) {
        if (signal.aborted) throw abortError();
        const next = queue.shift();
        if (next) {
          let buf = next;
          if (carry !== null) {
            buf = Buffer.concat([Buffer.from([carry]), buf]);
            carry = null;
          }
          if (buf.byteLength % 2 === 1) {
            carry = buf[buf.byteLength - 1] ?? null;
            buf = buf.subarray(0, buf.byteLength - 1);
          }
          if (buf.byteLength > 0) yield { pcm: buf, sampleRate: this.sampleRate, channels: 1 };
          continue;
        }
        if (failure) throw failure;
        if (finished) {
          completed = true;
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      socket.listener = null;
      socket.onDeath = null;
      if (completed) {
        this.release(socket);
      } else if (failure) {
        this.retire(socket);
      } else {
        // Aborted (barge-in) or the consumer stopped early: drop queued audio on Deepgram's side.
        void this.clearAndRelease(socket);
      }
    }
  }

  private async clearAndRelease(socket: PooledSocket): Promise<void> {
    if (!socket.alive) return this.retire(socket);
    const cleared = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), CLEAR_TIMEOUT_MS);
      socket.onDeath = () => {
        clearTimeout(timer);
        resolve(false);
      };
      socket.listener = (data, isBinary) => {
        if (isBinary) return; // late audio for the cancelled sentence
        try {
          const msg = JSON.parse(data.toString()) as { type?: string };
          if (msg.type === "Cleared" || msg.type === "Flushed") {
            // A Flushed that was already on the wire also means the socket is idle.
            if (msg.type === "Cleared") {
              clearTimeout(timer);
              resolve(true);
            }
          }
        } catch {
          /* ignore */
        }
      };
      try {
        socket.ws.send(JSON.stringify({ type: "Clear" }));
      } catch {
        clearTimeout(timer);
        resolve(false);
      }
    });
    socket.listener = null;
    socket.onDeath = null;
    if (cleared) this.release(socket);
    else this.retire(socket);
  }

  private async acquire(chars: number): Promise<PooledSocket | null> {
    if (this.closed || !this.apiKey) return null;
    for (const socket of this.pool) {
      if (socket.busy || !socket.alive || !this.hasBudget(socket, chars)) continue;
      socket.busy = true;
      const ok = await socket.open;
      if (ok && socket.alive) {
        this.topUp();
        return socket;
      }
      this.retire(socket);
    }
    if (this.pool.size >= this.maxSockets) return null;
    const socket = this.connect();
    socket.busy = true;
    const ok = await socket.open;
    this.topUp();
    if (ok && socket.alive) return socket;
    this.retire(socket);
    return null;
  }

  private release(socket: PooledSocket): void {
    socket.busy = false;
    if (!socket.alive || this.now() - socket.openedAt > MAX_SOCKET_AGE_MS) this.retire(socket);
    this.trimIdle();
    this.topUp();
  }

  private hasBudget(socket: PooledSocket, chars: number): boolean {
    const now = this.now();
    if (now - socket.openedAt > MAX_SOCKET_AGE_MS) return false;
    socket.flushes = socket.flushes.filter((t) => now - t < WINDOW_MS);
    socket.chars = socket.chars.filter((c) => now - c.at < WINDOW_MS);
    const used = socket.chars.reduce((sum, c) => sum + c.n, 0);
    return socket.flushes.length < MAX_FLUSHES_PER_WINDOW && used + chars <= MAX_CHARS_PER_WINDOW;
  }

  /** Keep `spareSockets` idle sockets warm so the next sentence never waits for a handshake. */
  private topUp(): void {
    if (this.closed || !this.apiKey) return;
    const idle = [...this.pool].filter((s) => s.alive && !s.busy && this.hasBudget(s, 1)).length;
    for (let i = idle; i < this.spareSockets && this.pool.size < this.maxSockets; i++) this.connect();
  }

  private trimIdle(): void {
    const idle = [...this.pool].filter((s) => s.alive && !s.busy);
    for (const extra of idle.slice(Math.max(this.spareSockets, 1) + 1)) this.retire(extra);
  }

  private connect(): PooledSocket {
    const url = new URL(`${this.wsBaseUrl}/speak`);
    url.searchParams.set("model", this.model);
    url.searchParams.set("encoding", "linear16");
    url.searchParams.set("sample_rate", String(this.sampleRate));
    const ws = new WebSocket(url.toString(), { headers: { Authorization: `Token ${this.apiKey}` } });
    const socket: PooledSocket = {
      id: this.nextId++,
      ws,
      openedAt: this.now(),
      open: Promise.resolve(false),
      alive: true,
      busy: false,
      flushes: [],
      chars: [],
      listener: null,
      onDeath: null,
    };
    socket.open = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
        this.retire(socket);
      }, this.connectTimeoutMs);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve(true);
      });
      ws.once("close", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    ws.on("message", (data, isBinary) => socket.listener?.(data, isBinary));
    ws.on("unexpected-response", (_req, res) => {
      this.logger?.warn("deepgram tts socket rejected", { status: res.statusCode });
      this.retire(socket);
    });
    ws.on("error", (error) => {
      this.logger?.warn("deepgram tts socket error", { error: error.message });
      this.retire(socket);
    });
    ws.on("close", () => this.retire(socket));
    this.pool.add(socket);
    return socket;
  }

  private retire(socket: PooledSocket): void {
    if (!this.pool.has(socket)) return;
    this.pool.delete(socket);
    socket.alive = false;
    const onDeath = socket.onDeath;
    socket.onDeath = null;
    onDeath?.();
    try {
      if (socket.ws.readyState === WebSocket.OPEN) {
        socket.ws.send(JSON.stringify({ type: "Close" }));
        socket.ws.close(1000);
      } else if (socket.ws.readyState === WebSocket.CONNECTING) {
        socket.ws.terminate();
      }
    } catch {
      /* already gone */
    }
  }
}

class SocketLost extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SocketLost";
  }
}

function toBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}
