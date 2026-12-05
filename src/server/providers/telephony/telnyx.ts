import { createPublicKey, verify } from "node:crypto";
import type { CarrierControl, CarrierEvent, CarrierWire, TransferRequest } from "./carrier.js";
import type { SmsSender } from "./types.js";

/**
 * Telnyx Call Control + Media Streaming adapter.
 *
 * Inbound flow: Telnyx posts `call.initiated` to /telnyx/webhook, we answer
 * with `stream_url` pointing at /ws/telnyx in bidirectional RTP mode (PCMU,
 * 8 kHz), and the same CarrierMediaSession that serves Twilio takes over.
 * Values we need on the stream (caller number, direction) ride in
 * `client_state`, which Telnyx echoes in the stream's `start` event.
 *
 * https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming
 */

const TELNYX_API = "https://api.telnyx.com/v2";
/** Reject webhooks older than this, to stop replays. */
const SIGNATURE_TOLERANCE_SEC = 300;
/** DER prefix that turns a raw 32-byte Ed25519 public key into SPKI. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function encodeClientState(values: Record<string, string>): string {
  return Buffer.from(JSON.stringify(values), "utf8").toString("base64");
}

export function decodeClientState(value: string | undefined | null): Record<string, string> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64").toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export const telnyxWire: CarrierWire = {
  carrier: "telnyx",
  parse(raw: string): CarrierEvent {
    let msg: {
      event?: string;
      stream_id?: string;
      start?: { call_control_id?: string; client_state?: string; from?: string; to?: string };
      media?: { payload?: string; track?: string };
      mark?: { name?: string };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return { kind: "ignore" };
    }
    switch (msg.event) {
      case "start": {
        const params = decodeClientState(msg.start?.client_state);
        if (!params.callerNumber && msg.start?.from) params.callerNumber = msg.start.from;
        return {
          kind: "start",
          start: { streamId: msg.stream_id ?? "", carrierCallId: msg.start?.call_control_id ?? null, params },
        };
      }
      case "media":
        // We request inbound_track only; skip anything else defensively.
        if (!msg.media?.payload || (msg.media.track && !msg.media.track.startsWith("inbound"))) {
          return { kind: "ignore" };
        }
        return { kind: "media", mulaw: Buffer.from(msg.media.payload, "base64") };
      case "mark":
        return msg.mark?.name ? { kind: "mark", name: msg.mark.name } : { kind: "ignore" };
      case "stop":
        return { kind: "stop" };
      default:
        return { kind: "ignore" }; // connected, dtmf, error
    }
  },
  // Telnyx routes by socket, so outgoing frames carry no stream id.
  media: (_streamId, mulaw) => JSON.stringify({ event: "media", media: { payload: mulaw.toString("base64") } }),
  clear: () => JSON.stringify({ event: "clear" }),
  mark: (_streamId, name) => JSON.stringify({ event: "mark", mark: { name } }),
};

/**
 * Verify a Telnyx webhook: Ed25519 over `${timestamp}|${rawBody}`, using the
 * account public key (base64, from the Mission Control portal).
 */
export function verifyTelnyxSignature(opts: {
  publicKey: string;
  rawBody: Buffer | string;
  signature: string | undefined;
  timestamp: string | undefined;
  nowSec?: number;
}): boolean {
  if (!opts.publicKey || !opts.signature || !opts.timestamp) return false;
  const ts = Number(opts.timestamp);
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > SIGNATURE_TOLERANCE_SEC) return false;
  try {
    const raw = Buffer.from(opts.publicKey, "base64");
    if (raw.length !== 32) return false;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" });
    const body = typeof opts.rawBody === "string" ? Buffer.from(opts.rawBody, "utf8") : opts.rawBody;
    const signed = Buffer.concat([Buffer.from(`${opts.timestamp}|`, "utf8"), body]);
    return verify(null, signed, key, Buffer.from(opts.signature, "base64"));
  } catch {
    return false;
  }
}

export interface TelnyxCallEvent {
  eventType: string;
  callControlId: string;
  direction: string | undefined;
  from: string | undefined;
  to: string | undefined;
}

/** Pull the fields we use out of a Call Control webhook envelope. */
export function parseTelnyxWebhook(body: unknown): TelnyxCallEvent | null {
  const data = (body as { data?: { event_type?: unknown; payload?: Record<string, unknown> } } | null)?.data;
  const payload = data?.payload;
  if (!data || typeof data.event_type !== "string" || !payload) return null;
  const s = (v: unknown) => (typeof v === "string" ? v : undefined);
  const callControlId = s(payload.call_control_id);
  if (!callControlId) return null;
  return {
    eventType: data.event_type,
    callControlId,
    direction: s(payload.direction),
    from: s(payload.from),
    to: s(payload.to),
  };
}

export class TelnyxRestClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get configured(): boolean {
    return this.apiKey.length > 0;
  }

  /** Answer and start a bidirectional μ-law media stream in one command. */
  answerWithStream(callControlId: string, opts: { streamUrl: string; clientState: string }): Promise<void> {
    return this.command(callControlId, "answer", {
      stream_url: opts.streamUrl,
      stream_track: "inbound_track",
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: "PCMU",
      client_state: opts.clientState,
    });
  }

  transfer(callControlId: string, to: string, from?: string): Promise<void> {
    return this.command(callControlId, "transfer", from ? { to, from } : { to });
  }

  hangup(callControlId: string): Promise<void> {
    return this.command(callControlId, "hangup", {});
  }

  async sendSms(opts: { from: string; to: string; text: string }): Promise<{ id: string }> {
    const json = await this.post<{ data?: { id?: string } }>("/messages", opts, "SMS");
    return { id: json.data?.id ?? "" };
  }

  private async command(callControlId: string, action: string, body: Record<string, unknown>): Promise<void> {
    await this.post(`/calls/${encodeURIComponent(callControlId)}/actions/${action}`, body, action);
  }

  private async post<T = unknown>(path: string, body: unknown, what: string): Promise<T> {
    const res = await this.fetchImpl(`${TELNYX_API}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text().catch(() => "");
    if (!res.ok) throw new Error(`Telnyx ${what} failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      return {} as T;
    }
  }
}

export class TelnyxSmsSender implements SmsSender {
  readonly name = "telnyx";
  constructor(
    private readonly client: TelnyxRestClient,
    private readonly from: string,
  ) {}

  send(opts: { to: string; body: string }): Promise<{ id: string }> {
    return this.client.sendSms({ from: this.from, to: opts.to, text: opts.body });
  }
}

/** Cold transfer via Call Control. If it fails, Telnyx keeps the original call up. */
export class TelnyxCallControl implements CarrierControl {
  readonly carrier = "telnyx" as const;

  constructor(
    private readonly client: TelnyxRestClient,
    private readonly opts: { transferNumber: string; fromNumber: string },
  ) {}

  get canTransfer(): boolean {
    return this.client.configured && this.opts.transferNumber.length > 0;
  }

  async transfer(request: TransferRequest): Promise<"warm" | "cold"> {
    await this.client.transfer(request.carrierCallId, this.opts.transferNumber, this.opts.fromNumber || undefined);
    return "cold";
  }

  hangup(carrierCallId: string): Promise<void> {
    return this.client.hangup(carrierCallId);
  }
}
