import { describe, expect, it } from "vitest";
import { ConversationAgent } from "../../src/server/agent/conversation-agent";
import { ConversationHistory } from "../../src/server/agent/history";
import { Guardrails } from "../../src/server/domain/guardrails";

class FakeChannel {
  messages: any[] = [];
  send(message: any): void {
    this.messages.push(message);
  }
  sendAudio(_pcm: Buffer): void {
    /* noop */
  }
  close(_code: number, _reason: string): void {
    /* noop */
  }
}

function makeAgent(configOverrides: Partial<Record<keyof any, any>> = {}): ConversationAgent {
  const history = new ConversationHistory();
  const guardrails = new Guardrails();
  const config = {
    clinicName: "Test Clinic",
    clinicTz: "America/New_York",
    llmMaxTokens: 220,
    llmReasoningEffort: "low",
    ...configOverrides,
  } as any;
  return new ConversationAgent({
    callId: "call-1",
    callerNumber: "+1 555 010 0100",
    config,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    llm: { name: "fake", stream: async function* () {} },
    tts: { name: "fake", synthesize: async function* () {} },
    channel: new FakeChannel(),
    history,
    tools: { execute: async () => ({ ok: true }) },
    guardrails,
    systemPrompt: "test",
  });
}

describe("ConversationAgent interrupt (barge-in)", () => {
  it("keeps fully-played sentences and truncates the current one", () => {
    const agent = makeAgent() as any;
    const utteranceId = "utt-1";

    // Simulate three sentences having been pushed to TTS
    agent.utteranceSentences.set(utteranceId, [
      { text: "Hello there.", sentenceId: 0, durationMs: 600 },
      { text: "How can I help you today?", sentenceId: 1, durationMs: 900 },
      { text: "I can book appointments for you.", sentenceId: 2, durationMs: 900 },
    ]);
    agent.utteranceDurations.set(utteranceId, new Map([
      [0, 600],
      [1, 900],
    ]));

    // Interrupt during sentence 1 (index 1), 300ms into a 900ms sentence (1/3)
    agent.interrupt(utteranceId, 1, 300);

    const transcript = agent.deps.history.transcript;
    expect(transcript.length).toBe(1);
    expect(transcript[0].role).toBe("assistant");
    expect(transcript[0].content).toBe("Hello there. How can");
    expect(transcript[0].content).not.toContain("appointments");
  });

  it("keeps all sentences when interrupted after the last one", () => {
    const agent = makeAgent() as any;
    const utteranceId = "utt-2";

    agent.utteranceSentences.set(utteranceId, [
      { text: "Goodbye.", sentenceId: 0, durationMs: 500 },
    ]);
    agent.utteranceDurations.set(utteranceId, new Map([[0, 500]]));

    agent.interrupt(utteranceId, 0, 500);

    const transcript = agent.deps.history.transcript;
    expect(transcript[0].content).toBe("Goodbye.");
  });

  it("keeps nothing when interrupted during the first sentence with no audio played", () => {
    const agent = makeAgent() as any;
    const utteranceId = "utt-3";

    agent.utteranceSentences.set(utteranceId, [
      { text: "Hello there.", sentenceId: 0, durationMs: 600 },
    ]);

    agent.interrupt(utteranceId, 0, 0);

    expect(agent.deps.history.transcript.length).toBe(0);
  });

  it("clears per-utterance state after interrupt", () => {
    const agent = makeAgent() as any;
    const utteranceId = "utt-4";

    agent.utteranceSentences.set(utteranceId, [
      { text: "Test.", sentenceId: 0, durationMs: 400 },
    ]);

    agent.interrupt(utteranceId, 0, 200);

    expect(agent.utteranceSentences.has(utteranceId)).toBe(false);
    expect(agent.utteranceDurations.has(utteranceId)).toBe(false);
  });
});
