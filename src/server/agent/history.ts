import type { LlmMessage } from "../providers/llm/types.js";

export interface SpokenTurn {
  role: "user" | "assistant";
  content: string;
}

/**
 * Conversation memory with a hard token budget.
 *
 * `spoken` contains only text the caller actually heard (phase 4 uses this
 * invariant for barge-in). `notes` holds compact outcomes of tool calls so the
 * model keeps state without re-reading large JSON blobs.
 */
export class ConversationHistory {
  private spoken: SpokenTurn[] = [];
  private notes: string[] = [];

  constructor(
    private readonly maxTurns = 6,
    private readonly maxNoteChars = 400,
  ) {}

  appendUser(content: string): void {
    this.push({ role: "user", content: content.trim() });
  }

  appendAssistant(content: string): void {
    const trimmed = content.trim();
    if (trimmed) this.push({ role: "assistant", content: trimmed });
  }

  addNote(note: string): void {
    this.notes.push(note.trim());
    while (this.notes.join("\n").length > this.maxNoteChars && this.notes.length > 1) {
      this.notes.shift();
    }
  }

  buildMessages(systemPrompt: string): LlmMessage[] {
    const notes = this.notes.length
      ? `\n\nEarlier tool results (trust these over memory):\n${this.notes.map((note) => `- ${note}`).join("\n")}`
      : "";
    const messages: LlmMessage[] = [{ role: "system", content: systemPrompt + notes }];
    for (const turn of this.spoken) messages.push({ role: turn.role, content: turn.content });
    return messages;
  }

  get transcript(): readonly SpokenTurn[] {
    return this.spoken;
  }

  get isEmpty(): boolean {
    return this.spoken.length === 0;
  }

  private push(turn: SpokenTurn): void {
    this.spoken.push(turn);
    const maxItems = this.maxTurns * 2;
    if (this.spoken.length > maxItems) {
      this.spoken.splice(0, this.spoken.length - maxItems);
    }
  }
}
