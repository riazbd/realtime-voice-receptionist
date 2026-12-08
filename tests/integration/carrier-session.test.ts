import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startServer, type RunningServer } from "../../src/server/app";
import { loadConfig } from "../../src/server/config";
import { ScriptedLlm } from "../../src/server/providers/llm/scripted";
import { SilentTts } from "../../src/server/providers/tts/silent";
import { unavailableTools } from "../../src/server/tools/executor";
import type { CarrierTiming } from "../../src/server/providers/telephony/media-session";
import type {
  StreamingSttCallbacks,
  StreamingSttOptions,
  StreamingSttSession,
  SttProvider,
  SttResult,
} from "../../src/server/providers/stt/types";

/** Streaming STT stand-in: the test decides when the caller "speaks". */
class FakeStreamingStt implements SttProvider {
  readonly name = "fake-stream";
  readonly model = "fake";
  readonly supportsStreaming = true;
  callbacks: StreamingSttCallbacks | null = null;
  options: StreamingSttOptions | null = null;
  bytes = 0;

  async transcribe(): Promise<SttResult> {
    throw new Error("not used");
  }

  openStream(options: StreamingSttOptions): StreamingSttSession {
    this.options = options;
    this.callbacks = options.callbacks;
    return {
      sendAudio: (audio) => {
        this.bytes += audio.length;
      },
      finalize: () => {},
      close: () => {},
    };
  }

  say(text: string): void {
    this.callbacks?.onSpeechStarted?.();
    this.callbacks?.onFinal?.({ text, sttMs: 150, audioMs: 900 });
  }
}

/** Plays the carrier's side of a media stream WebSocket. */
class FakeCarrier {
  readonly frames: Array<Record<string, any>> = [];
  readonly closed: Promise<void>;
  /** Echo marks back as if playback finished (Twilio and Telnyx both do this). */
  echoMarks = true;

  constructor(
    readonly socket: WebSocket,
    readonly kind: "twilio" | "telnyx",
  ) {
    this.closed = new Promise((resolve) => socket.once("close", () => resolve()));
    socket.on("message", (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, any>;
      this.frames.push(frame);
      if (frame.event === "mark" && this.echoMarks) {
        setTimeout(() => this.send(kind === "twilio" ? { event: "mark", streamSid: frame.streamSid, mark: frame.mark } : { event: "mark", mark: frame.mark }), 5);
      }
    });
  }

  send(value: unknown): void {
    if (this.socket.readyState === 1) this.socket.send(JSON.stringify(value));
  }

  count(predicate: (f: Record<string, any>) => boolean): number {
    return this.frames.filter(predicate).length;
  }

  endMarks(): number {
    return this.count((f) => f.event === "mark" && String(f.mark?.name).startsWith("end:"));
  }

  waitFor(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
    return until(predicate, timeoutMs, label);
  }
}

