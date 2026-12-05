import { describe, expect, it } from "vitest";
import { ConversationAgent } from "../../src/server/agent/conversation-agent";
import { ConversationHistory } from "../../src/server/agent/history";
import { Guardrails } from "../../src/server/domain/guardrails";
import { LOOKUP_FILLERS } from "../../src/server/agent/phrases";

class FakeChannel {
  messages: any[] = [];
  send(message: any): void {
    this.messages.push(message);
  }
  sendAudio(): void {}
  close(): void {}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Round 1 asks for availability; round 2 streams a two-sentence answer slowly.
 * Records when each TTS request starts relative to the answer's tokens.
 */
function makeAgent(opts: { toolName?: string; toolMs?: number } = {}) {
  const channel = new FakeChannel();
  const history = new ConversationHistory();
  const timeline: string[] = [];
  let round = 0;
  const agent = new ConversationAgent({
    callId: "call-1",
    callerNumber: "+15550100100",
    config: { clinicName: "Test", clinicTz: "America/New_York", llmMaxTokens: 160, llmReasoningEffort: "low" } as any,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    llm: {
      name: "fake",
      stream: async function* () {
        round += 1;
        if (round === 1) {
          yield { type: "tool_call" as const, id: "t1", name: opts.toolName ?? "check_availability", args: { when: "Friday" }, rawArguments: '{"when":"Friday"}' };
        } else {
          for (const part of ["We have 1:00 PM open on Friday. ", "Does ", "that ", "work?"]) {
            timeline.push(`token:${part.trim()}`);
            yield { type: "text" as const, text: part };
            await sleep(40);
          }
        }
        yield { type: "done" as const, finishReason: "stop" };
      },
    },
    tts: {
      name: "fake",
      synthesize: async function* (text: string) {
        timeline.push(`tts:${text}`);
        yield { pcm: Buffer.alloc(4), sampleRate: 24000, channels: 1 as const };
      },
    },
    channel,
    history,
    tools: {
      execute: async () => {
        await sleep(opts.toolMs ?? 50);
        return { ok: true, data: { slots: [{ label: "Friday 1:00 PM" }] } };
      },
    },
    guardrails: new Guardrails(),
    systemPrompt: "test",
  });
  return { agent, channel, history, timeline };
}

describe("tool turns", () => {
  it("speaks a filler before the lookup finishes, and reports answer latency separately", async () => {
    const { agent, channel, history, timeline } = makeAgent({ toolMs: 120 });
    const result = await agent.respond("Anything Friday?", { turnId: "t", sttMs: 0, turnStartedAt: performance.now() });

    expect(LOOKUP_FILLERS as readonly string[]).toContain(timeline[0]!.replace("tts:", ""));
    expect(result!.timings.totalMs!).toBeLessThan(100); // filler, not the 120 ms lookup
    expect(result!.timings.answerMs!).toBeGreaterThanOrEqual(120);

    const end = channel.messages.find((m) => m.type === "assistant_end");
    expect(end.text.startsWith(timeline[0]!.replace("tts:", ""))).toBe(true);
    expect(history.transcript.at(-1)?.content).toContain("Does that work?");
  });

  it("streams the post-tool answer to TTS sentence by sentence, before the LLM finishes", async () => {
    const { agent, timeline } = makeAgent();
    await agent.respond("Anything Friday?", { turnId: "t", sttMs: 0, turnStartedAt: performance.now() });
    const firstSentenceTts = timeline.indexOf("tts:We have 1:00 PM open on Friday.");
    const lastToken = timeline.indexOf("token:work?");
    expect(firstSentenceTts).toBeGreaterThan(-1);
    expect(firstSentenceTts).toBeLessThan(lastToken);
  });

  it("does not add a filler for a transfer", async () => {
    const { agent, timeline } = makeAgent({ toolName: "transfer_to_human" });
    await agent.respond("Can I talk to a person?", { turnId: "t", sttMs: 0, turnStartedAt: performance.now() });
    for (const filler of LOOKUP_FILLERS) expect(timeline).not.toContain(`tts:${filler}`);
  });
});
