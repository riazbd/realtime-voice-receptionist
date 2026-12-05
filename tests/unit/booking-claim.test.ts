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

const AVAILABILITY = {
  ok: true,
  data: {
    resolvedFor: "Wednesday, December 9",
    timeOfDay: "afternoon",
    count: 3,
    slots: [
      { startsAt: "2026-12-09T17:30:00.000Z", label: "Wednesday, December 9 at 12:30 PM with Dr. Patel" },
      { startsAt: "2026-12-09T18:00:00.000Z", label: "Wednesday, December 9 at 1:00 PM with Dr. Patel" },
      { startsAt: "2026-12-09T18:30:00.000Z", label: "Wednesday, December 9 at 1:30 PM with Dr. Patel" },
    ],
  },
};

function makeAgent(secondRoundText: string): { agent: ConversationAgent; channel: FakeChannel } {
  const channel = new FakeChannel();
  const config = { clinicName: "Test Clinic", clinicTz: "America/New_York", llmMaxTokens: 220 } as any;
  let round = 0;

  const agent = new ConversationAgent({
    callId: "call-1",
    callerNumber: "+1 555 010 0100",
    config,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    llm: {
      name: "fake",
      stream: async function* () {
        round += 1;
        if (round === 1) {
          yield {
            type: "tool_call" as const,
            id: "call-1",
            name: "check_availability",
            args: { when: "Wednesday" },
            rawArguments: '{"when":"Wednesday"}',
          };
        } else {
          yield { type: "text" as const, text: secondRoundText };
        }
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
    history: new ConversationHistory(),
    tools: { execute: async () => AVAILABILITY },
    guardrails: new Guardrails(),
    systemPrompt: "test",
  });

  return { agent, channel };
}

describe("ConversationAgent booking-claim guard", () => {
  it("replaces a hallucinated booking with the real availability", async () => {
    const { agent, channel } = makeAgent(
      "I've booked you for Wednesday at 12:30 p.m. Does that work for you?",
    );

    await agent.respond("Wednesday at 12:30 works.", {
      turnId: "turn-1",
      sttMs: 10,
      turnStartedAt: performance.now(),
    });

    const end = channel.messages.find((m) => m.type === "assistant_end");
    expect(end).toBeTruthy();
    expect(end.text.toLowerCase()).not.toContain("booked");
    expect(end.text).toContain("12:30");
    expect(end.text).toContain("1:00");
    expect(end.text.split("?").length - 1).toBe(1);
  });

  it("keeps a normal reply that makes no booking claim", async () => {
    const { agent, channel } = makeAgent(
      "We have Wednesday at 12:30, 1:00, or 1:30 p.m. Which time works for you?",
    );

    await agent.respond("What do you have Wednesday?", {
      turnId: "turn-2",
      sttMs: 10,
      turnStartedAt: performance.now(),
    });

    const end = channel.messages.find((m) => m.type === "assistant_end");
    expect(end.text).toContain("Which time works for you?");
  });
});
