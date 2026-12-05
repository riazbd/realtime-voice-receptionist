import type { ServerMessage } from "../../../shared/protocol.js";

/**
 * Telephony abstraction. The browser adapter sends JSON control frames plus
 * binary PCM over a WebSocket; the carrier adapters (Twilio, Telnyx) map their
 * media streams onto the same methods without touching the conversation agent.
 */
export interface PhoneChannel {
  send(message: ServerMessage): void;
  sendAudio(pcm: Buffer): void;
  close(code: number, reason: string): void;
}

/** Carrier-neutral SMS sending, used by the `send_sms` tool and voicemail follow-ups. */
export interface SmsSender {
  /** Short carrier name, recorded in `sms_outbox.status` (e.g. `sent_twilio`). */
  readonly name: string;
  send(opts: { to: string; body: string }): Promise<{ id: string }>;
}
