import { randomUUID } from "node:crypto";
import type { Logger } from "../../logger.js";
import type { SpokenTurn } from "../../agent/history.js";
import type { CarrierControl, TransferRequest } from "./carrier.js";
import { speakablePhone } from "./amd.js";
import { buildStreamTwiml, escapeXml, type TwilioRestClient } from "./twilio.js";

/**
 * Warm transfer over Twilio, without a SIP stack:
 *
 *   1. The caller's leg is moved into a private conference room and hears hold
 *      music (`startConferenceOnEnter=false`, so the room has not started yet).
 *   2. We dial the front desk. When they pick up, a whisper tells them who is
 *      calling and why, and asks them to press 1. Requiring a key press means
 *      a staff voicemail never "accepts" the caller.
 *   3. On 1, staff join the room and the conference starts: caller and staff
 *      are connected and the AI is out of the audio path.
 *   4. No answer, busy, declined, or no key press: the caller is reconnected
 *      to the AI, which apologizes and takes a message. Nobody is dropped.
 *
 * The briefing stays in server memory under a random room id. Only the room id
 * appears in callback URLs, so no patient details leak into Twilio request logs.
 */

const ROOM_TTL_MS = 10 * 60_000;
const STAFF_RING_TIMEOUT_SEC = 20;
const HOLD_MUSIC_URL = "https://twimlets.com/holdmusic?Bucket=com.twilio.music.classical";

export interface WarmTransferRoom {
  room: string;
  callerCallSid: string;
  callerNumber: string;
  summary: string;
  baseUrl: string;
  createdAt: number;
  accepted: boolean;
  fallbackSent: boolean;
}

/** The briefing the staff member hears before accepting. Built in code, no extra LLM round trip. */
export function buildHandoffSummary(opts: {
  callerNumber: string;
  reason?: string;
  transcript: readonly SpokenTurn[];
}): string {
  const lastCaller = [...opts.transcript].reverse().find((t) => t.role === "user")?.content ?? "";
  const quote = lastCaller.length > 140 ? `${lastCaller.slice(0, 137).trimEnd()}...` : lastCaller;
  const parts = [`Caller at ${speakablePhone(opts.callerNumber)}.`];
  if (opts.reason) parts.push(`Reason: ${opts.reason.replace(/[.\s]+$/, "")}.`);
  if (quote) parts.push(`They said: ${quote}`);
  return parts.join(" ");
}

export class TwilioWarmTransfer {
  private readonly rooms = new Map<string, WarmTransferRoom>();

  constructor(
    private readonly client: TwilioRestClient,
    private readonly opts: { fromNumber: string; staffNumber: string; logger: Logger },
  ) {}

  async start(request: TransferRequest, baseUrl: string): Promise<WarmTransferRoom> {
    this.sweep();
    const room: WarmTransferRoom = {
      room: `xfer-${randomUUID()}`,
      callerCallSid: request.carrierCallId,
      callerNumber: request.callerNumber,
      summary: request.summary,
      baseUrl,
      createdAt: Date.now(),
      accepted: false,
      fallbackSent: false,
    };
    this.rooms.set(room.room, room);

    // Park the caller first so they hear hold music, not dead air, while staff is rung.
    await this.client.updateCallTwiml(room.callerCallSid, callerHoldTwiml(room.room));

    const q = `room=${encodeURIComponent(room.room)}`;
    try {
      await this.client.createCall({
        to: this.opts.staffNumber,
        from: this.opts.fromNumber,
        url: `${baseUrl}/twilio/transfer/whisper?${q}`,
        statusCallback: `${baseUrl}/twilio/transfer/status?${q}`,
        statusEvents: ["completed"],
        timeoutSec: STAFF_RING_TIMEOUT_SEC,
      });
    } catch (error) {
      this.opts.logger.warn("warm transfer: could not ring staff", { error: String(error) });
      await this.fallback(room.room);
    }
    return room;
  }

  get(room: string): WarmTransferRoom | undefined {
    return this.rooms.get(room);
  }

