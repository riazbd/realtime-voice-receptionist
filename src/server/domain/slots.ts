import type { AppConfig } from "../config.js";
import type { Database } from "../db/pool.js";
import { addDays, clinicParts, formatClinicDate, formatClinicTime, zonedTimeToUtc } from "./time.js";

export const OPEN_HOUR = 9;
export const CLOSE_HOUR = 17;
export const SLOT_MINUTES = 30;
export const MAX_RANGE_DAYS = 14;

export interface Slot {
  providerId: string;
  providerName: string;
  startsAt: string;
  label: string;
}

export function isValidSlotTime(date: Date, tz: string): boolean {
  const p = clinicParts(date, tz);
  if (p.weekday === "Sat" || p.weekday === "Sun") return false;
  if (p.hour < OPEN_HOUR || p.hour >= CLOSE_HOUR) return false;
  return p.minute === 0 || p.minute === 30;
}

export function generateSlotTimes(fromKey: string, toKey: string, tz: string): Date[] {
  const out: Date[] = [];
  let key = fromKey;
  for (let guard = 0; guard < 60 && key <= toKey; guard++) {
    const weekday = new Date(`${key}T12:00:00Z`).getUTCDay();
    if (weekday >= 1 && weekday <= 5) {
      for (let m = OPEN_HOUR * 60; m < CLOSE_HOUR * 60; m += SLOT_MINUTES) {
        const time = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
        out.push(zonedTimeToUtc(key, time, tz));
      }
    }
    key = addDays(key, 1);
  }
  return out;
}

export function labelSlot(date: Date, tz: string): string {
  return `${formatClinicDate(date, tz)} at ${formatClinicTime(date, tz)}`;
}

export async function getAvailability(
  db: Database,
  config: AppConfig,
  input: { from: string; to: string; provider?: string; timeOfDay?: "morning" | "afternoon" },
  now = new Date(),
): Promise<Slot[]> {
  const tz = config.clinicTz;
  const today = clinicParts(now, tz).dateKey;
  const fromKey = input.from < today ? today : input.from;
  const toKey = input.to > addDays(today, MAX_RANGE_DAYS) ? addDays(today, MAX_RANGE_DAYS) : input.to;
  if (fromKey > toKey) return [];

  const providers = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM providers
     WHERE ($1::text IS NULL OR name ILIKE $1)
     ORDER BY name`,
    [input.provider?.trim() ? `%${input.provider.trim()}%` : null],
  );
  if (providers.rowCount === 0) return [];

  const rangeStart = zonedTimeToUtc(fromKey, "00:00", tz);
  const rangeEnd = zonedTimeToUtc(addDays(toKey, 1), "00:00", tz);
  const booked = await db.query<{ provider_id: string; starts_at: Date }>(
    `SELECT provider_id, starts_at FROM appointments
     WHERE status IN ('booked','confirmed') AND starts_at >= $1 AND starts_at < $2`,
    [rangeStart, rangeEnd],
  );
  const taken = new Set(
    booked.rows.map((row) => `${row.provider_id}|${row.starts_at.toISOString()}`),
  );

  const earliest = now.getTime() + 15 * 60_000;
  const slots: Slot[] = [];
  for (const date of generateSlotTimes(fromKey, toKey, tz)) {
    if (date.getTime() < earliest) continue;
    if (input.timeOfDay) {
      const hour = clinicParts(date, tz).hour;
      if (input.timeOfDay === "morning" && hour >= 12) continue;
      if (input.timeOfDay === "afternoon" && hour < 12) continue;
    }
    for (const provider of providers.rows) {
      if (taken.has(`${provider.id}|${date.toISOString()}`)) continue;
      slots.push({
        providerId: provider.id,
        providerName: provider.name,
        startsAt: date.toISOString(),
        label: `${labelSlot(date, tz)} with ${provider.name}`,
      });
    }
  }
  return diversify(slots, 4);
}

/**
 * Return a spread of times instead of eight copies of 9:00 a.m. from different
 * providers. One slot per distinct time first, then extra providers as room
 * allows.
 */
function diversify(slots: Slot[], limit: number): Slot[] {
  const sorted = [...slots].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const byTime = new Map<string, Slot[]>();
  for (const slot of sorted) {
    const group = byTime.get(slot.startsAt);
    if (group) group.push(slot);
    else byTime.set(slot.startsAt, [slot]);
  }

  const out: Slot[] = [];
  for (const group of byTime.values()) {
    if (out.length >= limit) break;
    const first = group[0];
    if (first) out.push(first);
  }
  for (const group of byTime.values()) {
    for (let i = 1; i < group.length && out.length < limit; i++) {
      const slot = group[i];
      if (slot) out.push(slot);
    }
  }
  return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}
