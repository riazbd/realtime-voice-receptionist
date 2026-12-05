import { afterAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startServer, type RunningServer } from "../../src/server/app";
import { loadConfig } from "../../src/server/config";
import { SttError, type SttProvider } from "../../src/server/providers/stt/types";
import { ScriptedLlm } from "../../src/server/providers/llm/scripted";
import { SilentTts } from "../../src/server/providers/tts/silent";
import { unavailableTools } from "../../src/server/tools/executor";
import { encodeWav } from "../../src/shared/wav";
import type { ServerMessage } from "../../src/shared/protocol";

class FailingStt implements SttProvider {
  readonly name = "failing-stt";
  readonly model = "test";
  constructor(private readonly error: SttError) {}
  async transcribe(): Promise<never> {
    throw this.error;
  }
}

async function oneUtterance(app: RunningServer): Promise<Extract<ServerMessage, { type: "error" }>> {
  const socket = new WebSocket(`ws://127.0.0.1:${app.port}/ws/phone`);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), 5000);
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(data.toString()) as ServerMessage;
      if (message.type === "error") {
        clearTimeout(timer);
        socket.close();
        resolve(message);
      }
    });
    socket.send(JSON.stringify({ type: "call_start" }));
    socket.send(
      JSON.stringify({
        type: "audio_utterance",
        turnId: "turn-1",
        sampleRate: 16000,
        encoding: "wav",
      }),
    );
    socket.send(encodeWav(new Float32Array(8000)));
  });
}

describe("STT failure handling", () => {
  let app: RunningServer | undefined;

  afterAll(async () => {
    await app?.close();
  });

  it("maps a 429 to a recoverable rate-limit message", async () => {
    const config = loadConfig({ ...process.env, STT_PROVIDER: "mock", LOG_LEVEL: "error", GROQ_API_KEY: "" });
    app = await startServer(config, {
      port: 0,
      tools: unavailableTools,
      stt: new FailingStt(new SttError("limited", "rate_limited", 429, true)),
      llm: new ScriptedLlm(["Okay."], 0),
      tts: new SilentTts({ msPerSentence: 10, chunksPerSentence: 1 }),
    });
    const error = await oneUtterance(app);
    expect(error.code).toBe("stt_rate_limited");
    expect(error.recoverable).toBe(true);
    expect(error.message).toMatch(/rate limited/i);
  });

  it("tells the operator when the API key is rejected", async () => {
    const config = loadConfig({ ...process.env, STT_PROVIDER: "mock", LOG_LEVEL: "error", GROQ_API_KEY: "" });
    const local = await startServer(config, {
      port: 0,
      tools: unavailableTools,
      stt: new FailingStt(new SttError("bad key", "auth", 401)),
      llm: new ScriptedLlm(["Okay."], 0),
      tts: new SilentTts({ msPerSentence: 10, chunksPerSentence: 1 }),
    });
    try {
      const error = await oneUtterance(local);
      expect(error.code).toBe("stt_failed");
      expect(error.message).toMatch(/GROQ_API_KEY/);
    } finally {
      await local.close();
    }
  });
});
