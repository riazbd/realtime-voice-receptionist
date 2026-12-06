import { addDays, clinicParts, formatClinicDate, zonedTimeToUtc } from "./time.js";

const WEEKDAY_INDEX: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const MONTH_INDEX: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;

export interface DateHint {
  from: string;
  to: string;
  /** Human label, e.g. "Wednesday, December 9". */
  label: string;
  /** The caller phrase that produced this hint. */
  matched: string;
  closed: boolean;
}

export interface UpcomingDate {
  key: string;
  label: string;
  closed: boolean;
  relative: "today" | "tomorrow" | null;
}

function weekdayIndex(dateKey: string): number {
  return new Date(`${dateKey}T12:00:00Z`).getUTCDay();
}

function labelFor(dateKey: string, tz: string): string {
  return formatClinicDate(zonedTimeToUtc(dateKey, "12:00", tz), tz);
}

export function isClosedDate(dateKey: string, tz: string): boolean {
  const weekday = clinicParts(zonedTimeToUtc(dateKey, "12:00", tz), tz).weekday;
  return weekday === "Sat" || weekday === "Sun";
}

function isClosed(dateKey: string, tz: string): boolean {
  return isClosedDate(dateKey, tz);
}

/** The next weekday after `dateKey` (never returns a Saturday or Sunday). */
export function nextOpenDate(dateKey: string, tz: string): string {
  let key = dateKey;
  for (let i = 0; i < 7; i++) {
    key = addDays(key, 1);
    if (!isClosedDate(key, tz)) return key;
  }
  return key;
}

function single(dateKey: string, matched: string, tz: string): DateHint {
  return {
    from: dateKey,
    to: dateKey,
    label: labelFor(dateKey, tz),
    matched,
    closed: isClosed(dateKey, tz),
  };
}

function range(from: string, to: string, matched: string, tz: string): DateHint {
  return {
    from,
    to,
    label: from === to ? labelFor(from, tz) : `${labelFor(from, tz)} to ${labelFor(to, tz)}`,
    matched,
    closed: false,
  };
}

/** Monday of the week after the week containing `today`. */
function nextMonday(today: string): string {
  const index = weekdayIndex(today); // 0 Sun .. 6 Sat
  const delta = index === 0 ? 1 : 8 - index;
  return addDays(today, delta);
}

/**
 * Resolve the caller's date words into concrete clinic-local dates.
 *
 * The LLM is not allowed to do date arithmetic: in testing it mapped
 * "Wednesday" to a Sunday and "Thursday, December 7" to a Monday. The server
 * resolves the caller's own words instead, and the tool prefers this result
 * over any from/to the model guessed.
 */
