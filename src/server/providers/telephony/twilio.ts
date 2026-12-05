import { createHmac, timingSafeEqual } from "node:crypto";
import type { CarrierEvent, CarrierWire } from "./carrier.js";
import type { SmsSender } from "./types.js";

/**
 * Verify X-Twilio-Signature (HMAC-SHA1 of URL + sorted POST params).
 * https://www.twilio.com/docs/usage/security#validating-requests
 */
export function verifyTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, unknown>,
  signature: string | undefined,
): boolean {
  if (!authToken || !signature) return false;
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    const val = params[key];
    data += key + (val === undefined || val === null ? "" : String(val));
  }
  const digest = createHmac("sha1", authToken).update(data, "utf8").digest("base64");
  const a = Buffer.from(digest, "utf8");
  const b = Buffer.from(signature, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Build TwiML that connects a Twilio call to our bidirectional Media Stream WebSocket. */
export function buildStreamTwiml(options: {
  wsUrl: string;
  callerNumber?: string;
  callSid?: string;
  direction?: "inbound" | "outbound" | "transfer_fallback";
  customGreeting?: string;
  /** Hold the greeting until we know a person (not voicemail) answered. */
  amd?: boolean;
  patientName?: string;
  appointmentLabel?: string;
}): string {
  const param = (name: string, value: string | undefined) =>
    value ? `<Parameter name="${name}" value="${escapeXml(value)}" />` : "";
  const params = [
    param("callerNumber", options.callerNumber),
    param("callSid", options.callSid),
    param("direction", options.direction),
    param("greeting", options.customGreeting),
    param("amd", options.amd ? "1" : undefined),
    param("patientName", options.patientName),
    param("appointmentLabel", options.appointmentLabel),
  ].join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${escapeXml(options.wsUrl)}">${params}</Stream>
  </Connect>
</Response>`;
}

export function buildTransferTwiml(targetNumber: string, announce?: string): string {
  const say = announce ? `<Say>${escapeXml(announce)}</Say>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  ${say}
  <Dial>${escapeXml(targetNumber)}</Dial>
</Response>`;
}

/** Twilio <-> carrier-neutral media events. https://www.twilio.com/docs/voice/media-streams/websocket-messages */
export const twilioWire: CarrierWire = {
  carrier: "twilio",
  parse(raw: string): CarrierEvent {
    let msg: {
      event?: string;
      streamSid?: string;
      start?: { streamSid?: string; callSid?: string; customParameters?: Record<string, string> };
      media?: { payload?: string };
      mark?: { name?: string };
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return { kind: "ignore" };
    }
    switch (msg.event) {
      case "start":
        return {
          kind: "start",
          start: {
            streamId: msg.start?.streamSid ?? msg.streamSid ?? "",
            carrierCallId: msg.start?.callSid ?? null,
            params: { ...(msg.start?.customParameters ?? {}) },
          },
        };
      case "media":
        return msg.media?.payload
          ? { kind: "media", mulaw: Buffer.from(msg.media.payload, "base64") }
          : { kind: "ignore" };
      case "mark":
        return msg.mark?.name ? { kind: "mark", name: msg.mark.name } : { kind: "ignore" };
      case "stop":
        return { kind: "stop" };
      default:
        return { kind: "ignore" };
    }
  },
  media: (streamSid, mulaw) =>
    JSON.stringify({ event: "media", streamSid, media: { payload: mulaw.toString("base64") } }),
  clear: (streamSid) => JSON.stringify({ event: "clear", streamSid }),
  mark: (streamSid, name) => JSON.stringify({ event: "mark", streamSid, mark: { name } }),
};

/** Minimal Twilio REST API client (no heavy SDK dependency). */
export class TwilioRestClient {
  private readonly authHeader: string;
  private readonly baseUrl: string;

  constructor(
    private readonly accountSid: string,
    authToken: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.authHeader = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
    this.baseUrl = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
  }

  get configured(): boolean {
    return this.accountSid.length > 0;
  }

  /**
   * Place a call. With `amdCallback`, answering machine detection runs in the
   * background (AsyncAmd) so a person is never kept waiting on the verdict;
   * Twilio posts `AnsweredBy` to the callback once it knows.
   */
  async createCall(opts: {
    to: string;
    from: string;
    url: string;
    statusCallback?: string;
    statusEvents?: string[];
    amdCallback?: string;
    timeoutSec?: number;
  }): Promise<{ sid: string; status: string }> {
    const form = new URLSearchParams({ To: opts.to, From: opts.from, Url: opts.url });
    if (opts.amdCallback) {
      form.set("MachineDetection", "DetectMessageEnd");
      form.set("AsyncAmd", "true");
      form.set("AsyncAmdStatusCallback", opts.amdCallback);
      form.set("AsyncAmdStatusCallbackMethod", "POST");
    }
    if (opts.timeoutSec) form.set("Timeout", String(opts.timeoutSec));
    if (opts.statusCallback) {
      form.set("StatusCallback", opts.statusCallback);
      for (const event of opts.statusEvents ?? ["completed"]) form.append("StatusCallbackEvent", event);
    }
    const json = await this.post<{ sid?: string; status?: string }>("/Calls.json", form, "call creation");
    if (!json.sid) throw new Error("Twilio call creation returned no sid");
    return { sid: json.sid, status: json.status ?? "queued" };
  }

  /** Outbound reminder call with async voicemail detection. */
  createOutboundCall(opts: {
    to: string;
    from: string;
    url: string;
    statusCallback?: string;
    amdCallback?: string;
  }): Promise<{ sid: string; status: string }> {
    return this.createCall({
      ...opts,
      statusEvents: ["completed", "busy", "no-answer"],
    });
  }

  /** Replace what a live call is doing with new TwiML (transfer, conference, reconnect). */
  async updateCallTwiml(callSid: string, twiml: string): Promise<void> {
    await this.post(`/Calls/${encodeURIComponent(callSid)}.json`, new URLSearchParams({ Twiml: twiml }), "call update");
  }

  /** Cold transfer: the caller hears a short notice and is dialed straight through. */
  transferCall(callSid: string, targetNumber: string): Promise<void> {
    return this.updateCallTwiml(callSid, buildTransferTwiml(targetNumber, "Transferring you to our front desk now."));
  }

  async hangup(callSid: string): Promise<void> {
    await this.post(
      `/Calls/${encodeURIComponent(callSid)}.json`,
      new URLSearchParams({ Status: "completed" }),
      "hangup",
    );
  }

  async sendSms(opts: { to: string; from: string; body: string }): Promise<{ sid: string; status: string }> {
    const form = new URLSearchParams({ To: opts.to, From: opts.from, Body: opts.body });
    const json = await this.post<{ sid?: string; status?: string }>("/Messages.json", form, "SMS");
    if (!json.sid) throw new Error("Twilio SMS returned no sid");
    return { sid: json.sid, status: json.status ?? "queued" };
  }

  private async post<T = unknown>(path: string, form: URLSearchParams, what: string): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: this.authHeader,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    const text = await res.text().catch(() => "");
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) {
      const message = typeof json.message === "string" ? json.message : text.slice(0, 200);
      throw new Error(`Twilio ${what} failed (HTTP ${res.status}): ${message}`);
    }
    return json as T;
  }
}

export class TwilioSmsSender implements SmsSender {
  readonly name = "twilio";
  constructor(
    private readonly client: TwilioRestClient,
    private readonly from: string,
  ) {}

  async send(opts: { to: string; body: string }): Promise<{ id: string }> {
    const sent = await this.client.sendSms({ to: opts.to, from: this.from, body: opts.body });
    return { id: sent.sid };
  }
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
