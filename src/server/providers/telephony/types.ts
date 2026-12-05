import type { ServerMessage } from "../../../shared/protocol.js";

/**
 * Telephony abstraction. The browser adapter sends JSON control frames plus
 * binary PCM over a WebSocket; a Twilio/Telnyx adapter would map its media
 * stream onto the same methods without touching the conversation agent.
 */
export interface PhoneChannel {
  send(message: ServerMessage): void;
  sendAudio(pcm: Buffer): void;
  close(code: number, reason: string): void;
}
