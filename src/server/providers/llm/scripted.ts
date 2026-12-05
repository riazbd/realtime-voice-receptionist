import type { LlmEvent, LlmProvider, LlmStreamRequest } from "./types.js";

/**
 * Deterministic LLM for tests and offline demos (LLM_PROVIDER=scripted).
 * Emits word-by-word so the sentence chunker and caption streaming behave the
 * same way as with Groq.
 */
export class ScriptedLlm implements LlmProvider {
  readonly name = "scripted";
  private calls = 0;

  constructor(
    private readonly replies: string[] = [
      "Of course. I can help with that. Could you tell me your name?",
      "Thanks. What day and time work best for you?",
      "Perfect. I have that noted. Is there anything else I can help you with?",
    ],
    private readonly wordDelayMs = 8,
  ) {}

  get callCount(): number {
    return this.calls;
  }

  async *stream(request: LlmStreamRequest): AsyncIterable<LlmEvent> {
    const reply = this.replies[Math.min(this.calls, this.replies.length - 1)] ?? "Okay.";
    this.calls += 1;

    const words = reply.split(/(\s+)/).filter((part) => part.length > 0);
    for (const part of words) {
      if (request.signal.aborted) {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      if (this.wordDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.wordDelayMs));
      }
      yield { type: "text", text: part };
    }
    yield { type: "done", finishReason: "stop" };
  }
}
