import { describe, expect, it } from "vitest";
import { SentenceChunker, speechSegments, splitClauses } from "../../src/server/agent/sentences";

function collect(chunks: string[], final = true): string[] {
  const chunker = new SentenceChunker();
  const out: string[] = [];
  for (const chunk of chunks) out.push(...chunker.push(chunk));
  if (final) out.push(...chunker.flush());
  return out;
}

describe("SentenceChunker", () => {
  it("emits at sentence boundaries and holds the tail until flush", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("Hello there. How are you?")).toEqual(["Hello there."]);
    expect(chunker.flush()).toEqual(["How are you?"]);
  });

  it("produces the same sentences from one-character deltas", () => {
    const text = "Sure, I can help. Would Thursday at 3:15 p.m. work? Great.";
    const oneShot = collect([text]);
    const streamed = collect([...text]);
    expect(streamed).toEqual(oneShot);
    expect(streamed).toEqual([
      "Sure, I can help.",
      "Would Thursday at 3:15 p.m. work?",
      "Great.",
    ]);
  });

  it("does not split common abbreviations or initials", () => {
    expect(collect(["Dr. Smith is here. Thanks."])).toEqual(["Dr. Smith is here.", "Thanks."]);
    expect(collect(["Ask J. Lee about it. Then call me."])).toEqual([
      "Ask J. Lee about it.",
      "Then call me.",
    ]);
  });

  it("does not split decimals or version-like numbers", () => {
    expect(collect(["It costs 3.50 dollars. Okay."])).toEqual([
      "It costs 3.50 dollars.",
      "Okay.",
    ]);
  });

  it("handles ellipses and closing quotes", () => {
    expect(collect(['Wait... what? He said "hello." Then left.'])).toEqual([
      "Wait... what?",
      'He said "hello."',
      "Then left.",
    ]);
  });

  it("treats newlines as boundaries", () => {
    expect(collect(["First line\nSecond line\n"])).toEqual(["First line", "Second line"]);
  });

  it("splits an unpunctuated run before it gets too long", () => {
    const long = "word ".repeat(80).trim();
    const sentences = collect([long]);
    expect(sentences.length).toBeGreaterThan(1);
    for (const sentence of sentences) expect(sentence.length).toBeLessThanOrEqual(175);
  });

  it("emits nothing for whitespace-only input", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("   \n  ")).toEqual([]);
    expect(chunker.flush()).toEqual([]);
  });

  it("waits when a period is the last character of a delta", () => {
    const chunker = new SentenceChunker();
    expect(chunker.push("Okay.")).toEqual([]);
    expect(chunker.push(" Next sentence.")).toEqual(["Okay."]);
    expect(chunker.flush()).toEqual(["Next sentence."]);
  });
});

describe("splitClauses", () => {
  it("splits a long sentence at a semicolon so TTS can start on the first clause", () => {
    expect(splitClauses("We have openings at 12:00 PM, 12:30 PM, or 1:00 PM on Friday; which time works for you?")).toEqual([
      "We have openings at 12:00 PM, 12:30 PM, or 1:00 PM on Friday;",
      "which time works for you?",
    ]);
  });

  it("splits at an em dash the model wrote without spaces", () => {
    expect(splitClauses("We open at 8:00 AM tomorrow and have 9:00 AM or 9:30 AM free—would either work for you?")).toEqual([
      "We open at 8:00 AM tomorrow and have 9:00 AM or 9:30 AM free—",
      "would either work for you?",
    ]);
  });

  it("leaves short sentences and time colons alone", () => {
    expect(splitClauses("Does 3:15 work?")).toEqual(["Does 3:15 work?"]);
    expect(splitClauses("We open at 8:00 a.m. on weekdays and close at 5:00 p.m. on most days.")).toHaveLength(1);
  });

  it("never leaves a tiny fragment", () => {
    expect(splitClauses("Our office is open Monday through Friday every week; yes.")).toEqual([
      "Our office is open Monday through Friday every week; yes.",
    ]);
  });

  it("segments complete canned text into sentences", () => {
    expect(speechSegments("Hi there. How can I help?")).toEqual(["Hi there.", "How can I help?"]);
  });
});
