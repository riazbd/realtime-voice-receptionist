/**
 * Carrier-neutral contracts for phone media streams.
 *
 * Twilio Media Streams and Telnyx Media Streaming both carry 20 ms G.711 μ-law
 * frames as base64 inside JSON WebSocket messages, and both support `clear`
 * (flush queued playback) and `mark` (tell me when playback reaches here).
 * Only the envelope differs, so each carrier implements a small `CarrierWire`
 * and the call logic lives once in `CarrierMediaSession`.
 */

export type CarrierName = "twilio" | "telnyx";

export interface CarrierStart {
  /** Stream identifier the carrier expects on outgoing frames. */
  streamId: string;
  /** Carrier call handle for REST call control (Twilio CallSid, Telnyx call_control_id). */
  carrierCallId: string | null;
  /** Values we attached when starting the stream (caller number, direction, greeting...). */
  params: Record<string, string>;
}

export type CarrierEvent =
  | { kind: "start"; start: CarrierStart }
  | { kind: "media"; mulaw: Buffer }
  | { kind: "mark"; name: string }
  | { kind: "stop" }
  | { kind: "ignore" };

export interface CarrierWire {
  readonly carrier: CarrierName;
  parse(raw: string): CarrierEvent;
  media(streamId: string, mulaw: Buffer): string;
  clear(streamId: string): string;
  mark(streamId: string, name: string): string;
}

export interface TransferRequest {
  /** Carrier handle of the caller's leg. */
  carrierCallId: string;
  /** Our call id (calls.id). */
  callId: string;
  callerNumber: string;
  /** Short spoken briefing for the staff member (warm transfer). */
  summary: string;
}

/** Mid-call carrier actions a session may need. */
export interface CarrierControl {
  readonly carrier: CarrierName;
  /** False when no transfer target is configured; the agent then offers a message instead. */
  readonly canTransfer: boolean;
  transfer(request: TransferRequest): Promise<"warm" | "cold">;
  hangup(carrierCallId: string): Promise<void>;
}
