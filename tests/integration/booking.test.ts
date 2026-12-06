import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/server/logger.js";
import { createDatabase as createDb, type Database } from "../../src/server/db/pool.js";
import type { AppConfig } from "../../src/server/config.js";
import { Guardrails } from "../../src/server/domain/guardrails";
import { beginBooking, completeBooking, type BookingOutcome } from "../../src/server/domain/booking";
import { beginReschedule, completeReschedule, type RescheduleOutcome } from "../../src/server/domain/reschedule";
import { getAvailability } from "../../src/server/domain/slots";
import { addDays, zonedTimeToUtc } from "../../src/server/domain/time";
import { ToolRegistry } from "../../src/server/tools/registry";
import { randomUUID } from "node:crypto";

const URL = process.env.DATABASE_URL ?? "postgres://reception:reception@localhost:5433/reception";
let db: Database;
const cfg: AppConfig = { clinicTz: "America/New_York" } as AppConfig;

/** Narrows a booking/reschedule outcome to the needs_confirmation variant. */
type NeedsConfirm = { status: "needs_confirmation"; token: string; readback: string; appointmentId?: string };
type BookedOutcome = Extract<BookingOutcome, { status: "booked" }>;
type RescheduledOutcome = Extract<RescheduleOutcome, { status: "rescheduled" }>;
function confirmOutcome(
  o: { status: string; token?: string; readback?: string },
): NeedsConfirm {
  if (o.status !== "needs_confirmation") throw new Error(`expected needs_confirmation, got ${o.status}`);
  return o as NeedsConfirm;
}

async function countAppointments(): Promise<number> {
  const r = await db.query<{ c: string }>("SELECT count(*)::text AS c FROM appointments");
  return Number(r.rows[0]?.c ?? "0");
}

/** Next Friday in clinic time, always at least a day away, so the suite never
 * depends on the wall clock when it runs. */
function nextFriday(): { key: string } {
  const now = new Date();
  const et = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const d = new Date(Date.UTC(et.getFullYear(), et.getMonth(), et.getDate()));
  let delta = (5 - d.getUTCDay() + 7) % 7;
  if (delta === 0) delta = 7;
  d.setUTCDate(d.getUTCDate() + delta);
  return { key: d.toISOString().slice(0, 10) };
}

function etSlot(hhmm: string): string {
  return zonedTimeToUtc(nextFriday().key, hhmm, "America/New_York").toISOString();
}

