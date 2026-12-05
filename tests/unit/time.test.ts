import { describe, expect, it } from "vitest";
import { addDays, clinicParts, formatClinicTime, zonedTimeToUtc } from "../../src/server/domain/time";
import { generateSlotTimes, isValidSlotTime } from "../../src/server/domain/slots";

const TZ = "America/New_York";

describe("clinic time", () => {
  it("converts wall-clock time to UTC in winter and summer", () => {
    expect(zonedTimeToUtc("2026-12-03", "15:00", TZ).toISOString()).toBe("2026-12-03T20:00:00.000Z");
    expect(zonedTimeToUtc("2026-07-01", "09:00", TZ).toISOString()).toBe("2026-07-01T13:00:00.000Z");
  });

  it("survives the spring DST transition", () => {
    const before = zonedTimeToUtc("2026-03-08", "01:30", TZ);
    const after = zonedTimeToUtc("2026-03-08", "03:30", TZ);
    expect(after.getTime() - before.getTime()).toBe(60 * 60_000);
  });

  it("formats clinic-local parts", () => {
    const parts = clinicParts(new Date("2026-12-03T20:00:00Z"), TZ);
    expect(parts.dateKey).toBe("2026-12-03");
    expect(parts.hour).toBe(15);
    expect(formatClinicTime(new Date("2026-12-03T20:00:00Z"), TZ)).toMatch(/3:00/);
  });

  it("adds days across month boundaries", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("generates only weekday half-hour slots in hours", () => {
    const slots = generateSlotTimes("2026-12-04", "2026-12-06", TZ); // Fri-Sun
    expect(slots).toHaveLength(16); // one weekday × 8 hours × 2
    for (const slot of slots) expect(isValidSlotTime(slot, TZ)).toBe(true);
  });

  it("rejects weekends, odd minutes and after-hours", () => {
    expect(isValidSlotTime(zonedTimeToUtc("2026-12-05", "10:00", TZ), TZ)).toBe(false); // Saturday
    expect(isValidSlotTime(zonedTimeToUtc("2026-12-04", "10:15", TZ), TZ)).toBe(false);
    expect(isValidSlotTime(zonedTimeToUtc("2026-12-04", "17:00", TZ), TZ)).toBe(false);
  });
});
