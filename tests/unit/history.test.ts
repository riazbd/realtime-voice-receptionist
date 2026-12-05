import { describe, expect, it } from "vitest";
import { ConversationHistory } from "../../src/server/agent/history";

describe("ConversationHistory", () => {
  it("keeps only the last N turns in the prompt", () => {
    const history = new ConversationHistory(2);
    for (let i = 0; i < 5; i++) {
      history.appendUser(`user ${i}`);
      history.appendAssistant(`assistant ${i}`);
    }
    const messages = history.buildMessages("SYSTEM");
    expect(messages).toHaveLength(1 + 4); // system + last 2 turns
    expect(messages[1]).toEqual({ role: "user", content: "user 3" });
    expect(messages[4]).toEqual({ role: "assistant", content: "assistant 4" });
  });

  it("merges tool notes into the system prompt and caps their size", () => {
    const history = new ConversationHistory(8, 80);
    history.addNote("book_appointment → ok=true at 3pm");
    history.addNote("another note that is quite long and should push the first one out eventually");
    const system = history.buildMessages("SYSTEM")[0]!;
    expect(system.role).toBe("system");
    expect(system.content).toContain("Earlier tool results");
    expect((system.content ?? "").length).toBeLessThan(300);
  });

  it("ignores empty assistant messages", () => {
    const history = new ConversationHistory();
    history.appendAssistant("   ");
    expect(history.buildMessages("S").length).toBe(1);
    expect(history.isEmpty).toBe(true);
  });

  it("keeps the transcript in order for display/tests", () => {
    const history = new ConversationHistory();
    history.appendUser("hello");
    history.appendAssistant("hi");
    expect(history.transcript.map((turn) => turn.role)).toEqual(["user", "assistant"]);
  });
});
