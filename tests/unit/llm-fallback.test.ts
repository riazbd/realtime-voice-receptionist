import { describe, expect, it } from "vitest";
import { FallbackLlm } from "../../src/server/providers/llm/fallback";
import { LlmError, type LlmEvent, type LlmProvider, type LlmStreamRequest } from "../../src/server/providers/llm/types";

class FakeLlm implements LlmProvider {
  calls = 0;
  constructor(
    readonly name: string,
    private readonly behaviour: (call: number) => LlmEvent[] | Error | { partial: LlmEvent[]; error: Error },
  ) {}
  async *stream(): AsyncIterable<LlmEvent> {
    const result = this.behaviour(++this.calls);
    if (result instanceof Error) throw result;
    if ("partial" in result) {
      yield* result.partial;
      throw result.error;
    }
    yield* result;
  }
}

const reply = (text: string): LlmEvent[] => [{ type: "text", text }, { type: "done", finishReason: "stop" }];
const req = (signal = new AbortController().signal): LlmStreamRequest => ({ messages: [], tools: [], signal });
async function collect(it: AsyncIterable<LlmEvent>) {
  const out: LlmEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("FallbackLlm", () => {
  it("uses the primary when it works", async () => {
    const primary = new FakeLlm("groq", () => reply("from groq"));
    const backup = new FakeLlm("gemini", () => reply("from gemini"));
    const llm = new FallbackLlm(primary, backup);
    expect(await collect(llm.stream(req()))).toEqual(reply("from groq"));
    expect(backup.calls).toBe(0);
    expect(llm.name).toBe("groq+gemini");
  });

  it("answers from the fallback when the primary is rate limited, then skips the primary for the cooldown", async () => {
    let now = 0;
    const primary = new FakeLlm("groq", (n) => (n === 1 ? new LlmError("429", "rate_limited", 429, true) : reply("groq again")));
    const backup = new FakeLlm("gemini", () => reply("from gemini"));
    const llm = new FallbackLlm(primary, backup, { rateLimitCooldownMs: 60_000, now: () => now });

    expect(await collect(llm.stream(req()))).toEqual(reply("from gemini"));
    now = 30_000;
    expect(await collect(llm.stream(req()))).toEqual(reply("from gemini"));
    expect(primary.calls).toBe(1); // still cooling down: not asked again

    now = 61_000;
    expect(await collect(llm.stream(req()))).toEqual(reply("groq again"));
  });

  it("does not switch after the primary has started answering", async () => {
    const primary = new FakeLlm("groq", () => ({ partial: [{ type: "text", text: "We have" }], error: new LlmError("cut", "upstream") }));
    const backup = new FakeLlm("gemini", () => reply("x"));
    const llm = new FallbackLlm(primary, backup);
    const seen: LlmEvent[] = [];
    await expect(
      (async () => {
        for await (const e of llm.stream(req())) seen.push(e);
      })(),
    ).rejects.toThrow("cut");
    expect(seen).toEqual([{ type: "text", text: "We have" }]);
    expect(backup.calls).toBe(0);
  });

  it("does not switch when the turn was aborted (barge-in)", async () => {
    const controller = new AbortController();
    controller.abort();
    const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
    const primary = new FakeLlm("groq", () => abort);
    const backup = new FakeLlm("gemini", () => reply("x"));
    await expect(collect(new FallbackLlm(primary, backup).stream(req(controller.signal)))).rejects.toThrow("aborted");
    expect(backup.calls).toBe(0);
  });
});
