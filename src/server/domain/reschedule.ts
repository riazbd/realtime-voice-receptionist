import { randomBytes } from "node:crypto";
import type { AppConfig } from "../config.js";
import type { Database } from "../db/pool.js";
import type { Guardrails } from "./guardrails.js";
import { alternatives } from "./booking.js";
import { normalizePhone, parseStartsAt } from "./booking.js";
import { formatClinicDateTime } from "./time.js";

export type RescheduleOutcome =
  | { status: "needs_confirmation"; token: string; appointmentId: string; readback: string }
  | { status: "rescheduled"; appointmentId: string; label: string }
  | { status: "slot_unavailable"; alternatives: string[] }
  | { status: "error"; error: string; message: string };

export interface RescheduleInput {
  phone: string;
  appointmentId?: string;
  newStartsAt: string;
}

interface AppointmentRow {
  id: string;
  starts_at: Date;
  provider_id: string;
  provider_name: string;
}

async function findAppointment(
  db: Database,
  phone: string | null,
  appointmentId: string | undefined,
): Promise<AppointmentRow | null> {
  if (appointmentId) {
    const byId = await db.query<AppointmentRow>(
      `SELECT a.id, a.starts_at, a.provider_id, p.name AS provider_name
       FROM appointments a JOIN providers p ON p.id = a.provider_id
       WHERE a.id = $1::uuid AND a.status IN ('booked','confirmed')
       LIMIT 1`,
      [appointmentId],
    );
    return byId.rows[0] ?? null;
  }
  if (!phone) return null;
  const byPhone = await db.query<AppointmentRow>(
    `SELECT a.id, a.starts_at, a.provider_id, p.name AS provider_name
     FROM appointments a JOIN providers p ON p.id = a.provider_id
     WHERE a.patient_phone = $1 AND a.status IN ('booked','confirmed')
     ORDER BY a.starts_at
     LIMIT 1`,
    [phone],
  );
  return byPhone.rows[0] ?? null;
}

export async function beginReschedule(
  db: Database,
  config: AppConfig,
  input: RescheduleInput,
  callId: string,
): Promise<RescheduleOutcome> {
  const phone = normalizePhone(input.phone ?? "");
  const newStartsAt = parseStartsAt(input.newStartsAt, config);
  if ((!phone && !input.appointmentId) || !newStartsAt) {
    return { status: "error", error: "invalid_details", message: "Need the caller's phone or appointment id and a valid clinic slot." };
  }
  const appointment = await findAppointment(db, phone, input.appointmentId);
  if (!appointment) {
    return { status: "error", error: "not_found", message: "No upcoming appointment matched that phone number." };
  }
  const clash = await db.query(
    `SELECT 1 FROM appointments
     WHERE provider_id = $1 AND starts_at = $2 AND status IN ('booked','confirmed') AND id <> $3`,
    [appointment.provider_id, newStartsAt, appointment.id],
  );
  if (clash.rowCount) {
    return { status: "slot_unavailable", alternatives: await alternatives(db, config, newStartsAt) };
  }

  const token = randomBytes(8).toString("hex");
  await db.query(
    `INSERT INTO confirmation_tokens (token, call_id, tool, payload, expires_at)
     VALUES ($1, $2, 'reschedule', $3, now() + interval '2 minutes')`,
    [token, callId, { appointmentId: appointment.id, newStartsAt: newStartsAt.toISOString() }],
  );
  return {
    status: "needs_confirmation",
    token,
    appointmentId: appointment.id,
    readback: `${formatClinicDateTime(newStartsAt, config.clinicTz)} with ${appointment.provider_name}`,
  };
}

export interface RescheduleConfirmContext {
  callId: string;
  token: string | undefined;
  guardrails: Guardrails;
}

export async function completeReschedule(
  db: Database,
  config: AppConfig,
  input: RescheduleInput,
  ctx: RescheduleConfirmContext,
): Promise<RescheduleOutcome> {
  const newStartsAt = parseStartsAt(input.newStartsAt, config);
  if (!newStartsAt) {
    return { status: "error", error: "invalid_details", message: "Invalid new slot." };
  }
  if (!ctx.guardrails.isAffirmative()) {
    return { status: "error", error: "not_confirmed", message: "Ask the caller to confirm the new time first." };
  }
  if (!ctx.token) {
    return { status: "error", error: "confirmation_required", message: "Call reschedule without a token first." };
  }

  try {
    return await db.tx(async (client) => {
      const tokenRow = await client.query<{ payload: any }>(
        `SELECT payload FROM confirmation_tokens
         WHERE token = $1 AND call_id = $2 AND tool = 'reschedule'
           AND used = false AND expires_at > now()
         FOR UPDATE`,
        [ctx.token, ctx.callId],
      );
      const bound = tokenRow.rows[0]?.payload;
      if (!tokenRow.rowCount || !bound) {
        return { status: "error", error: "confirmation_expired", message: "Confirmation expired." };
      }
      if (bound.newStartsAt !== newStartsAt.toISOString()) {
        return { status: "error", error: "details_changed", message: "The new time changed; confirm again." };
      }
      const updated = await client.query<{ id: string }>(
        `UPDATE appointments SET starts_at = $1, updated_at = now()
         WHERE id = $2 AND status IN ('booked','confirmed') RETURNING id`,
        [newStartsAt, bound.appointmentId],
      );
      if (!updated.rowCount) {
        return { status: "error", error: "not_found", message: "That appointment no longer exists." };
      }
      await client.query("UPDATE confirmation_tokens SET used = true WHERE token = $1", [ctx.token]);
      const provider = await client.query<{ name: string }>(
        `SELECT p.name FROM appointments a JOIN providers p ON p.id = a.provider_id WHERE a.id = $1`,
        [bound.appointmentId],
      );
      return {
        status: "rescheduled",
        appointmentId: bound.appointmentId,
        label: `${formatClinicDateTime(newStartsAt, config.clinicTz)} with ${provider.rows[0]?.name ?? "the clinic"}`,
      };
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "23P01" || code === "23505") {
      return { status: "slot_unavailable", alternatives: await alternatives(db, config, newStartsAt) };
    }
    throw error;
  }
}
