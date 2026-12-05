import { describe, expect, it } from "vitest";
import { normalizePhone } from "../../src/server/domain/booking";

describe("normalizePhone", () => {
  it("canonicalizes the same US number written different ways", () => {
    expect(normalizePhone("555-010-0100")).toBe("+15550100100");
    expect(normalizePhone("+1 555 010 0100")).toBe("+15550100100");
    expect(normalizePhone("(555) 010-0100")).toBe("+15550100100");
    expect(normalizePhone("15550100100")).toBe("+15550100100");
  });

  it("rejects numbers that are too short", () => {
    expect(normalizePhone("555-0100")).toBeNull();
  });
});
