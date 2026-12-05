import { describe, expect, it } from "vitest";
import { Guardrails } from "../../src/server/domain/guardrails";

describe("Guardrails", () => {
  it("accepts clear affirmatives", () => {
    for (const text of ["yes", "Yeah, that's right", "sure, please do", "okay that works", "confirm"]) {
      const g = new Guardrails();
      g.noteUser(text);
      expect(g.isAffirmative(), text).toBe(true);
    }
  });

  it("rejects negatives and change requests after a yes", () => {
    for (const text of ["no", "yes but change the time", "actually no", "not quite", "wait, make it Friday"]) {
      const g = new Guardrails();
      g.noteUser(text);
      expect(g.isAffirmative(), text).toBe(false);
    }
  });

  it("offers a human after two failures and resets on success", () => {
    const g = new Guardrails();
    g.noteFailure();
    expect(g.shouldOfferHuman).toBe(false);
    g.noteFailure();
    expect(g.shouldOfferHuman).toBe(true);
    g.noteSuccess();
    expect(g.toolFailures).toBe(0);
    expect(g.shouldOfferHuman).toBe(true); // lifetime failures still count
  });
});