  /** TwiML for the staff leg once it answers: brief them, ask for a key press. */
  whisperTwiml(roomId: string): string {
    const room = this.rooms.get(roomId);
    if (!room) return hangupTwiml("This transfer is no longer available.");
    const action = `${room.baseUrl}/twilio/transfer/accept?room=${encodeURIComponent(room.room)}`;
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather numDigits="1" timeout="8" action="${escapeXml(action)}" method="POST">
    <Say>Transfer from the virtual receptionist. ${escapeXml(room.summary)} Press 1 to take the call.</Say>
  </Gather>
  <Say>No key pressed. The caller will leave a message instead. Goodbye.</Say>
  <Hangup/>
</Response>`;
  }

  /** Staff pressed a key. 1 joins them to the caller; anything else declines. */
  accept(roomId: string, digits: string | undefined): string {
    const room = this.rooms.get(roomId);
    if (!room || room.fallbackSent) return hangupTwiml("The caller is no longer waiting.");
    if (digits !== "1") {
      void this.fallback(roomId);
      return hangupTwiml("Okay, the caller will leave a message instead.");
    }
    room.accepted = true;
    this.opts.logger.info("warm transfer accepted", { room: room.room });
    return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>Connecting you now.</Say>
  <Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true">${escapeXml(room.room)}</Conference></Dial>
</Response>`;
  }

  /** Staff leg ended. If it never accepted (busy, no answer, declined), bring the caller back. */
  async onStaffStatus(roomId: string, callStatus: string | undefined): Promise<void> {
    const room = this.rooms.get(roomId);
    if (!room) return;
    this.opts.logger.info("warm transfer staff leg status", { room: room.room, callStatus, accepted: room.accepted });
    if (!room.accepted) await this.fallback(roomId);
  }

  /** Pull the caller out of the hold room and back onto the AI media stream. */
  async fallback(roomId: string): Promise<void> {
    const room = this.rooms.get(roomId);
    if (!room || room.accepted || room.fallbackSent) return;
    room.fallbackSent = true;
    const wsUrl = room.baseUrl.replace(/^http/i, "ws") + "/ws/twilio";
    const twiml = buildStreamTwiml({
      wsUrl,
      callerNumber: room.callerNumber,
      callSid: room.callerCallSid,
      direction: "transfer_fallback",
      customGreeting:
        "Sorry about the wait, nobody at the front desk could pick up right now. " +
        "I can take a message and have them call you back. What would you like me to pass along?",
    });
    try {
      await this.client.updateCallTwiml(room.callerCallSid, twiml);
      this.opts.logger.info("warm transfer fell back to AI", { room: room.room });
    } catch (error) {
      // Most often the caller already hung up while on hold.
      this.opts.logger.warn("warm transfer fallback failed", { room: room.room, error: String(error) });
    }
  }

  private sweep(): void {
    const cutoff = Date.now() - ROOM_TTL_MS;
    for (const [id, room] of this.rooms) if (room.createdAt < cutoff) this.rooms.delete(id);
  }
}

function callerHoldTwiml(room: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Dial><Conference beep="false" startConferenceOnEnter="false" endConferenceOnExit="true" waitUrl="${escapeXml(HOLD_MUSIC_URL)}" waitMethod="GET">${escapeXml(room)}</Conference></Dial>
</Response>`;
}

function hangupTwiml(say: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say>${escapeXml(say)}</Say>
  <Hangup/>
</Response>`;
}

/** Twilio call control for a live session: warm transfer when possible, cold otherwise. */
export class TwilioCallControl implements CarrierControl {
  readonly carrier = "twilio" as const;

  constructor(
    private readonly client: TwilioRestClient,
    private readonly opts: {
      transferNumber: string;
      mode: "warm" | "cold";
      publicBaseUrl: string;
      warm: TwilioWarmTransfer | null;
      logger: Logger;
    },
  ) {}

  get canTransfer(): boolean {
    return this.client.configured && this.opts.transferNumber.length > 0;
  }

  async transfer(request: TransferRequest): Promise<"warm" | "cold"> {
    // Warm transfer needs a public URL for the staff leg's callbacks.
    if (this.opts.mode === "warm" && this.opts.warm && this.opts.publicBaseUrl) {
      await this.opts.warm.start(request, this.opts.publicBaseUrl);
      return "warm";
    }
    if (this.opts.mode === "warm") {
      this.opts.logger.warn("warm transfer needs PUBLIC_BASE_URL; using cold transfer");
    }
    await this.client.transferCall(request.carrierCallId, this.opts.transferNumber);
    return "cold";
  }

  hangup(carrierCallId: string): Promise<void> {
    return this.client.hangup(carrierCallId);
  }
}