export function resolveDateHint(
  raw: string | undefined,
  tz: string,
  now = new Date(),
): DateHint | null {
  if (!raw) return null;
  const text = raw.toLowerCase().replace(/\s+/g, " ").trim();
  if (!text) return null;
  const today = clinicParts(now, tz).dateKey;
  const todayIndex = weekdayIndex(today);

  if (/\bday after tomorrow\b/.test(text)) {
    return single(addDays(today, 2), "day after tomorrow", tz);
  }
  if (/\btoday\b/.test(text)) {
    return single(today, "today", tz);
  }
  if (/\btomorrow\b/.test(text)) {
    return single(addDays(today, 1), "tomorrow", tz);
  }

  if (/\b(next available|first available|as soon as possible|asap|any day|any time|soon)\b/.test(text)) {
    return range(today, addDays(today, 7), "the next week", tz);
  }

  if (/\bnext week\b/.test(text)) {
    const monday = nextMonday(today);
    return range(monday, addDays(monday, 4), "next week", tz);
  }

  if (/\b(this week|during the week|weekdays?)\b/.test(text)) {
    // "during the week" means the current work week, but on Friday or the
    // weekend the caller almost certainly means the coming week.
    const start = todayIndex >= 5 ? nextMonday(today) : today;
    const fridayDelta = (5 - weekdayIndex(start) + 7) % 7;
    return range(start, addDays(start, fridayDelta), "this week", tz);
  }

  const monthDay = text.match(
    new RegExp(`\\b(${MONTH_NAMES.join("|")})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`),
  );
  if (monthDay) {
    const month = MONTH_INDEX[monthDay[1] ?? ""];
    const day = Number(monthDay[2]);
    if (month && day >= 1 && day <= 31) {
      const parts = clinicParts(now, tz);
      let year = parts.year;
      let key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (key < today) {
        year += 1;
        key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
      return single(key, monthDay[0], tz);
    }
  }

  const numeric = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/);
  if (numeric) {
    const month = Number(numeric[1]);
    const day = Number(numeric[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const parts = clinicParts(now, tz);
      let year = parts.year;
      let key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (key < today) {
        year += 1;
        key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
      return single(key, numeric[0], tz);
    }
  }

  const nextWeekday = text.match(
    /\bnext\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/,
  );
  if (nextWeekday) {
    const target = WEEKDAY_INDEX[nextWeekday[1] ?? ""];
    if (target !== undefined) {
      let delta = (target - todayIndex + 7) % 7;
      if (delta === 0) delta = 7;
      return single(addDays(today, delta), nextWeekday[0], tz);
    }
  }

  const weekday = text.match(
    /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/,
  );
  if (weekday) {
    const target = WEEKDAY_INDEX[weekday[1] ?? ""];
    if (target !== undefined) {
      const delta = (target - todayIndex + 7) % 7;
      return single(addDays(today, delta), weekday[1] ?? "", tz);
    }
  }

  const dayOnly = text.match(/\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/);
  if (dayOnly) {
    const day = Number(dayOnly[1]);
    if (day >= 1 && day <= 31) {
      const parts = clinicParts(now, tz);
      let key = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      if (key < today) {
        const nextMonth = parts.month === 12 ? 1 : parts.month + 1;
        const year = parts.month === 12 ? parts.year + 1 : parts.year;
        key = `${year}-${String(nextMonth).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      }
      return single(key, dayOnly[0], tz);
    }
  }

  return null;
}

/** A compact date table so the model can copy dates instead of computing them. */
export function upcomingDates(tz: string, count = 14, now = new Date()): UpcomingDate[] {
  const today = clinicParts(now, tz).dateKey;
  const out: UpcomingDate[] = [];
  for (let i = 0; i < count; i++) {
    const key = addDays(today, i);
    out.push({
      key,
      label: labelFor(key, tz),
      closed: isClosed(key, tz),
      relative: i === 0 ? "today" : i === 1 ? "tomorrow" : null,
    });
  }
  return out;
}

export type TimeOfDay = "morning" | "afternoon";

export interface ClockTime {
  hour: number;
  minute: number;
}

/**
 * Extract an explicit clock time ("2 p.m.", "12:30 pm", "14:30", "9:00") from
 * the caller's words. Returns null for vague phrases like "morning", so the
 * caller's own stated time can be matched against real slots.
 */
export function detectClockTime(raw: string | undefined): ClockTime | null {
  if (!raw) return null;
  const text = raw.toLowerCase().replace(/\s+/g, " ");

  const meridiem = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)\b/);
  if (meridiem) {
    let hour = Number(meridiem[1]);
    const minute = Number(meridiem[2] ?? "0");
    if (hour < 1 || hour > 12 || minute > 59) return null;
    const pm = meridiem[3]?.startsWith("p");
    if (pm && hour !== 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
    return { hour, minute };
  }

  const twentyFour = text.match(/\b(\d{1,2}):(\d{2})\b/);
  if (twentyFour) {
    const hour = Number(twentyFour[1]);
    const minute = Number(twentyFour[2]);
    if (hour > 23 || minute > 59) return null;
    return { hour, minute };
  }

  return null;
}

/** Every clock time in a sentence, in order ("9:00 AM, 9:30 AM, or 10 AM" gives three). */
export function detectClockTimes(raw: string | undefined): ClockTime[] {
  if (!raw) return [];
  const out: ClockTime[] = [];
  const re = /\b(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)|\b(\d{1,2}):(\d{2})\b/gi;
  for (const m of raw.matchAll(re)) {
    const time = detectClockTime(m[0]);
    if (time) out.push(time);
  }
  return out;
}

/**
 * "The first one", "the second time", "the last one", "the earliest": which of
 * the offered times the caller means. Index into the list, or "last".
 * Needs "the/that" before or "one/slot/time/option" after, so "my first visit"
 * doesn't count.
 */
export function detectOrdinal(raw: string | undefined): number | "last" | null {
  if (!raw) return null;
  const text = raw.toLowerCase();
  const m = text.match(
    /\b(?:(?:the|that)\s+(first|second|third|1st|2nd|3rd|last|earliest|latest|middle)\b|(first|second|third|1st|2nd|3rd|last|earliest|latest|middle)\s+(?:one|slot|time|option|opening)\b)/,
  );
  const word = m?.[1] ?? m?.[2];
  switch (word) {
    case "first":
    case "1st":
    case "earliest":
      return 0;
    case "second":
    case "2nd":
    case "middle":
      return 1;
    case "third":
    case "3rd":
      return 2;
    case "last":
    case "latest":
      return "last";
    default:
      return null;
  }
}

/** Detect a caller's time-of-day preference from their words. */
export function detectTimeOfDay(raw: string | undefined): TimeOfDay | null {
  if (!raw) return null;
  const text = raw.toLowerCase();
  const morning = /\b(morning|early|a\.?m\.?)\b/.test(text);
  const afternoon = /\b(afternoon|evening|late|p\.?m\.?|after lunch)\b/.test(text);
  if (morning && !afternoon) return "morning";
  if (afternoon && !morning) return "afternoon";
  return null;
}
