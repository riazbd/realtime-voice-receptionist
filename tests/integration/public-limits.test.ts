import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startServer, type RunningServer } from "../../src/server/app";
import { loadConfig } from "../../src/server/config";
import { MockStt } from "../../src/server/providers/stt/mock";
import { ScriptedLlm } from "../../src/server/providers/llm/scripted";
import { SilentTts } from "../../src/server/providers/tts/silent";
import { unavailableTools } from "../../src/server/tools/executor";
import { SILENCE_PROMPTS } from "../../src/server/agent/phrases";
import type { BrowserCallTiming } from "../../src/server/ws/phone";
import type { ServerMessage } from "../../src/shared/protocol";

/** Guards that matter once the demo is on the public internet: cost is bounded per call and in total. */

let app: RunningServer | null = null;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await app?.close();
  app = null;
});

async function boot(env: Record<string, string> = {}, browserTiming?: BrowserCallTiming) {
  const config = loadConfig({
    ...process.env,
    STT_PROVIDER: "mock",
    LOG_LEVEL: "error",
    GROQ_API_KEY: "",
    TWILIO_ACCOUNT_SID: "",
    TWILIO_AUTH_TOKEN: "",
    TELNYX_API_KEY: "",
    CARRIER_STREAMS: "",
    ...env,
  });
  app = await startServer(config, {
    port: 0,
    tools: unavailableTools,
    stt: new MockStt({ text: "hello", delayMs: 0 }),
    llm: new ScriptedLlm(["Sure."], 0),
    tts: new SilentTts({ msPerSentence: 20, chunksPerSentence: 1 }),
    browserTiming,
  });
  return app.port;
}

/** Opens a socket and records every JSON message; resolves once the socket is open (or refused). */
function open(port: number, path = "/ws/phone") {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  sockets.push(socket);
  const messages: ServerMessage[] = [];
  socket.on("message", (data, isBinary) => {
    if (!isBinary) messages.push(JSON.parse(data.toString()) as ServerMessage);
  });
  const opened = new Promise<boolean>((resolve) => {
    socket.once("open", () => resolve(true));
    socket.once("error", () => resolve(false));
  });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  return { socket, messages, opened, closed };
}

async function waitFor(check: () => boolean, ms = 4_000) {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const ended = (messages: ServerMessage[]) =>
  messages.find((m): m is Extract<ServerMessage, { type: "call_ended" }> => m.type === "call_ended");

describe("public demo limits", () => {
  it("tells the caller the line is busy past MAX_WEB_CALLS, and admits them once a call ends", async () => {
    const port = await boot({ MAX_WEB_CALLS: "1" });
    const first = open(port);
    expect(await first.opened).toBe(true);

    const second = open(port);
    expect(await second.opened).toBe(true);
    await second.closed;
    expect(ended(second.messages)?.reason).toBe("busy");

    first.socket.close();
    await first.closed;
    await new Promise((r) => setTimeout(r, 50));

    const third = open(port);
    expect(await third.opened).toBe(true);
    third.socket.send(JSON.stringify({ type: "call_start" }));
    await waitFor(() => third.messages.some((m) => m.type === "call_started"));
    expect(ended(third.messages)).toBeUndefined();
  });

  it("refuses carrier media streams when no carrier is configured", async () => {
    const port = await boot();
    for (const path of ["/ws/twilio", "/ws/telnyx"]) {
      const conn = open(port, path);
      expect(await conn.opened).toBe(false);
    }
  });

  it("re-prompts a silent caller, then says goodbye and ends the call", async () => {
    const port = await boot({}, { silenceWaitsMs: [80, 80, 80] });
    const call = open(port);
    await call.opened;
    call.socket.send(JSON.stringify({ type: "call_start" }));
    await call.closed;

    const spoken = call.messages
      .filter((m): m is Extract<ServerMessage, { type: "tts_start" }> => m.type === "tts_start")
      .map((m) => m.text);
    for (const prompt of SILENCE_PROMPTS) expect(spoken.join(" ")).toContain(prompt);
    expect(ended(call.messages)?.reason).toBe("silence_timeout");
  });

  it("wraps up a call that runs past the time limit", async () => {
    const port = await boot({}, { callLimitMs: 150, silenceWaitsMs: [60_000] });
    const call = open(port);
    await call.opened;
    call.socket.send(JSON.stringify({ type: "call_start" }));
    await call.closed;

    expect(ended(call.messages)?.reason).toBe("time_limit");
  });
});

describe("ending a finished call", () => {
  it("hangs up after Riley's goodbye when the model calls end_call", async () => {
    const config = loadConfig({ ...process.env, STT_PROVIDER: "mock", LOG_LEVEL: "error", GROQ_API_KEY: "", CARRIER_STREAMS: "" });
    let round = 0;
    app = await startServer(config, {
      port: 0,
      stt: new MockStt({ text: "bye", delayMs: 0 }),
      llm: {
        name: "fake",
        async *stream() {
          round += 1;
          if (round === 1) {
            yield { type: "text" as const, text: "Thanks for calling, take care!" };
            yield { type: "tool_call" as const, id: "c1", name: "end_call", args: {}, rawArguments: "{}" };
          }
          yield { type: "done" as const, finishReason: "stop" };
        },
      },
      tts: new SilentTts({ msPerSentence: 20, chunksPerSentence: 1 }),
      tools: {
        execute: async (call, ctx) => {
          if (call.name === "end_call") ctx.guardrails.ending = true;
          return { ok: true, data: {} };
        },
      },
      browserTiming: { silenceWaitsMs: [60_000] },
    });

    const call = open(app.port);
    await call.opened;
    call.socket.send(JSON.stringify({ type: "call_start" }));
    await waitFor(() => call.messages.some((m) => m.type === "assistant_end"));
    call.socket.send(JSON.stringify({ type: "simulate_utterance", text: "No, that's all. Bye!" }));
    await call.closed;

    const spoken = call.messages.filter((m) => m.type === "tts_start").map((m) => (m as { text: string }).text);
    expect(spoken.join(" ")).toContain("Thanks for calling, take care!");
    expect(ended(call.messages)?.reason).toBe("completed");
  });
});
