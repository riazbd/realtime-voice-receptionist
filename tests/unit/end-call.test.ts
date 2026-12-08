import { describe, expect, it } from "vitest";
import { ConversationAgent } from "../../src/server/agent/conversation-agent";
import { ConversationHistory } from "../../src/server/agent/history";
import { Guardrails } from "../../src/server/domain/guardrails";
import { closingLine } from "../../src/server/agent/phrases";
import { selectToolSchemas } from "../../src/server/tools/schemas";
import type { LlmEvent } from "../../src/server/providers/llm/types";

const offersEndCall = (transcript: string) =>
  selectToolSchemas(transcript).some((tool) => tool.function.name === "end_call");

describe("end_call is offered only when the caller sounds finished", () => {
  it.each(["No, that's all. Thanks!", "Okay, bye.", "Nope.", "No", "I'm good, thank you.", "That's it, have a great day."])(
    "offers it for %j",
    (line) => expect(offersEndCall(line)).toBe(true),
  );

  it.each(["I'd like to book a cleaning.", "No, Friday doesn't work.", "What do you have next week?", "Can I talk to someone?"])(
    "withholds it for %j",
    (line) => expect(offersEndCall(line)).toBe(false),
  );
});

class FakeChannel {
  messages: any[] = [];
  send(message: any): void {
    this.messages.push(message);
  }
  sendAudio(): void {}
  close(): void {}
}

function makeAgent(firstRound: LlmEvent[]) {
  const channel = new FakeChannel();
  const guardrails = new Guardrails();
  let rounds = 0;
  const executed: string[] = [];
  const agent = new ConversationAgent({
    callId: "call-1",
    callerNumber: "+1 555 010 0100",
    config: { clinicName: "Test Clinic", clinicTz: "America/New_York", llmMaxTokens: 160 } as any,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    llm: {
      name: "fake",
      stream: async function* () {
        rounds += 1;
        if (rounds === 1) yield* firstRound;
        else yield { type: "text" as const, text: "A second round should not happen." };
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
    tools: {
      execute: async (call, ctx) => {
        executed.push(call.name);
        if (call.name === "end_call") ctx.guardrails.ending = true;
        return { ok: true, data: { ending: true } };
      },
    },
    guardrails,
    systemPrompt: "test",
  });
  const respond = () => agent.respond("No, that's all. Bye!", { turnId: "t1", sttMs: 10, turnStartedAt: performance.now() });
  return { agent, channel, guardrails, executed, respond, rounds: () => rounds };
}

const endCall: LlmEvent = { type: "tool_call", id: "c1", name: "end_call", args: {}, rawArguments: "{}" };

describe("ConversationAgent end_call", () => {
  it("speaks the model's own goodbye and skips the second round", async () => {
    const t = makeAgent([{ type: "text", text: "You're welcome, Sam. See you Friday!" }, endCall]);
    await t.respond();

    expect(t.executed).toEqual(["end_call"]);
    expect(t.guardrails.ending).toBe(true);
    expect(t.rounds()).toBe(1);
    expect(t.channel.messages.find((m) => m.type === "assistant_end").text).toBe("You're welcome, Sam. See you Friday!");
  });

  it("falls back to the cached sign-off when the model wrote no goodbye", async () => {
    const t = makeAgent([endCall]);
    await t.respond();

    expect(t.rounds()).toBe(1);
    expect(t.channel.messages.find((m) => m.type === "assistant_end").text).toBe(closingLine("Test Clinic"));
  });
});
