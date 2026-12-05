import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decodeClientState,
  encodeClientState,
  parseTelnyxWebhook,
  TelnyxRestClient,
  telnyxWire,
  verifyTelnyxSignature,
} from "../../src/server/providers/telephony/telnyx";

describe("telnyxWire", () => {
  it("parses a start event and recovers client_state", () => {
    const event = telnyxWire.parse(
      JSON.stringify({
        event: "start",
        sequence_number: "1",
        stream_id: "stream-1",
        start: {
          call_control_id: "v3:abc",
          from: "+15550100100",
          client_state: encodeClientState({ direction: "inbound" }),
          media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 },
        },
      }),
    );
    expect(event).toEqual({
      kind: "start",
      start: {
        streamId: "stream-1",
        carrierCallId: "v3:abc",
        params: { direction: "inbound", callerNumber: "+15550100100" },
      },
    });
  });

  it("passes inbound media through and drops other tracks", () => {
    const payload = Buffer.from([0xff, 0x7f]).toString("base64");
    const inbound = telnyxWire.parse(JSON.stringify({ event: "media", media: { track: "inbound", payload } }));
    expect(inbound).toEqual({ kind: "media", mulaw: Buffer.from([0xff, 0x7f]) });
    expect(telnyxWire.parse(JSON.stringify({ event: "media", media: { track: "outbound", payload } }))).toEqual({
      kind: "ignore",
    });
  });

  it("parses mark/stop and ignores junk", () => {
    expect(telnyxWire.parse(JSON.stringify({ event: "mark", mark: { name: "end:u1" } }))).toEqual({ kind: "mark", name: "end:u1" });
    expect(telnyxWire.parse(JSON.stringify({ event: "stop" }))).toEqual({ kind: "stop" });
    expect(telnyxWire.parse(JSON.stringify({ event: "connected", version: "1.0.0" }))).toEqual({ kind: "ignore" });
    expect(telnyxWire.parse("not json")).toEqual({ kind: "ignore" });
  });

  it("builds outgoing frames without a stream id", () => {
    expect(JSON.parse(telnyxWire.media("s", Buffer.from([1, 2])))).toEqual({ event: "media", media: { payload: "AQI=" } });
    expect(JSON.parse(telnyxWire.clear("s"))).toEqual({ event: "clear" });
    expect(JSON.parse(telnyxWire.mark("s", "drain:1"))).toEqual({ event: "mark", mark: { name: "drain:1" } });
  });

  it("round-trips client_state and survives garbage", () => {
    expect(decodeClientState(encodeClientState({ a: "1" }))).toEqual({ a: "1" });
    expect(decodeClientState("%%%")).toEqual({});
    expect(decodeClientState(undefined)).toEqual({});
  });
});

describe("verifyTelnyxSignature", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPublic = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const body = JSON.stringify({ data: { event_type: "call.initiated" } });
  const ts = "1700000000";
  const signature = sign(null, Buffer.from(`${ts}|${body}`), privateKey).toString("base64");

  it("accepts a valid signature inside the replay window", () => {
    expect(verifyTelnyxSignature({ publicKey: rawPublic, rawBody: body, signature, timestamp: ts, nowSec: 1700000060 })).toBe(true);
  });

  it("rejects a tampered body, a stale timestamp and a wrong key", () => {
    expect(
      verifyTelnyxSignature({ publicKey: rawPublic, rawBody: body.replace("initiated", "hangup"), signature, timestamp: ts, nowSec: 1700000000 }),
    ).toBe(false);
    expect(verifyTelnyxSignature({ publicKey: rawPublic, rawBody: body, signature, timestamp: ts, nowSec: 1700001000 })).toBe(false);
    expect(verifyTelnyxSignature({ publicKey: "AAAA", rawBody: body, signature, timestamp: ts, nowSec: 1700000000 })).toBe(false);
    expect(verifyTelnyxSignature({ publicKey: rawPublic, rawBody: body, signature: undefined, timestamp: ts })).toBe(false);
  });
});

describe("Telnyx Call Control", () => {
  it("extracts call.initiated fields", () => {
    expect(
      parseTelnyxWebhook({
        data: {
          event_type: "call.initiated",
          payload: { call_control_id: "v3:abc", direction: "incoming", from: "+15550100100", to: "+15550109999" },
        },
      }),
    ).toEqual({ eventType: "call.initiated", callControlId: "v3:abc", direction: "incoming", from: "+15550100100", to: "+15550109999" });
    expect(parseTelnyxWebhook({ data: { event_type: "x", payload: {} } })).toBeNull();
    expect(parseTelnyxWebhook(null)).toBeNull();
  });

  it("answers with a bidirectional PCMU stream", async () => {
    const requests: Array<{ url: string; body: unknown; auth: string | null }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const client = new TelnyxRestClient("KEY123", fakeFetch);
    await client.answerWithStream("v3:abc", { streamUrl: "wss://x/ws/telnyx", clientState: "e30=" });
    await client.transfer("v3:abc", "+15550109999");
    expect(requests[0]?.url).toBe("https://api.telnyx.com/v2/calls/v3%3Aabc/actions/answer");
    expect(requests[0]?.auth).toBe("Bearer KEY123");
    expect(requests[0]?.body).toEqual({
      stream_url: "wss://x/ws/telnyx",
      stream_track: "inbound_track",
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: "PCMU",
      client_state: "e30=",
    });
    expect(requests[1]?.url).toContain("/actions/transfer");
    expect(requests[1]?.body).toEqual({ to: "+15550109999" });
  });

  it("surfaces API errors", async () => {
    const fakeFetch = (async () => new Response('{"errors":[{"title":"Call has already ended"}]}', { status: 422 })) as unknown as typeof fetch;
    await expect(new TelnyxRestClient("K", fakeFetch).hangup("v3:abc")).rejects.toThrow(/HTTP 422/);
  });
});
