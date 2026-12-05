import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startServer, type RunningServer } from "../../src/server/app";
import { loadConfig } from "../../src/server/config";
import { MockStt } from "../../src/server/providers/stt/mock";
import { ScriptedLlm } from "../../src/server/providers/llm/scripted";
import { SilentTts } from "../../src/server/providers/tts/silent";
import { unavailableTools } from "../../src/server/tools/executor";
import { encodeWav, TARGET_SAMPLE_RATE } from "../../src/shared/wav";
import type { ServerMessage } from "../../src/shared/protocol";

class TestClient {
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: Array<{
    type: ServerMessage["type"];
    resolve: (message: ServerMessage) => void;
    reject: (error: Error) => void;
  }> = [];
  readonly closed: Promise<void>;
  readonly received: ServerMessage[] = [];
  audioBytes = 0;
  audioFrames = 0;

  constructor(readonly socket: WebSocket) {
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        const buffer = Buffer.from(data as Buffer);
        this.audioBytes += buffer.length;
        this.audioFrames += 1;
        return;
      }
      const message = JSON.parse(data.toString()) as ServerMessage;
      this.received.push(message);
      const index = this.waiters.findIndex((waiter) => waiter.type === message.type);
      if (index >= 0) {
        const waiter = this.waiters.splice(index, 1)[0];
        waiter?.resolve(message);
      } else {
        this.queue.push(message);
      }
    });
  }

  next<T extends ServerMessage["type"]>(type: T, timeoutMs = 5000): Promise<Extract<ServerMessage, { type: T }>> {
    const existing = this.queue.findIndex((message) => message.type === type);
    if (existing >= 0) {
      return Promise.resolve(this.queue.splice(existing, 1)[0] as Extract<ServerMessage, { type: T }>);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        type,
        resolve: (message: ServerMessage) => {
          clearTimeout(timer);
          resolve(message as Extract<ServerMessage, { type: T }>);
        },
        reject,
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`timed out waiting for ${type}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  sendJson(value: unknown): void {
    this.socket.send(JSON.stringify(value));
  }
}

async function connect(port: number): Promise<TestClient> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/phone`);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return new TestClient(socket);
}

function utterance(seconds = 0.5): { turnId: string; metadata: object; audio: Uint8Array } {
  const turnId = crypto.randomUUID();
  return {
    turnId,
    metadata: {
      type: "audio_utterance",
      turnId,
      sampleRate: TARGET_SAMPLE_RATE,
      encoding: "wav",
    },
    audio: encodeWav(new Float32Array(Math.round(TARGET_SAMPLE_RATE * seconds))),
  };
}

describe("phone websocket (phase 1)", () => {
  let app: RunningServer | undefined;

  afterAll(async () => {
    await app?.close();
  });

  it("runs a call: greeting, transcript, ping, hangup", async () => {
    const config = loadConfig({
      ...process.env,
      STT_PROVIDER: "mock",
      LOG_LEVEL: "error",
      GROQ_API_KEY: "",
    });
    app = await startServer(config, {
      port: 0,
      tools: unavailableTools,
      stt: new MockStt({ text: "I'd like to book a cleaning", delayMs: 0 }),
      llm: new ScriptedLlm(["Of course. What day works best?"], 0),
      tts: new SilentTts({ msPerSentence: 80, chunksPerSentence: 2 }),
    });

    const client = await connect(app.port);
    client.sendJson({ type: "call_start", callerNumber: "+1 555 010 0100" });

    const started = await client.next("call_started");
    expect(started.callId).toMatch(/^[0-9a-f-]{36}$/);
    expect(started.greeting).toContain("Riverside Dental");
    expect(started.providers.stt).toContain("mock-stt");

    const greetingStart = await client.next("assistant_start");
    expect(greetingStart.turnId).toBeUndefined();
    const greetingDelta = await client.next("assistant_delta");
    expect(greetingDelta.text).toContain("Riverside Dental");
    const ttsStart = await client.next("tts_start");
    expect(ttsStart.sampleRate).toBe(16_000);
    const greetingEnd = await client.next("assistant_end");
    expect(greetingEnd.text).toContain("virtual receptionist");
    expect(greetingEnd.timings.ttsFirstAudioMs).not.toBeNull();
    expect(client.audioFrames).toBeGreaterThan(0);
    expect(client.received.some((message) => message.type === "agent_text")).toBe(false);

    const { turnId, metadata, audio } = utterance(0.5);
    client.sendJson(metadata);
    client.socket.send(audio);

    const result = await client.next("stt_result");
    expect(result.text).toBe("I'd like to book a cleaning");
    expect(result.audioMs).toBeGreaterThanOrEqual(480);
    expect(result.audioMs).toBeLessThanOrEqual(520);
    expect(result.sttMs).toBeGreaterThanOrEqual(0);

    const replyStart = await client.next("assistant_start");
    expect(replyStart.turnId).toBe(turnId);
    const replyEnd = await client.next("assistant_end");
    expect(replyEnd.text).toBe("Of course. What day works best?");
    expect(replyEnd.timings.llmFirstTokenMs).not.toBeNull();
    expect(replyEnd.timings.sttMs).toBe(result.sttMs);

    client.sendJson({ type: "ping", t: 1234 });
    const pong = await client.next("pong");
    expect(pong.t).toBe(1234);

    client.sendJson({ type: "hangup" });
    const ended = await client.next("call_ended");
    expect(ended.reason).toBe("hangup");
    await client.closed;
  });

  it("rejects audio before call_start and malformed WAV", async () => {
    const config = loadConfig({
      ...process.env,
      STT_PROVIDER: "mock",
      LOG_LEVEL: "error",
      GROQ_API_KEY: "",
    });
    const local = await startServer(config, {
      port: 0,
      tools: unavailableTools,
      stt: new MockStt({ text: "unused", delayMs: 0 }),
      llm: new ScriptedLlm(["Okay."], 0),
      tts: new SilentTts({ msPerSentence: 20, chunksPerSentence: 1 }),
    });
    try {
      const client = await connect(local.port);
      const early = utterance();
      client.sendJson(early.metadata);
      client.socket.send(early.audio);
      const notInCall = await client.next("error");
      expect(notInCall.code).toBe("not_in_call");
      // metadata and binary each get their own rejection
      const notInCallBinary = await client.next("error");
      expect(notInCallBinary.code).toBe("not_in_call");

      client.sendJson({ type: "call_start" });
      await client.next("call_started");
      await client.next("assistant_end");

      const bad = utterance();
      client.sendJson(bad.metadata);
      client.socket.send(new Uint8Array(64));
      const badAudio = await client.next("error");
      expect(badAudio.code).toBe("bad_audio");

      client.sendJson({ type: "hangup" });
      await client.next("call_ended");
      client.socket.terminate();
    } finally {
      await local.close();
    }
  });
});
