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

describe("ConversationAgent deterministic confirmation", () => {
  it("completes a pending booking without another LLM round", async () => {
    const channel = new FakeChannel();
    let llmCalls = 0;
    let confirmed = false;
    const synthesized: string[] = [];

    const agent = new ConversationAgent({
      callId: "call-1",
      callerNumber: "+1 555 010 0100",
      config: { clinicName: "Test Clinic", clinicTz: "America/New_York", llmMaxTokens: 160 } as any,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      llm: {
        name: "fake",
        stream: async function* () {
          llmCalls += 1;
          if (llmCalls === 1) {
            yield {
              type: "tool_call" as const,
              id: "call-1",
              name: "book_appointment",
              args: {
                patientName: "Alex Rivera",
                phone: "555-010-0100",
                startsAt: "2026-12-09T17:30:00.000Z",
                reason: "cleaning",
              },
              rawArguments:
                '{"patientName":"Alex Rivera","phone":"555-010-0100","startsAt":"2026-12-09T17:30:00.000Z","reason":"cleaning"}',
            };
          } else {
            yield { type: "text" as const, text: "Does that sound right?" };
          }
          yield { type: "done" as const, finishReason: "stop" };
        },
      },
      tts: {
        name: "fake",
        synthesize: async function* (text: string) {
          synthesized.push(text);
          yield { pcm: Buffer.alloc(2), sampleRate: 24000, channels: 1 as const };
        },
      },
      channel,
      history: new ConversationHistory(),
      tools: {
        execute: async (call) => {
          const args = call.args as Record<string, unknown>;
          if (args.confirmationToken) {
            confirmed = true;
            return {
              ok: true,
              data: {
                booked: true,
                when: "Wednesday, December 9 at 12:30 PM with Dr. Patel",
              },
            };
          }
          return {
            ok: true,
            data: {
              needs_confirmation: true,
              token: "tok-123",
              readback: "Alex Rivera, Wednesday, December 9 at 12:30 PM with Dr. Patel",
            },
          };
        },
      },
      guardrails: new Guardrails(),
      systemPrompt: "test",
    });

    await agent.respond("Book me Wednesday at 12:30.", {
      turnId: "turn-1",
      sttMs: 10,
      turnStartedAt: performance.now(),
    });

    const callsAfterFirstTurn = llmCalls;
    synthesized.length = 0;
    await agent.respond("Yes, that's correct.", {
      turnId: "turn-2",
      sttMs: 10,
      turnStartedAt: performance.now(),
    });

    expect(confirmed).toBe(true);
    expect(llmCalls).toBe(callsAfterFirstTurn);
    const events = channel.messages.filter((m) => m.type === "tool_event");
    expect(events.at(-1)).toMatchObject({ tool: "book_appointment", ok: true });

    const end = channel.messages.filter((m) => m.type === "assistant_end").at(-1);
    expect(end.text).toContain("You're all set");
    expect(end.text).toContain("text confirmation");
    // The confirmation must be spoken, not just shown: on a phone call text is invisible.
    expect(synthesized.join(" ")).toContain("You're all set");
  });
});
