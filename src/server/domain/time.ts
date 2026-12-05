const PARTS_FORMAT = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = PARTS_FORMAT.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
    });
    PARTS_FORMAT.set(tz, formatter);
  }
  return formatter;
}

export interface ClinicParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
  dateKey: string;
}

export function clinicParts(date: Date, tz: string): ClinicParts {
  const values: Record<string, string> = {};
  for (const part of partsFormatter(tz).formatToParts(date)) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  const year = Number(values.year);
  const month = Number(values.month);
  const day = Number(values.day);
  return {
    year,
    month,
    day,
    hour: Number(values.hour) % 24,
    minute: Number(values.minute),
    weekday: values.weekday ?? "",
    dateKey: `${values.year}-${values.month}-${values.day}`,
  };
}

function offsetAt(utcMs: number, tz: string): number {
  const p = clinicParts(new Date(utcMs), tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return asUtc - utcMs;
}

/** Convert a clinic wall-clock date/time (YYYY-MM-DD, HH:mm) to a UTC instant. */
export function zonedTimeToUtc(dateKey: string, time: string, tz: string): Date {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  let utc = guess - offsetAt(guess, tz);
  utc = guess - offsetAt(utc, tz); // refine across DST boundaries
  return new Date(utc);
}

export function addDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number) as [number, number, number];
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return next.toISOString().slice(0, 10);
}

export function formatClinicDate(date: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(date);
}

export function formatClinicTime(date: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

export function formatClinicDateTime(date: Date, tz: string): string {
  return `${formatClinicDate(date, tz)} at ${formatClinicTime(date, tz)}`;
}
