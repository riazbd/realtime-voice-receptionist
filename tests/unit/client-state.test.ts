import { describe, expect, it } from "vitest";
import { callReducer, initialCallState, joinSpoken, percentiles, phaseOf, rileyLine, type CallState } from "../../src/client/call/state";
import type { EngineEvent } from "../../src/client/call/engine";

const run = (events: EngineEvent[], from: CallState = callReducer(initialCallState, { type: "begin", at: 0 })) =>
  events.reduce((s, event) => callReducer(s, { type: "engine", event }), from);

const timings = { sttMs: 20, llmFirstTokenMs: 500, ttsFirstAudioMs: 350, totalMs: 900, answerMs: 900 };

describe("call state", () => {
  it("walks through listening, you, thinking and speaking", () => {
    let s = run([{ type: "status", status: "live" }]);
    expect(phaseOf(s)).toBe("listening");
    s = run([{ type: "you-speaking", speaking: true }], s);
    expect(phaseOf(s)).toBe("you");
    s = run([{ type: "caller", turnId: "t1", text: "Anything Friday?", typed: false }], s);
    expect(phaseOf(s)).toBe("thinking");
    s = run([{ type: "reply-start", utteranceId: "u1" }, { type: "playing", playing: true }], s);
    expect(phaseOf(s)).toBe("speaking");
    s = run([{ type: "status", status: "ended", reason: "Call ended." }], s);
    expect(phaseOf(s)).toBe("ended");
    expect(s.endReason).toBe("Call ended.");
  });

  it("captions only what has become audible, in order", () => {
    const s = run([
      { type: "status", status: "live" },
      { type: "reply-start", utteranceId: "u1" },
      { type: "reply-text", utteranceId: "u1", delta: "We have 1 PM. Or 2:30 PM." },
      { type: "sentence", utteranceId: "u1", sentenceId: 0, text: "We have 1 PM.", at: 100 },
    ]);
    const riley = s.entries[0]!;
    expect(riley.kind === "riley" && rileyLine(riley)).toBe("We have 1 PM.");
    const later = run([{ type: "sentence", utteranceId: "u1", sentenceId: 1, text: "Or 2:30 PM.", at: 900 }], s);
    const r2 = later.entries[0]!;
    expect(r2.kind === "riley" && rileyLine(r2)).toBe("We have 1 PM. Or 2:30 PM.");
  });

  it("marks a reply the caller cut off and ignores its late audio", () => {
    const s = run([
      { type: "reply-start", utteranceId: "u1" },
      { type: "reply-text", utteranceId: "u1", delta: "We have 1 PM, 2 PM and 3 PM." },
      { type: "sentence", utteranceId: "u1", sentenceId: 0, text: "We have 1 PM, 2 PM and 3 PM.", at: 1 },
      { type: "interrupted", utteranceId: "u1", heard: "We have 1 PM", generated: "We have 1 PM, 2 PM and 3 PM." },
      { type: "sentence", utteranceId: "u1", sentenceId: 1, text: "late", at: 2 },
    ]);
    const r = s.entries[0]!;
    expect(r.kind === "riley" && r.cut).toEqual({ heard: "We have 1 PM" });
    expect(r.kind === "riley" && r.sentences.length).toBe(1);
  });

  it("records reply speed from the browser and the server, keeping it across calls", () => {
    let s = run([
      { type: "reply-start", utteranceId: "u1" },
      { type: "heard-in", utteranceId: "u1", ms: 1200 },
      { type: "reply-end", utteranceId: "u1", text: "Sure.", timings, answer: true },
    ]);
    expect(s.speeds).toEqual([{ id: "u1", heardInMs: 1200, timings }]);
    // The greeting is timed by the server but answers nobody, so it is left out.
    s = run([{ type: "reply-end", utteranceId: "g", text: "Hi", timings: { ...timings, llmFirstTokenMs: null }, answer: false }], s);
    expect(s.speeds).toHaveLength(1);
    s = callReducer(s, { type: "begin", at: 5 });
    expect(s.speeds).toHaveLength(1);
    expect(s.entries).toEqual([]);
  });

  it("files what Riley did under the answer she was giving", () => {
    const s = run([
      { type: "reply-start", utteranceId: "u1" },
      { type: "activity", id: "a1", tool: "check_availability", label: "Found 3 openings Friday", ok: true },
      { type: "reply-end", utteranceId: "u1", text: "We have 1 PM.", timings, answer: true },
      { type: "activity", id: "a2", tool: "send_sms", label: "Sent a text message", ok: true },
    ]);
    expect(s.entries).toHaveLength(2);
    const r = s.entries[0]!;
    expect(r.kind === "riley" && r.actions.map((a) => a.id)).toEqual(["a1"]);
    expect(s.entries[1]).toMatchObject({ kind: "activity", id: "a2" });
  });

  it("keeps at most three notices", () => {
    const s = run(
      [1, 2, 3, 4].map((n) => ({ type: "notice", tone: "warn", message: `n${n}` }) as EngineEvent),
    );
    expect(s.notices.map((n) => n.message)).toEqual(["n2", "n3", "n4"]);
  });

  it("rejoins a clause split after a dash without a space", () => {
    expect(joinSpoken(["With Dr. Patel—", "does that work?"])).toBe("With Dr. Patel—does that work?");
    expect(joinSpoken(["We have 1 PM.", "Or 2 PM."])).toBe("We have 1 PM. Or 2 PM.");
  });

  it("computes nearest-rank percentiles", () => {
    expect(percentiles([5, 1, 3, 2, 4])).toEqual({ p50: 3, p95: 5 });
    expect(percentiles([])).toBeNull();
  });
});
