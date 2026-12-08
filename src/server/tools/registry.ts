import type { AppConfig } from "../config.js";
import type { Database } from "../db/pool.js";
import type { Logger } from "../logger.js";
import type { ToolCall, ToolContext, ToolExecutor, ToolResult } from "./executor.js";
import { beginBooking, completeBooking, normalizePhone, type BookingInput, type BookingOutcome } from "../domain/booking.js";
import { beginReschedule, completeReschedule, type RescheduleInput } from "../domain/reschedule.js";
import { getAvailability } from "../domain/slots.js";
import { detectClockTime, detectClockTimes, detectOrdinal, detectTimeOfDay, nextOpenDate, resolveDateHint, type ClockTime } from "../domain/dates.js";
import { addDays, clinicParts, formatClinicDate, formatClinicDateTime, zonedTimeToUtc } from "../domain/time.js";
import type { SmsSender } from "../providers/telephony/types.js";

const TOOL_TIMEOUT_MS = 5_000;

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return "***";
  return `***-${digits.slice(-4)}`;
}

function ok(data: unknown): ToolResult {
  return { ok: true, data };
}

function fail(error: string, message: string, extra?: unknown): ToolResult {
  return { ok: false, error, message, data: extra };
}

function str(args: unknown, key: string): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timeOfDayArg(args: unknown): "morning" | "afternoon" | undefined {
  const value = str(args, "timeOfDay")?.toLowerCase();
  return value === "morning" || value === "afternoon" ? value : undefined;
}

export class ToolRegistry implements ToolExecutor {
  /**
   * Per-call memory of the last real availability result and the clock time the
   * caller actually said. The model's `startsAt` is only trusted when it points
   * at one of these slots; otherwise the server resolves the slot from the
   * caller's words (it once sent a 2024 date on a 2026 call).
   */
  private callMemory = new Map<
    string,
    { slots: Array<{ startsAt: string; label: string }>; dateKey: string | null; time: ClockTime | null }
  >();
  /**
   * The exact time each confirmation token was read back for. When the caller
   * says "yes", that is the time they agreed to, even if the model's second
   * call carries a garbled timestamp (seen: a UTC "Z" time on the confirm).
   */
  private readbackTimes = new Map<string, string>();

  constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly sms?: SmsSender | null,
  ) {}

  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("tool_timeout")), TOOL_TIMEOUT_MS);
      });
      const result = await Promise.race([this.dispatch(call, ctx), timeout]);
      if (!result.ok) ctx.guardrails.noteFailure();
      else ctx.guardrails.noteSuccess();
      this.logger.info("tool call", {
        callId: ctx.callId,
        tool: call.name,
        ok: result.ok,
        error: result.error,
      });
      return result;
    } catch (error) {
      ctx.guardrails.noteFailure();
      const timedOut = error instanceof Error && error.message === "tool_timeout";
      this.logger.warn("tool failed", {
        callId: ctx.callId,
        tool: call.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return fail(
        timedOut ? "timeout" : "tool_error",
        timedOut ? "The clinic system is slow right now. Apologize and offer to try again or a human." : "The clinic system had a problem.",
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async dispatch(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    switch (call.name) {
      case "check_availability":
        return this.checkAvailability(call.args, ctx);
      case "book_appointment":
        return this.book(call, ctx);
      case "reschedule":
        return this.reschedule(call, ctx);
      case "lookup_customer":
        return this.lookup(call.args);
      case "take_message":
        return this.takeMessage(call.args, ctx);
      case "transfer_to_human":
        return this.transfer(call.args, ctx);
      case "send_sms":
        return this.sendSms(call.args, ctx);
      case "end_call":
        ctx.guardrails.ending = true;
        return ok({ ending: true, instruction: "Say one short, warm goodbye and nothing else." });
      default:
        return fail("unknown_tool", `No tool named ${call.name}.`);
    }
  }

  private remember(
    callId: string,
    slots: Array<{ startsAt: string; label: string }>,
    dateKey: string | null,
    time: ClockTime | null,
  ): void {
    if (this.callMemory.size > 200) {
      const oldest = this.callMemory.keys().next().value;
      if (oldest) this.callMemory.delete(oldest);
    }
    this.callMemory.set(callId, { slots, dateKey, time });
  }

  private resolveStartsAt(args: unknown, ctx: ToolContext): string | undefined {
    const modelStartsAt = str(args, "startsAt");
    const mem = this.callMemory.get(ctx.callId);
    if (!mem || mem.slots.length === 0) return modelStartsAt;

    const spoken = ctx.guardrails.lastUserText;
    const when = str(args, "when");
    const sameInstant = (a: string, b: string) => {
      const da = new Date(a);
      const db = new Date(b);
      return !Number.isNaN(da.getTime()) && da.getTime() === db.getTime();
    };
    if (modelStartsAt && mem.slots.some((slot) => sameInstant(slot.startsAt, modelStartsAt))) {
      return modelStartsAt;
    }
    // A timestamp without an offset is the clinic's wall-clock time, not UTC or the server's zone.
    const wall = modelStartsAt?.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/);
    if (wall) {
      const match = mem.slots.find((slot) => {
        const parts = clinicParts(new Date(slot.startsAt), this.config.clinicTz);
        return parts.dateKey === wall[1] && parts.hour === Number(wall[2]) && parts.minute === Number(wall[3]);
      });
      if (match) return match.startsAt;
    }

    const dateKey = resolveDateHint(when ?? spoken, this.config.clinicTz)?.from ?? mem.dateKey;
    const time = detectClockTime(spoken) ?? detectClockTime(when) ?? mem.time;
    if (dateKey && time) {
      const match = mem.slots.find((slot) => {
        const parts = clinicParts(new Date(slot.startsAt), this.config.clinicTz);
        return parts.dateKey === dateKey && parts.hour === time.hour && parts.minute === time.minute;
      });
      if (match) return match.startsAt;
    }

    // "The first one" / "the last one": count through the times Riley actually listed.
    const ordinal = detectOrdinal(spoken) ?? detectOrdinal(when);
    if (ordinal !== null) {
      const offered = this.offeredInOrder(mem.slots, ctx.guardrails.lastAssistantText, mem.dateKey);
      const pick = ordinal === "last" ? offered.at(-1) : offered[ordinal];
      if (pick) return pick.startsAt;
    }

    // If only one slot was ever offered, "yes" can only mean that slot.
    if (mem.slots.length === 1) return mem.slots[0]?.startsAt;
    return modelStartsAt;
  }

  /** The remembered slots in the order Riley read them out; the first three if she named none. */
  private offeredInOrder(
    slots: Array<{ startsAt: string; label: string }>,
    said: string,
    dateKey: string | null,
  ): Array<{ startsAt: string; label: string }> {
    const tz = this.config.clinicTz;
    const picked: Array<{ startsAt: string; label: string }> = [];
    for (const time of detectClockTimes(said)) {
      const slot = slots.find((s) => {
        const p = clinicParts(new Date(s.startsAt), tz);
        return p.hour === time.hour && p.minute === time.minute && (!dateKey || p.dateKey === dateKey) && !picked.includes(s);
      });
      if (slot) picked.push(slot);
    }
    return picked.length ? picked : slots.slice(0, 3);
  }

  private async checkAvailability(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const spoken = ctx.guardrails.lastUserText;
    // Prefer the caller's own words (or the model's `when`) over any from/to the
    // model calculated. The model is unreliable at date arithmetic.
    const hint = resolveDateHint(str(args, "when") ?? spoken, this.config.clinicTz);
    const today = clinicParts(new Date(), this.config.clinicTz).dateKey;
    const from = hint?.from ?? str(args, "from") ?? today;
    const to = hint?.to ?? str(args, "to") ?? addDays(today, 7);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return fail("invalid_arguments", "Need `when` (the caller's date words) or from/to dates as YYYY-MM-DD.");
    }

    const timeOfDay = timeOfDayArg(args) ?? detectTimeOfDay(spoken) ?? undefined;
    const spokenTime = detectClockTime(spoken) ?? detectClockTime(str(args, "when"));
    const slots = await getAvailability(this.db, this.config, {
      from,
      to,
      provider: str(args, "provider"),
      timeOfDay,
    });
    const resolvedFor = hint?.label ?? `${from} to ${to}`;

    const shape = (list: typeof slots) =>
      list.map((slot) => ({ label: slot.label, startsAt: slot.startsAt, provider: slot.providerName }));

    if (slots.length === 0 && hint?.closed) {
      // One round-trip for a closed day: include the next open weekday's real
      // slots so the model can apologize once and offer them immediately.
      const nextKey = nextOpenDate(hint.from, this.config.clinicTz);
      const nextLabel = formatClinicDate(
        zonedTimeToUtc(nextKey, "12:00", this.config.clinicTz),
        this.config.clinicTz,
      );
      const nextSlots = await getAvailability(this.db, this.config, {
        from: nextKey,
        to: nextKey,
        provider: str(args, "provider"),
        timeOfDay,
      });
      const shapedNext = shape(nextSlots);
      this.remember(ctx.callId, shapedNext, nextKey, spokenTime);
      return ok({
        resolvedFor,
        closed: true,
        message: `Closed on ${resolvedFor}. The next open day is ${nextLabel}.`,
        nextOpen: nextSlots.length
          ? {
              resolvedFor: nextLabel,
              timeOfDay: timeOfDay ?? null,
              count: nextSlots.length,
              slots: shape(nextSlots),
              message: "Offer at most three of these times, then ask which works.",
            }
          : {
              resolvedFor: nextLabel,
              slots: [],
              message: `No open slots on ${nextLabel} either. Offer another day.`,
            },
      });
    }

    if (slots.length === 0) {
      return ok({
        resolvedFor,
        timeOfDay: timeOfDay ?? null,
        slots: [],
        message: `No open ${timeOfDay ?? ""} slots for ${resolvedFor}. Offer another time or day; do not invent times.`,
      });
    }

    const shaped = shape(slots);
    this.remember(ctx.callId, shaped, hint?.from ?? null, spokenTime);
    return ok({
      resolvedFor,
      timeOfDay: timeOfDay ?? null,
      count: slots.length,
      slots: shaped,
      message: "Offer at most three of these times, then ask which works.",
    });
  }

  private async book(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const patientName = str(call.args, "patientName");
    const phone = str(call.args, "phone");
    const token = str(call.args, "confirmationToken");
    let startsAt = this.resolveStartsAt(call.args, ctx);
    const readback = token ? this.readbackTimes.get(token) : undefined;
    if (readback && !(startsAt && this.isOffered(ctx.callId, startsAt))) startsAt = readback;
    const reason = str(call.args, "reason");
    if (!patientName || !phone || !startsAt || !reason) {
      return fail("invalid_arguments", "Need patientName, phone, startsAt (ISO 8601) and reason.");
    }
    const input: BookingInput = {
      patientName,
      phone,
      startsAt,
      reason,
      providerId: str(call.args, "providerId"),
    };
    const outcome = token
      ? await completeBooking(this.db, this.config, input, {
          callId: ctx.callId,
          token,
          guardrails: ctx.guardrails,
          idempotencyKey: `${ctx.callId}:${ctx.toolCallId}`,
        })
      : await beginBooking(this.db, this.config, input, ctx.callId);
    if (outcome.status === "needs_confirmation") {
      if (this.readbackTimes.size > 200) this.readbackTimes.delete(this.readbackTimes.keys().next().value!);
      this.readbackTimes.set(outcome.token, startsAt);
    }
    return this.mapBooking(outcome);
  }

  /** True when `startsAt` is one of the real slots found earlier on this call. */
  private isOffered(callId: string, startsAt: string): boolean {
    const at = new Date(startsAt).getTime();
    return this.callMemory.get(callId)?.slots.some((slot) => new Date(slot.startsAt).getTime() === at) ?? false;
  }

  private mapBooking(outcome: BookingOutcome): ToolResult {
    if (outcome.status === "booked") {
      return ok({
        booked: true,
        appointmentId: outcome.appointmentId,
        when: outcome.label,
        provider: outcome.providerName,
        instruction: "Tell the caller it is confirmed, then offer a text confirmation.",
      });
    }
    if (outcome.status === "needs_confirmation") {
      return ok({
        needs_confirmation: true,
        token: outcome.token,
        readback: outcome.readback,
        instruction: "Read the name, date and time back, ask for a clear yes, then call book_appointment again with this token.",
      });
    }
    if (outcome.status === "slot_unavailable") {
      return fail("slot_unavailable", "That slot is not available. Offer these real alternatives only.", {
        alternatives: outcome.alternatives,
      });
    }
    return fail(outcome.error, outcome.message);
  }

  private async reschedule(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
    const newStartsAt = str(call.args, "newStartsAt");
    if (!newStartsAt) {
      return fail("invalid_arguments", "Need newStartsAt (ISO 8601).");
    }
    const input: RescheduleInput = {
      phone: str(call.args, "phone") ?? "",
      appointmentId: str(call.args, "appointmentId"),
      newStartsAt,
    };
    const token = str(call.args, "confirmationToken");
    const outcome = token
      ? await completeReschedule(this.db, this.config, input, {
          callId: ctx.callId,
          token,
          guardrails: ctx.guardrails,
        })
      : await beginReschedule(this.db, this.config, input, ctx.callId);

    if (outcome.status === "needs_confirmation") {
      return ok({
        needs_confirmation: true,
        token: outcome.token,
        appointmentId: outcome.appointmentId,
        readback: outcome.readback,
        instruction: "Read the new time back, get a clear yes, then call reschedule with the token.",
      });
    }
    if (outcome.status === "rescheduled") {
      return ok({ rescheduled: true, appointmentId: outcome.appointmentId, when: outcome.label });
    }
    if (outcome.status === "slot_unavailable") {
      return fail("slot_unavailable", "That new slot is taken. Offer these real alternatives only.", {
        alternatives: outcome.alternatives,
      });
    }
    return fail(outcome.error, outcome.message);
  }

  private async lookup(args: unknown): Promise<ToolResult> {
    const raw = str(args, "phone");
    const phone = raw ? normalizePhone(raw) : null;
    if (!phone) return fail("invalid_arguments", "Need a valid phone number.");
    const patient = await this.db.query<{ id: string; name: string; phone: string; notes: string | null }>(
      "SELECT id, name, phone, notes FROM patients WHERE phone = $1",
      [phone],
    );
    if (!patient.rowCount) {
      return ok({ found: false, message: "No patient record. Ask for their full name and use that." });
    }
    const appointments = await this.db.query<{
      id: string;
      starts_at: Date;
      reason: string;
      provider_name: string;
    }>(
      `SELECT a.id, a.starts_at, a.reason, p.name AS provider_name
       FROM appointments a JOIN providers p ON p.id = a.provider_id
       WHERE a.patient_phone = $1 AND a.status IN ('booked','confirmed') AND a.starts_at > now()
       ORDER BY a.starts_at`,
      [phone],
    );
    return ok({
      found: true,
      patient: patient.rows[0],
      appointments: appointments.rows.map((row) => ({
        id: row.id,
        startsAt: row.starts_at.toISOString(),
        label: `${formatClinicDateTime(row.starts_at, this.config.clinicTz)} with ${row.provider_name}`,
        reason: row.reason,
      })),
    });
  }

  private async takeMessage(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const name = str(args, "name");
    const rawPhone = str(args, "phone");
    const message = str(args, "message");
    const phone = rawPhone ? normalizePhone(rawPhone) : null;
    if (!name || !phone || !message) {
      return fail("invalid_arguments", "Need name, phone and message.");
    }
    await this.db.query(
      "INSERT INTO messages_inbox (call_id, name, phone, message) VALUES ($1, $2, $3, $4)",
      [ctx.callId, name, phone, message.slice(0, 500)],
    );
    return ok({ taken: true, instruction: "Confirm you will pass the message to the front desk." });
  }

  private async transfer(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const reason = str(args, "reason") ?? "caller requested a person";
    try {
      await this.db.query("UPDATE calls SET outcome = 'transferred' WHERE id = $1", [ctx.callId]);
    } catch (error) {
      this.logger.warn("could not mark transfer", { callId: ctx.callId, error: String(error) });
    }
    ctx.guardrails.transferred = true;
    return ok({
      transferred: true,
      reason,
      instruction: "Tell the caller you are connecting them to the front desk now, then stop talking.",
    });
  }

  private async sendSms(args: unknown, ctx: ToolContext): Promise<ToolResult> {
    const rawPhone = str(args, "phone");
    const message = str(args, "message");
    const phone = rawPhone ? normalizePhone(rawPhone) : null;
    if (!phone || !message) return fail("invalid_arguments", "Need phone and message.");

    const body = message.slice(0, 320);
    let status = "queued_mock";
    if (this.sms) {
      try {
        await this.sms.send({ to: phone, body });
        status = `sent_${this.sms.name}`;
        this.logger.info("sms dispatched", { callId: ctx.callId, via: this.sms.name, to: maskPhone(phone) });
      } catch (error) {
        this.logger.warn("sms failed, kept in outbox", {
          callId: ctx.callId,
          via: this.sms.name,
          to: maskPhone(phone),
          error: error instanceof Error ? error.message : String(error),
        });
        status = `failed_${this.sms.name}`;
      }
    }

    await this.db.query(
      "INSERT INTO sms_outbox (call_id, phone, message, status) VALUES ($1, $2, $3, $4)",
      [ctx.callId, phone, body, status],
    );
    if (status.startsWith("failed_")) {
      return fail("sms_failed", "The text could not be sent. Apologize briefly and say the front desk will follow up.");
    }
    return ok({
      queued: true,
      delivery: status,
      instruction: "Tell the caller the confirmation text is on its way.",
    });
  }
}
