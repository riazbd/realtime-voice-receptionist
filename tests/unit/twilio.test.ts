import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildStreamTwiml, TwilioRestClient, twilioWire, verifyTwilioSignature } from "../../src/server/providers/telephony/twilio";

describe("Twilio webhook helpers", () => {
  it("verifies valid X-Twilio-Signature HMAC-SHA1", () => {
    const token = "my_secret_auth_token";
    const url = "https://example.trycloudflare.com/twilio/voice";
    const params = { CallSid: "CA123", From: "+15550100" };
    const payload = `${url}CallSidCA123From+15550100`;
    const signature = createHmac("sha1", token).update(payload, "utf8").digest("base64");

    expect(verifyTwilioSignature(token, url, params, signature)).toBe(true);
    expect(verifyTwilioSignature(token, url, params, "bad-signature")).toBe(false);
    expect(verifyTwilioSignature(token, "https://other.example/twilio/voice", params, signature)).toBe(false);
  });

  it("builds valid Media Streams TwiML escaping XML attributes", () => {
    const twiml = buildStreamTwiml({
      wsUrl: "wss://demo.trycloudflare.com/ws/twilio",
      callerNumber: "+15550100",
      callSid: "CA123",
      direction: "inbound",
    });
    expect(twiml).toContain("<Connect>");
    expect(twiml).toContain('url="wss://demo.trycloudflare.com/ws/twilio"');
    expect(twiml).toContain('name="callerNumber" value="+15550100"');
  });
});

describe("twilioWire", () => {
  it("parses start with custom parameters", () => {
    const event = twilioWire.parse(
      JSON.stringify({
        event: "start",
        streamSid: "MZ1",
        start: { streamSid: "MZ1", callSid: "CA1", customParameters: { callerNumber: "+15550100", amd: "1" } },
      }),
    );
    expect(event).toEqual({
      kind: "start",
      start: { streamId: "MZ1", carrierCallId: "CA1", params: { callerNumber: "+15550100", amd: "1" } },
    });
  });

  it("builds media, clear and mark frames tagged with the streamSid", () => {
    expect(JSON.parse(twilioWire.media("MZ1", Buffer.from([1])))).toEqual({ event: "media", streamSid: "MZ1", media: { payload: "AQ==" } });
    expect(JSON.parse(twilioWire.clear("MZ1"))).toEqual({ event: "clear", streamSid: "MZ1" });
    expect(JSON.parse(twilioWire.mark("MZ1", "end:u"))).toEqual({ event: "mark", streamSid: "MZ1", mark: { name: "end:u" } });
  });
});

describe("TwilioRestClient", () => {
  it("places outbound calls with async voicemail detection", async () => {
    let form = new URLSearchParams();
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      form = new URLSearchParams(String(init.body));
      return new Response(JSON.stringify({ sid: "CA9", status: "queued" }), { status: 201 });
    }) as unknown as typeof fetch;
    const client = new TwilioRestClient("AC1", "t", fakeFetch);
    await expect(
      client.createOutboundCall({ to: "+1", from: "+2", url: "https://x/twiml", amdCallback: "https://x/twilio/amd" }),
    ).resolves.toEqual({ sid: "CA9", status: "queued" });
    expect(form.get("MachineDetection")).toBe("DetectMessageEnd");
    expect(form.get("AsyncAmd")).toBe("true");
    expect(form.get("AsyncAmdStatusCallback")).toBe("https://x/twilio/amd");
  });

  it("reports Twilio's error message", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ message: "Call is not in-progress" }), { status: 400 })) as unknown as typeof fetch;
    await expect(new TwilioRestClient("AC1", "t", fakeFetch).hangup("CA1")).rejects.toThrow("Call is not in-progress");
  });
});
