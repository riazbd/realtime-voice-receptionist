import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/server/logger.js";
import { createDatabase as createDb, type Database } from "../../src/server/db/pool.js";
import type { AppConfig } from "../../src/server/config.js";
import { Guardrails } from "../../src/server/domain/guardrails";
import { beginBooking, completeBooking, type BookingOutcome } from "../../src/server/domain/booking";
import { beginReschedule, completeReschedule, type RescheduleOutcome } from "../../src/server/domain/reschedule";
import { getAvailability } from "../../src/server/domain/slots";
import { addDays, zonedTimeToUtc } from "../../src/server/domain/time";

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
});
