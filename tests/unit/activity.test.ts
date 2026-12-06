import { describe, expect, it } from "vitest";
import { describeActivity } from "../../src/server/agent/activity";

describe("describeActivity", () => {
  it("says what was found in plain words", () => {
    expect(describeActivity("check_availability", {}, { ok: true, data: { resolvedFor: "Friday, December 11", timeOfDay: "afternoon", count: 3, slots: [1, 2, 3] } })).toBe(
      "Found 3 openings Friday, December 11 afternoon",
    );
    expect(describeActivity("check_availability", {}, { ok: true, data: { resolvedFor: "Friday", slots: [] } })).toBe("No openings Friday");
    expect(
      describeActivity("check_availability", {}, { ok: true, data: { resolvedFor: "Sunday", closed: true, nextOpen: { resolvedFor: "Monday", slots: [1] } } }),
    ).toBe("The clinic is closed Sunday; found 1 opening Monday");
  });

  it("describes bookings, confirmations and failures without leaking the phone number", () => {
    const booked = describeActivity("book_appointment", { patientName: "Sam Carter", phone: "+15550100142" }, { ok: true, data: { booked: true, when: "Thursday at 9:00 AM" } });
    expect(booked).toBe("Booked Sam Carter for Thursday at 9:00 AM");
    expect(booked).not.toContain("555");
    expect(describeActivity("book_appointment", {}, { ok: true, data: { needs_confirmation: true } })).toBe("Read the booking back and asked the caller to confirm");
    expect(describeActivity("book_appointment", {}, { ok: false, error: "slot_unavailable" })).toBe("That time was just taken, so Riley offered other times");
    expect(describeActivity("send_sms", { phone: "+15550100142" }, { ok: true, data: { queued: true, delivery: "sent_twilio" } })).toBe("Sent a text message");
    expect(describeActivity("send_sms", {}, { ok: true, data: { queued: true, delivery: "queued_mock" } })).toMatch(/saved, not sent/);
    expect(describeActivity("transfer_to_human", {}, { ok: false, error: "x" })).toBe("The transfer did not go through");
  });
});
