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

function makeAgent(rambling: string): { agent: ConversationAgent; channel: FakeChannel; history: ConversationHistory } {
  const history = new ConversationHistory();
  const channel = new FakeChannel();
  const config = {
    clinicName: "Test Clinic",
    clinicTz: "America/New_York",
    llmMaxTokens: 220,
    llmReasoningEffort: "low",
  } as any;

  const agent = new ConversationAgent({
    callId: "call-1",
    callerNumber: "+1 555 010 0100",
    config,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    llm: {
      name: "fake",
      stream: async function* () {
        yield { type: "text" as const, text: rambling };
        yield { type: "done" as const, finishReason: "stop" };
      },
    },
    tts: {
      name: "fake",
      synthesize: async function* () {
        yield { pcm: Buffer.alloc(2), sampleRate: 24000, channels: 1 as const };
      },
    },
    channel,
    history,
    tools: { execute: async () => ({ ok: true }) },
    guardrails: new Guardrails(),
    systemPrompt: "test",
  });

  return { agent, channel, history };
}

describe("ConversationAgent reply budget", () => {
  it("drops the model's role-played extra turns after the first question", async () => {
    const rambling =
      "How about Monday, December 7 at 9:30 a.m.? " +
      "Great, Alex. Just to confirm: Monday, December 7 at 9:30 a.m. for a cleaning. Should I book that for you? " +
      "May I have your phone number to complete the booking? " +
      "Thanks! I'll go ahead and book Monday at 9:30. Is that okay?";
    const { agent, channel, history } = makeAgent(rambling);

    await agent.respond("Tomorrow afternoon works for me.", {
      turnId: "turn-1",
      sttMs: 10,
      turnStartedAt: performance.now(),
    });

    const end = channel.messages.find((m) => m.type === "assistant_end");
    expect(end).toBeTruthy();
    expect(end.text).toBe("How about Monday, December 7 at 9:30 a.m.?");
    expect(end.text.split("?").length - 1).toBe(1);
    expect(history.transcript.at(-1)?.content).toBe(end.text);
  });

  it("keeps at most two sentences when neither is a question", async () => {
    const { agent, channel } = makeAgent(
      "We have openings Monday at 9:30 and 10:00. Both are with Dr. Patel. A third sentence should be dropped.",
    );

    await agent.respond("What do you have?", {
      turnId: "turn-2",
      sttMs: 10,
      turnStartedAt: performance.now(),
    });

    const end = channel.messages.find((m) => m.type === "assistant_end");
    expect(end.text).toBe("We have openings Monday at 9:30 and 10:00. Both are with Dr. Patel.");
  });
});
