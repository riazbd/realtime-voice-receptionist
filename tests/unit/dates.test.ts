import { describe, expect, it } from "vitest";
import { detectClockTime, detectClockTimes, detectOrdinal, detectTimeOfDay, resolveDateHint, upcomingDates } from "../../src/server/domain/dates";

const TZ = "America/New_York";
// Friday, December 4, 2026, 10:00 a.m. in New York.
const NOW = new Date("2026-12-04T15:00:00.000Z");

describe("resolveDateHint", () => {
  it("resolves tomorrow and marks Saturday closed", () => {
    const hint = resolveDateHint("tomorrow afternoon", TZ, NOW);
    expect(hint).not.toBeNull();
    expect(hint?.from).toBe("2026-12-05");
    expect(hint?.to).toBe("2026-12-05");
    expect(hint?.closed).toBe(true);
  });

  it("resolves a bare weekday to the correct upcoming date", () => {
    // The model used to map this to Sunday, December 6.
    const hint = resolveDateHint("Wednesday would be great", TZ, NOW);
    expect(hint?.from).toBe("2026-12-09");
    expect(hint?.label).toContain("Wednesday");
  });

  it("resolves Thursday to December 10, not December 7", () => {
    const hint = resolveDateHint("How about Thursday?", TZ, NOW);
    expect(hint?.from).toBe("2026-12-10");
  });

  it("resolves next Monday to the coming Monday", () => {
    const hint = resolveDateHint("next Monday", TZ, NOW);
    expect(hint?.from).toBe("2026-12-07");
  });

  it("resolves a month and day", () => {
    const hint = resolveDateHint("December 9", TZ, NOW);
    expect(hint?.from).toBe("2026-12-09");
  });

  it("rolls a past month/day into next year", () => {
    const hint = resolveDateHint("January 5", TZ, NOW);
    expect(hint?.from).toBe("2027-01-05");
  });

  it("resolves 'the 9th' within the current month", () => {
    const hint = resolveDateHint("the 9th works", TZ, NOW);
    expect(hint?.from).toBe("2026-12-09");
  });

  it("treats 'during the week' on a Friday as the coming work week", () => {
    const hint = resolveDateHint("what day works best during the week?", TZ, NOW);
    expect(hint?.from).toBe("2026-12-07");
    expect(hint?.to).toBe("2026-12-11");
  });

  it("treats 'next Friday' as the following week, even when today is Friday", () => {
    const hint = resolveDateHint("next Friday", TZ, NOW);
    expect(hint?.from).toBe("2026-12-11");
  });

  it("returns null when no date words are present", () => {
    expect(resolveDateHint("I need a cleaning", TZ, NOW)).toBeNull();
  });
});

describe("detectTimeOfDay", () => {
  it("detects afternoon", () => {
    expect(detectTimeOfDay("tomorrow afternoon")).toBe("afternoon");
  });

  it("detects morning", () => {
    expect(detectTimeOfDay("Wednesday morning")).toBe("morning");
  });

  it("returns null without a preference", () => {
    expect(detectTimeOfDay("Wednesday works")).toBeNull();
  });
});

describe("detectClockTime", () => {
  it("reads a 12-hour time with p.m.", () => {
    expect(detectClockTime("Wednesday at 12:30 p.m. works")).toEqual({ hour: 12, minute: 30 });
    expect(detectClockTime("2 pm")).toEqual({ hour: 14, minute: 0 });
  });

  it("reads a 24-hour time", () => {
    expect(detectClockTime("14:30")).toEqual({ hour: 14, minute: 30 });
  });

  it("does not guess from vague words", () => {
    expect(detectClockTime("Wednesday afternoon")).toBeNull();
    expect(detectClockTime("yes, please book it")).toBeNull();
  });
});

describe("upcomingDates", () => {
  it("marks weekends closed and labels today/tomorrow", () => {
    const days = upcomingDates(TZ, 3, NOW);
    expect(days[0]).toMatchObject({ key: "2026-12-04", closed: false, relative: "today" });
    expect(days[1]).toMatchObject({ key: "2026-12-05", closed: true, relative: "tomorrow" });
    expect(days[2]).toMatchObject({ key: "2026-12-06", closed: true, relative: null });
  });
});

describe("which offered time the caller means", () => {
  it("finds every time Riley listed, in order", () => {
    expect(detectClockTimes("We have 9:00 AM, 9:30 AM, and 10 a.m. on Friday; or 14:15.")).toEqual([
      { hour: 9, minute: 0 },
      { hour: 9, minute: 30 },
      { hour: 10, minute: 0 },
      { hour: 14, minute: 15 },
    ]);
    expect(detectClockTimes("Nothing then.")).toEqual([]);
  });

  it("understands first / second / last, but not 'my first visit'", () => {
    expect(detectOrdinal("The first one works.")).toBe(0);
    expect(detectOrdinal("I'll take the earliest")).toBe(0);
    expect(detectOrdinal("second option please")).toBe(1);
    expect(detectOrdinal("Let's do the last one")).toBe("last");
    expect(detectOrdinal("This is my first visit")).toBeNull();
    expect(detectOrdinal("yes")).toBeNull();
  });
});

