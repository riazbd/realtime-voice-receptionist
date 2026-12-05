import { describe, expect, it } from "vitest";
import { selectToolSchemas } from "../../src/server/tools/schemas";

function names(transcript: string): string[] {
  return selectToolSchemas(transcript).map((tool) => tool.function.name).sort();
}

describe("selectToolSchemas", () => {
  it("sends only the core booking tools for a normal booking request", () => {
    expect(names("I'd like to book a cleaning on Wednesday.")).toEqual([
      "book_appointment",
      "check_availability",
      "transfer_to_human",
    ]);
  });

  it("adds reschedule when the caller wants to move an appointment", () => {
    expect(names("I need to reschedule my appointment.")).toContain("reschedule");
  });

  it("adds messaging and lookup tools only when relevant", () => {
    expect(names("Can you take a message for the doctor?")).toContain("take_message");
    expect(names("Could you text me the details?")).toContain("send_sms");
    expect(names("Can you look up my appointment?")).toContain("lookup_customer");
  });

  it("after a booking, swaps booking for text confirmation", () => {
    const booked = selectToolSchemas("Yes, go ahead.", true).map((t) => t.function.name);
    expect(booked).not.toContain("book_appointment");
    expect(booked).toContain("send_sms");
  });
});
