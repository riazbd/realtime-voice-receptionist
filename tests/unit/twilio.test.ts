import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildStreamTwiml, verifyTwilioSignature } from "../../src/server/providers/telephony/twilio";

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