async function until(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

let app: RunningServer | null = null;

afterEach(async () => {
  await app?.close();
  app = null;
});

async function boot(timing?: CarrierTiming, replies = ["Sure. What day works best for you?"]) {
  const config = loadConfig({
    ...process.env,
    STT_PROVIDER: "mock",
    LOG_LEVEL: "error",
    GROQ_API_KEY: "",
    TWILIO_ACCOUNT_SID: "",
    TWILIO_AUTH_TOKEN: "",
    TELNYX_API_KEY: "",
    PUBLIC_BASE_URL: "",
    CARRIER_STREAMS: "true",
  });
  const stt = new FakeStreamingStt();
  const llm = new ScriptedLlm(replies, 0);
  app = await startServer(config, {
    port: 0,
    tools: unavailableTools,
    stt,
    llm,
    tts: new SilentTts({ msPerSentence: 120, chunksPerSentence: 2 }),
    carrierTiming: { outboundGreetingTimeoutMs: 10_000, ...timing },
  });
  return { stt, llm, port: app.port };
}

async function dial(port: number, kind: "twilio" | "telnyx"): Promise<FakeCarrier> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/${kind}`);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return new FakeCarrier(socket, kind);
}

function twilioStart(carrier: FakeCarrier, params: Record<string, string>, callSid = "CA_test") {
  carrier.send({ event: "connected" });
  carrier.send({ event: "start", streamSid: "MZ_test", start: { streamSid: "MZ_test", callSid, customParameters: params } });
}

describe("carrier media session (Twilio wire)", () => {
  it("greets, answers a turn, and streams 20 ms μ-law frames tagged with the streamSid", async () => {
    const { stt, llm, port } = await boot();
    const carrier = await dial(port, "twilio");
    twilioStart(carrier, { callerNumber: "+15550100100" });

    await carrier.waitFor(() => carrier.endMarks() >= 1, 4000, "greeting");
    const media = carrier.frames.filter((f) => f.event === "media");
    expect(media.length).toBeGreaterThan(0);
    for (const f of media) {
      expect(f.streamSid).toBe("MZ_test");
      expect(Buffer.from(f.media.payload, "base64").length).toBeLessThanOrEqual(160);
    }
    expect(stt.options).toMatchObject({ encoding: "mulaw", sampleRate: 8000 });

    // Caller audio reaches STT untouched.
    carrier.send({ event: "media", streamSid: "MZ_test", media: { payload: Buffer.alloc(160, 0xff).toString("base64") } });
    await carrier.waitFor(() => stt.bytes === 160, 1000, "audio to stt");

    stt.say("I'd like to book a cleaning");
    await carrier.waitFor(() => carrier.endMarks() >= 2, 4000, "reply");
    expect(llm.callCount).toBe(1);
  });

  it("clears queued audio when the caller barges in", async () => {
    const { stt, port } = await boot(undefined, ["Okay. Let me read you every single option we have this week. First one."]);
    const carrier = await dial(port, "twilio");
    twilioStart(carrier, { callerNumber: "+15550100100" });
    await carrier.waitFor(() => carrier.endMarks() >= 1, 4000, "greeting");

    carrier.echoMarks = false; // reply is still "playing"
    const before = carrier.count((f) => f.event === "media");
    stt.say("Can I book Friday?");
    await carrier.waitFor(() => carrier.count((f) => f.event === "media") > before, 4000, "reply audio");

    stt.callbacks?.onSpeechStarted?.();
    await carrier.waitFor(() => carrier.count((f) => f.event === "clear") >= 1, 2000, "clear");
    expect(carrier.frames.find((f) => f.event === "clear")?.streamSid).toBe("MZ_test");
  });

  it("re-prompts a silent caller, then says goodbye and ends the call", async () => {
    const { port } = await boot({
      silenceSteps: [
        { afterMs: 60, say: "Are you still there?" },
        { afterMs: 60, say: "Goodbye!", hangup: true },
      ],
    });
    const carrier = await dial(port, "twilio");
    twilioStart(carrier, { callerNumber: "+15550100100" });
    await carrier.closed; // greeting, one re-prompt, goodbye, hang up
    expect(carrier.endMarks()).toBe(3);
  });
});

describe("outbound answering machine detection", () => {
  it("waits for the verdict, then leaves a voicemail and hangs up", async () => {
    const { llm, port } = await boot();
    const carrier = await dial(port, "twilio");
    twilioStart(carrier, { callerNumber: "+15550100100", direction: "outbound", amd: "1", patientName: "Sam" }, "CA_out");

    await new Promise((r) => setTimeout(r, 200));
    expect(carrier.count((f) => f.event === "media")).toBe(0); // silent while AMD decides

    const res = await fetch(`http://127.0.0.1:${port}/twilio/amd`, {
      method: "POST",
      body: new URLSearchParams({ CallSid: "CA_out", AnsweredBy: "machine_end_beep", MachineDetectionDuration: "4200" }),
    });
    expect(res.status).toBe(204);

    await carrier.closed;
    expect(carrier.count((f) => f.event === "media")).toBeGreaterThan(0);
    expect(llm.callCount).toBe(0); // the voicemail never touches the LLM
  });

  it("greets a person who says hello before the verdict, without an LLM call", async () => {
    const { stt, llm, port } = await boot();
    const carrier = await dial(port, "twilio");
    twilioStart(carrier, { callerNumber: "+15550100100", direction: "outbound", amd: "1" }, "CA_out2");
    await until(() => stt.callbacks !== null, 2000, "stream start");

    stt.say("Hello?");
    await carrier.waitFor(() => carrier.endMarks() >= 1, 4000, "greeting");
    expect(llm.callCount).toBe(0);

    stt.say("Yes, I can talk");
    await carrier.waitFor(() => carrier.endMarks() >= 2, 4000, "reply");
    expect(llm.callCount).toBe(1);
  });
});

describe("carrier media session (Telnyx wire)", () => {
  it("runs the same call over Telnyx framing", async () => {
    const { stt, llm, port } = await boot();
    const carrier = await dial(port, "telnyx");
    carrier.send({ event: "connected", version: "1.0.0" });
    carrier.send({
      event: "start",
      stream_id: "st_1",
      start: {
        call_control_id: "v3:abc",
        from: "+15550100100",
        media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 },
      },
    });

    await carrier.waitFor(() => carrier.endMarks() >= 1, 4000, "greeting");
    const media = carrier.frames.filter((f) => f.event === "media");
    expect(media.length).toBeGreaterThan(0);
    expect(media[0]).not.toHaveProperty("streamSid");

    carrier.send({ event: "media", stream_id: "st_1", media: { track: "inbound", payload: Buffer.alloc(160, 0xff).toString("base64") } });
    await carrier.waitFor(() => stt.bytes === 160, 1000, "audio to stt");

    stt.say("What are your hours?");
    await carrier.waitFor(() => carrier.endMarks() >= 2, 4000, "reply");
    expect(llm.callCount).toBe(1);
  });
});
