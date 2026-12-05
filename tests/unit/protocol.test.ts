import { describe, expect, it } from "vitest";
import { decodeClientMessage } from "../../src/shared/protocol";

describe("decodeClientMessage", () => {
  it("accepts the phase 1 client messages", () => {
    expect(decodeClientMessage(JSON.stringify({ type: "call_start" }))).toEqual({
      ok: true,
      message: { type: "call_start", callerNumber: undefined },
    });

    const audio = decodeClientMessage(
      JSON.stringify({ type: "audio_utterance", turnId: "t1", sampleRate: 16000, encoding: "wav" }),
    );
    expect(audio.ok).toBe(true);

    expect(decodeClientMessage(JSON.stringify({ type: "hangup" }))).toEqual({
      ok: true,
      message: { type: "hangup" },
    });
    expect(decodeClientMessage(JSON.stringify({ type: "ping", t: 42 }))).toEqual({
      ok: true,
      message: { type: "ping", t: 42 },
    });
    expect(
      decodeClientMessage(JSON.stringify({ type: "audio_stream_start", sampleRate: 16000, encoding: "s16le" })),
    ).toEqual({
      ok: true,
      message: { type: "audio_stream_start", sampleRate: 16000, encoding: "s16le" },
    });
    expect(decodeClientMessage(JSON.stringify({ type: "simulate_utterance", text: "Hello" }))).toEqual({
      ok: true,
      message: { type: "simulate_utterance", text: "Hello" },
    });
  });

  it("rejects malformed frames with a reason instead of throwing", () => {
    expect(decodeClientMessage("not json")).toEqual({ ok: false, error: "not valid JSON" });
    expect(decodeClientMessage("{}")).toEqual({ ok: false, error: "missing message type" });
    expect(decodeClientMessage(JSON.stringify({ type: "nope" }))).toEqual({
      ok: false,
      error: "unknown message type: nope",
    });
    expect(
      decodeClientMessage(JSON.stringify({ type: "audio_utterance", turnId: "", sampleRate: 16000, encoding: "wav" })),
    ).toEqual({ ok: false, error: "turnId is required" });
    expect(
      decodeClientMessage(JSON.stringify({ type: "audio_utterance", turnId: "t", sampleRate: 16000, encoding: "mp3" })),
    ).toEqual({ ok: false, error: "encoding must be wav" });
    expect(decodeClientMessage(JSON.stringify({ type: "ping", t: "1" }))).toEqual({
      ok: false,
      error: "ping.t must be a number",
    });
  });
});
