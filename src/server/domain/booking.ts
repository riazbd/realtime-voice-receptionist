import { randomBytes, createHash } from "node:crypto";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/pool.js";
import type { Guardrails } from "./guardrails.js";
import { getAvailability, isValidSlotTime, labelSlot } from "./slots.js";
import { addDays, clinicParts, formatClinicDateTime } from "./time.js";

export interface BookingInput {
  patientName: string;
  phone: string;
  startsAt: string;
  reason: string;
  providerId?: string;
}

export interface NormalizedBooking {
  patientName: string;
  phone: string;
  startsAt: Date;
  reason: string;
  providerId?: string;
}

export type BookingOutcome =
  | { status: "needs_confirmation"; token: string; readback: string; expiresAt: string }
  | { status: "booked"; appointmentId: string; startsAt: string; label: string; providerName: string }
  | { status: "slot_unavailable"; alternatives: string[] }
  | { status: "error"; error: string; message: string };

export function normalizePhone(raw: string): string | null {
  let digits = (raw ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length < 10 || digits.length > 15) return null;
  return `+${digits}`;
}

export function normalizeName(raw: string): string | null {
  const name = (raw ?? "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) return null;
  return name;
}

export function parseStartsAt(raw: string, config: AppConfig): Date | null {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  if (!isValidSlotTime(date, config.clinicTz)) return null;
  const now = Date.now();
  if (date.getTime() < now + 5 * 60_000) return null;
  if (date.getTime() > now + 14 * 24 * 60 * 60_000) return null;
  return date;
}

export async function alternatives(db: Database, config: AppConfig, from: Date): Promise<string[]> {
  const day = clinicParts(from, config.clinicTz).dateKey;
  const slots = await getAvailability(db, config, { from: day, to: addDays(day, 7) });
  return slots.map((slot) => `${slot.label} (${slot.startsAt})`).slice(0, 3);
}

export async function beginBooking(
  db: Database,
  config: AppConfig,
  input: BookingInput,
  callId: string,
): Promise<BookingOutcome> {
  const patientName = normalizeName(input.patientName);
  const phone = normalizePhone(input.phone);
  const startsAt = parseStartsAt(input.startsAt, config);
  const reason = (input.reason ?? "").trim().slice(0, 120);
  if (!patientName) {
    return { status: "error", error: "invalid_name", message: "Ask for the caller's full name." };
  }
  if (!phone) {
    return {
      status: "error",
      error: "invalid_phone",
      message: "Ask for a 10-digit phone number, for example 555 010 0100.",
    };
  }
  if (!startsAt) {
    return {
      status: "error",
      error: "invalid_time",
      message:
        "That was not one of the offered times. Use a startsAt value from check_availability. If unsure which time the caller chose, ask in plain words which of the times you offered they'd like. Never mention formats or systems.",
    };
  }
  if (!reason) {
    return { status: "error", error: "invalid_reason", message: "Ask what the appointment is for." };
  }

  const providers = await db.query<{ id: string; name: string }>(
    input.providerId
      ? "SELECT id, name FROM providers WHERE id = $1"
      : "SELECT id, name FROM providers ORDER BY name",
    input.providerId ? [input.providerId] : [],
  );
  let chosen: { id: string; name: string } | undefined;
  for (const provider of providers.rows) {
    const clash = await db.query(
      `SELECT 1 FROM appointments
       WHERE provider_id = $1 AND starts_at = $2 AND status IN ('booked','confirmed')`,
      [provider.id, startsAt],
    );
    if (clash.rowCount === 0) {
      chosen = provider;
      break;
    }
  }
  if (!chosen) {
    return { status: "slot_unavailable", alternatives: await alternatives(db, config, startsAt) };
  }

  const token = randomBytes(8).toString("hex");
  const payload = {
    patientName,
    phone,
    startsAt: startsAt.toISOString(),
    reason,
    providerId: chosen.id,
  };
  await db.query(
    `INSERT INTO confirmation_tokens (token, call_id, tool, payload, expires_at)
     VALUES ($1, $2, 'book_appointment', $3, now() + interval '2 minutes')`,
    [token, callId, payload],
  );

  return {
    status: "needs_confirmation",
    token,
    readback: `${patientName}, ${formatClinicDateTime(startsAt, config.clinicTz)} with ${chosen.name}`,
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  };
}

export interface ConfirmContext {
  callId: string;
  token: string | undefined;
  guardrails: Guardrails;
  idempotencyKey: string;
}

export async function completeBooking(
  db: Database,
  config: AppConfig,
  input: BookingInput,
  ctx: ConfirmContext,
): Promise<BookingOutcome> {
  const patientName = normalizeName(input.patientName);
  const phone = normalizePhone(input.phone);
  const startsAt = parseStartsAt(input.startsAt, config);
  const reason = (input.reason ?? "").trim().slice(0, 120);
  if (!patientName || !phone || !startsAt || !reason) {
    return { status: "error", error: "invalid_details", message: "Invalid booking details." };
  }
  if (!ctx.guardrails.isAffirmative()) {
    return {
      status: "error",
      error: "not_confirmed",
      message: "The caller has not clearly confirmed yet. Read back name, date and time, then ask.",
    };
  }
  if (!ctx.token) {
    return {
      status: "error",
      error: "confirmation_required",
      message: "Call book_appointment without a token first, read the readback, then call again with the token.",
    };
  }

  const payload = {
    patientName,
    phone,
    startsAt: startsAt.toISOString(),
    reason,
    providerId: input.providerId,
  };
  const hash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const prior = await db.query<{ request_hash: string; response: any }>(
    "SELECT request_hash, response FROM idempotency_keys WHERE key = $1",
    [ctx.idempotencyKey],
  );
  if (prior.rowCount && prior.rows[0]) {
    if (prior.rows[0].request_hash !== hash) {
      return { status: "error", error: "idempotency_conflict", message: "Conflicting retry payload." };
    }
    const response = prior.rows[0].response as BookingOutcome;
    if (response && response.status === "booked") return response;
  }

  try {
    return await db.tx(async (client) => {
      const tokenRow = await client.query<{ payload: any }>(
        `SELECT payload FROM confirmation_tokens
         WHERE token = $1 AND call_id = $2 AND tool = 'book_appointment'
           AND used = false AND expires_at > now()
         FOR UPDATE`,
        [ctx.token, ctx.callId],
      );
      if (!tokenRow.rowCount || !tokenRow.rows[0]) {
        return {
          status: "error",
          error: "confirmation_expired",
          message: "Confirmation expired. Read back the details and ask again.",
        };
      }
      const bound = tokenRow.rows[0].payload;
      if (
        bound.patientName !== patientName ||
        bound.phone !== phone ||
        bound.startsAt !== payload.startsAt ||
        bound.reason !== reason
      ) {
        return {
          status: "error",
          error: "details_changed",
          message: "Details changed since the readback. Confirm the new details first.",
        };
      }

      await client.query("UPDATE confirmation_tokens SET used = true WHERE token = $1", [ctx.token]);
      await client.query(
        `INSERT INTO patients (name, phone) VALUES ($1, $2)
         ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name`,
        [patientName, phone],
      );
      const inserted = await client.query<{ id: string; starts_at: Date }>(
        `INSERT INTO appointments
           (provider_id, patient_name, patient_phone, starts_at, reason, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING id, starts_at`,
        [bound.providerId, patientName, phone, startsAt, reason, ctx.idempotencyKey],
      );
      const provider = await client.query<{ name: string }>(
        "SELECT name FROM providers WHERE id = $1",
        [bound.providerId],
      );
      const providerName = provider.rows[0]?.name ?? "the clinic";
      const row = inserted.rows[0];
      const when = row?.starts_at ?? startsAt;
      const response: BookingOutcome = {
        status: "booked",
        appointmentId: row?.id ?? "existing",
        startsAt: when.toISOString(),
        label: `${formatClinicDateTime(when, config.clinicTz)} with ${providerName}`,
        providerName,
      };
      await client.query(
        `INSERT INTO idempotency_keys (key, tool, request_hash, response)
         VALUES ($1, 'book_appointment', $2, $3)
         ON CONFLICT (key) DO UPDATE SET response = EXCLUDED.response`,
        [ctx.idempotencyKey, hash, response],
      );
      return response;
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "23P01" || code === "23505") {
      return { status: "slot_unavailable", alternatives: await alternatives(db, config, startsAt) };
    }
    throw error;
  }
}