describe("booking tools against real PostgreSQL", () => {
  beforeAll(async () => {
    db = await createDb(URL, createLogger("error", "db-test"));
    const before = await countAppointments();
    console.log(`seeded appointments present: ${before}`);
  });

  beforeEach(async () => {
    await db.query("DELETE FROM idempotency_keys");
    await db.query("DELETE FROM confirmation_tokens");
    await db.query(
      "DELETE FROM appointments WHERE patient_phone NOT IN ('+15550142','+15550177','+15550199')",
    );
  });

  afterEach(async () => {
    await db.query("DELETE FROM idempotency_keys");
    await db.query("DELETE FROM confirmation_tokens WHERE created_at < now() - interval '1 minute'");
    await db.query(
      "DELETE FROM appointments WHERE patient_phone NOT IN ('+15550142','+15550177','+15550199')",
    );
  });

  afterAll(async () => {
    await db.close();
  });

  it("check_availability returns only open weekday slots", async () => {
    const friday = nextFriday().key;
    const slots = await getAvailability(db, cfg, { from: friday, to: friday });
    expect(slots.length).toBeGreaterThan(0);
    for (const slot of slots) {
      expect(slot.startsAt).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(slot.label).toMatch(/ at /);
      expect(slot.label).toMatch(/ with /);
    }
  });

  it("returns no slots on a weekend", async () => {
    const sunday = addDays(nextFriday().key, 2);
    const slots = await getAvailability(db, cfg, { from: sunday, to: sunday });
    expect(slots.length).toBe(0);
  });

  it("books an appointment with a confirmation token", async () => {
    const startsAt = etSlot("10:00"); // Friday 10:00 ET
    const key = `call:book-${Date.now()}`;
    const begin = await beginBooking(
      db,
      cfg,
      { patientName: "Test User", phone: "+1555011111", startsAt, reason: "cleaning" },
      "call-book",
    );
    const nc = confirmOutcome(begin);
    expect(nc.status).toBe("needs_confirmation");
    expect(nc.readback).toContain("Test User");
    expect(nc.token).toMatch(/^[0-9a-f]{16}$/);

    const beforeTokens = await (
      await db.query<{ c: string }>("SELECT count(*)::text AS c FROM confirmation_tokens WHERE used = false")
    ).rows[0]?.c;

    const guardrails = new Guardrails();
    guardrails.noteUser("yes");
    const booked = await completeBooking(
      db,
      cfg,
      { patientName: "Test User", phone: "+1555011111", startsAt, reason: "cleaning" },
      { callId: "call-book", token: nc.token, guardrails, idempotencyKey: key },
    );
    expect(booked.status).toBe("booked");
    const b = booked as BookedOutcome;
    expect(b.appointmentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(b.providerName).toBeTruthy();
    expect(await countAppointments()).toBeGreaterThanOrEqual(1);
    const after = await db.query<{ c: string }>("SELECT count(*)::text AS c FROM confirmation_tokens WHERE used = false");
    expect(Number(after.rows[0]?.c ?? "0")).toBe(Number(beforeTokens ?? "0") - 1);
  });

  it("rejects a double booking via the unique slot index", async () => {
    const startsAt = etSlot("11:00");
    const begin = await beginBooking(
      db,
      cfg,
      { patientName: "Double Booker", phone: "+1555012222", startsAt, reason: "cleaning", providerId: "dr-chen" },
      "call-double",
    );
    const nc = confirmOutcome(begin);
    expect(nc.status).toBe("needs_confirmation");

    const g1 = new Guardrails();
    g1.noteUser("yes");
    const first = await completeBooking(
      db,
      cfg,
      { patientName: "Double Booker", phone: "+1555012222", startsAt, reason: "cleaning", providerId: "dr-chen" },
      { callId: "call-double", token: nc.token, guardrails: g1, idempotencyKey: `call:double-${Date.now()}` },
    );
    expect(first.status).toBe("booked");

    const begin2 = await beginBooking(
      db,
      cfg,
      { patientName: "Double Booker 2", phone: "+1555012333", startsAt, reason: "cleaning", providerId: "dr-chen" },
      "call-double2",
    );
    expect(begin2.status).toBe("slot_unavailable");
    const unavailable = begin2 as { status: "slot_unavailable"; alternatives: string[] };
    expect(unavailable.alternatives.length).toBeGreaterThan(0);
  });

  it("idempotency key prevents double booking on retry", async () => {
    const startsAt = etSlot("10:30");
    const key = `call:idem-${Date.now()}`;
    const input = { patientName: "Idem User", phone: "+1555013333", startsAt, reason: "cleaning" };
    const guardrails = new Guardrails();
    guardrails.noteUser("yes");

    const begin = await beginBooking(db, cfg, input, "call-idem");
    const nc = confirmOutcome(begin);
    expect(nc.status).toBe("needs_confirmation");

    const first = await completeBooking(db, cfg, input, {
      callId: "call-idem",
      token: nc.token,
      guardrails,
      idempotencyKey: key,
    });
    expect(first.status).toBe("booked");

    const second = await completeBooking(db, cfg, input, {
      callId: "call-idem",
      token: nc.token,
      guardrails,
      idempotencyKey: key,
    });
    expect(second.status).toBe("booked");
    const s = second as BookedOutcome;
    const f = first as BookedOutcome;
    expect(s.appointmentId).toBe(f.appointmentId);
  });

  it("refuses booking without affirmative confirmation", async () => {
    const startsAt = etSlot("11:30");
    const begin = await beginBooking(
      db,
      cfg,
      { patientName: "Nope User", phone: "+1555014444", startsAt, reason: "cleaning" },
      "call-nope",
    );
    const nc = confirmOutcome(begin);
    expect(nc.status).toBe("needs_confirmation");

    const guardrails = new Guardrails();
    guardrails.noteUser("maybe later, not today");
    const refused = await completeBooking(
      db,
      cfg,
      { patientName: "Nope User", phone: "+1555014444", startsAt, reason: "cleaning" },
      { callId: "call-nope", token: nc.token, guardrails, idempotencyKey: `call:nope-${Date.now()}` },
    );
    expect(refused.status).toBe("error");
    const err = refused as { status: "error"; error: string };
    expect(err.error).toBe("not_confirmed");
  });

  it("reschedules an existing appointment atomically", async () => {
    const startsAt = etSlot("12:00");
    const begin = await beginBooking(
      db,
      cfg,
      { patientName: "Reschedule User", phone: "+1555015555", startsAt, reason: "cleaning", providerId: "dr-patel" },
      "call-resched",
    );
    const nc = confirmOutcome(begin);
    expect(nc.status).toBe("needs_confirmation");

    const g1 = new Guardrails();
    g1.noteUser("yes");
    const booked = await completeBooking(
      db,
      cfg,
      { patientName: "Reschedule User", phone: "+1555015555", startsAt, reason: "cleaning", providerId: "dr-patel" },
      { callId: "call-resched", token: nc.token, guardrails: g1, idempotencyKey: `call:resched-${Date.now()}` },
    );
    expect(booked.status).toBe("booked");
    const b = booked as BookedOutcome;

    const later = etSlot("12:30");
    const begin2 = await beginReschedule(
      db,
      cfg,
      { phone: "+1555015555", newStartsAt: later },
      "call-resched",
    );
    const nc2 = confirmOutcome(begin2);
    expect(nc2.status).toBe("needs_confirmation");
    expect(nc2.appointmentId).toBe(b.appointmentId);

    const g2 = new Guardrails();
    g2.noteUser("yes");
    const done = await completeReschedule(
      db,
      cfg,
      { phone: "+1555015555", newStartsAt: later },
      { callId: "call-resched", token: nc2.token, guardrails: g2 },
    );
    expect(done.status).toBe("rescheduled");
    const d = done as RescheduledOutcome;
    expect(d.label).toContain("12:30");
  });

  it("rejects reschedule into an overlapping slot held by another patient", async () => {
    const mine = etSlot("13:00");
    const theirs = etSlot("13:30");
    const begin = await beginBooking(
      db,
      cfg,
      { patientName: "Resched Conflict", phone: "+1555016666", startsAt: mine, reason: "cleaning", providerId: "dr-chen" },
      "call-resched-conflict",
    );
    const nc = confirmOutcome(begin);
    expect(nc.status).toBe("needs_confirmation");
    const g = new Guardrails();
    g.noteUser("yes");
    const booked = await completeBooking(
      db,
      cfg,
      { patientName: "Resched Conflict", phone: "+1555016666", startsAt: mine, reason: "cleaning", providerId: "dr-chen" },
      { callId: "call-resched-conflict", token: nc.token, guardrails: g, idempotencyKey: `call:resched-conflict-${Date.now()}` },
    );
    expect(booked.status).toBe("booked");

    const beginTheirs = await beginBooking(
      db,
      cfg,
      { patientName: "Other Patient", phone: "+1555017777", startsAt: theirs, reason: "cleaning", providerId: "dr-chen" },
      "call-resched-theirs",
    );
    const ncT = confirmOutcome(beginTheirs);
    expect(ncT.status).toBe("needs_confirmation");
    const gT = new Guardrails();
    gT.noteUser("yes");
    await completeBooking(
      db,
      cfg,
      { patientName: "Other Patient", phone: "+1555017777", startsAt: theirs, reason: "cleaning", providerId: "dr-chen" },
      { callId: "call-resched-theirs", token: ncT.token, guardrails: gT, idempotencyKey: `call:resched-theirs-${Date.now()}` },
    );

    const result = await beginReschedule(
      db,
      cfg,
      { phone: "+1555016666", newStartsAt: theirs },
      "call-resched-conflict",
    );
    expect(result.status).toBe("slot_unavailable");
    const unavailable = result as { status: "slot_unavailable"; alternatives: string[] };
    expect(unavailable.alternatives.length).toBeGreaterThan(0);
  });

  it("books 'the second one' as the second time Riley read out, not the second row in the database", async () => {
    const tools = new ToolRegistry(db, { ...cfg, clinicTz: "America/New_York" } as AppConfig, createLogger("error", "tools-test"));
    const callId = randomUUID();
    await db.query("INSERT INTO calls (id, caller_number) VALUES ($1, $2)", [callId, "+15550100100"]);
    const guardrails = new Guardrails();
    const ctx = (toolCallId: string) => ({ callId, turnId: null, toolCallId, guardrails, callerNumber: undefined });

    guardrails.noteUser("Do you have anything Friday afternoon?");
    const avail = await tools.execute({ id: "a", name: "check_availability", args: { when: "Friday afternoon" } }, ctx("a"));
    const slots = (avail.data as { slots: Array<{ startsAt: string; label: string }> }).slots;
    expect(slots.length).toBeGreaterThan(3);

    // Riley lists three times, deliberately not in database order.
    const fmt = (iso: string) => new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
    const offered = [slots[2]!, slots[0]!, slots[3]!];
    guardrails.noteAssistant(`We have ${fmt(offered[0]!.startsAt)}, ${fmt(offered[1]!.startsAt)} or ${fmt(offered[2]!.startsAt)}. Which works?`);

    guardrails.noteUser("The second one works. I'm Pat Lee, 555 010 0177.");
    const begin = await tools.execute(
      // The model's own startsAt is wrong (a time it was never offered); the server must not trust it.
      { id: "b", name: "book_appointment", args: { patientName: "Pat Lee", phone: "+15550100177", reason: "cleaning", startsAt: "2031-01-01T09:00:00Z" } },
      ctx("b"),
    );
    expect(begin.ok).toBe(true);
    const timeOf = (label: string) => label.split(" at ")[1]!.split(" with ")[0]!;
    expect(String((begin.data as { readback: string }).readback)).toContain(timeOf(offered[1]!.label));

    guardrails.noteUser("the last one instead");
    const last = await tools.execute(
      { id: "c", name: "book_appointment", args: { patientName: "Pat Lee", phone: "+15550100177", reason: "cleaning" } },
      ctx("c"),
    );
    expect(String((last.data as { readback: string }).readback)).toContain(timeOf(offered[2]!.label));

    // "Yes" says nothing about which time, and the model's confirm call repeats
    // its bad timestamp. The booking must be the time that was read back.
    guardrails.noteAssistant(`Pat Lee, ${(last.data as { readback: string }).readback}. Is that right?`);
    guardrails.noteUser("Yes, that's right.");
    const token = (last.data as { token: string }).token;
    const done = await tools.execute(
      {
        id: "d",
        name: "book_appointment",
        args: { patientName: "Pat Lee", phone: "+15550100177", reason: "cleaning", startsAt: "2031-01-01T09:00:00Z", confirmationToken: token },
      },
      ctx("d"),
    );
    expect(done.ok).toBe(true);
    expect((done.data as { booked: boolean }).booked).toBe(true);
    const row = await db.query<{ starts_at: Date }>("SELECT starts_at FROM appointments WHERE id = $1", [
      (done.data as { appointmentId: string }).appointmentId,
    ]);
    expect(row.rows[0]!.starts_at.toISOString()).toBe(new Date(offered[2]!.startsAt).toISOString());
    await db.query("DELETE FROM appointments WHERE id = $1", [(done.data as { appointmentId: string }).appointmentId]);
    await db.query("DELETE FROM calls WHERE id = $1", [callId]);
  });

  it("reads a model timestamp without an offset as clinic time", async () => {
    const tools = new ToolRegistry(db, cfg, createLogger("error", "tools-test"));
    const callId = randomUUID();
    await db.query("INSERT INTO calls (id, caller_number) VALUES ($1, $2)", [callId, "+15550100100"]);
    const guardrails = new Guardrails();
    const ctx = { callId, turnId: null, toolCallId: "x", guardrails, callerNumber: undefined };
    guardrails.noteUser("Anything Friday?");
    const avail = await tools.execute({ id: "a", name: "check_availability", args: { when: "Friday" } }, ctx);
    const slot = (avail.data as { slots: Array<{ startsAt: string }> }).slots[1]!;
    const wall = new Date(slot.startsAt).toLocaleString("sv-SE", { timeZone: "America/New_York" }).replace(" ", "T");
    guardrails.noteUser("Sounds good, I'm Pat Lee, 555 010 0177.");
    const begin = await tools.execute(
      { id: "b", name: "book_appointment", args: { patientName: "Pat Lee", phone: "+15550100177", reason: "cleaning", startsAt: wall } },
      { ...ctx, toolCallId: "b" },
    );
    expect(begin.ok).toBe(true);
    await db.query("DELETE FROM calls WHERE id = $1", [callId]);
  });
});
