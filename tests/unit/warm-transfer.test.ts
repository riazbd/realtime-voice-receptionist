import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/server/logger";
import { TwilioRestClient } from "../../src/server/providers/telephony/twilio";
import { buildHandoffSummary, TwilioCallControl, TwilioWarmTransfer } from "../../src/server/providers/telephony/warm-transfer";

interface Captured {
  path: string;
  form: URLSearchParams;
}

function fakeTwilio(): { client: TwilioRestClient; requests: Captured[] } {
  const requests: Captured[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    requests.push({ path: new URL(url).pathname.replace(/^.*\/Accounts\/[^/]+/, ""), form: new URLSearchParams(String(init.body)) });
    return new Response(JSON.stringify({ sid: "CA_staff", status: "queued" }), { status: 201 });
  }) as unknown as typeof fetch;
  return { client: new TwilioRestClient("AC_test", "token", fakeFetch), requests };
}

const logger = createLogger("error", "test");
const request = {
  carrierCallId: "CA_caller",
  callId: "call-1",
  callerNumber: "+15550100100",
  summary: "Caller at 555, 010, 0100. Reason: billing question.",
};

describe("buildHandoffSummary", () => {
  it("briefs staff with number, reason and the caller's last words", () => {
    const summary = buildHandoffSummary({
      callerNumber: "+15550100100",
      reason: "billing question.",
      transcript: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "How can I help?" },
        { role: "user", content: "I was charged twice for my cleaning" },
      ],
    });
    expect(summary).toBe("Caller at 555, 010, 0100. Reason: billing question. They said: I was charged twice for my cleaning");
  });

  it("truncates long quotes", () => {
    const summary = buildHandoffSummary({ callerNumber: "+15550100100", transcript: [{ role: "user", content: "x ".repeat(200) }] });
    expect(summary.length).toBeLessThan(200);
  });
});

describe("TwilioWarmTransfer", () => {
  it("parks the caller on hold, then rings staff with only a room id in the URLs", async () => {
    const { client, requests } = fakeTwilio();
    const warm = new TwilioWarmTransfer(client, { fromNumber: "+15550000000", staffNumber: "+15559999999", logger });
    const room = await warm.start(request, "https://demo.example");

    expect(requests[0]?.path).toBe("/Calls/CA_caller.json");
    const hold = requests[0]?.form.get("Twiml") ?? "";
    expect(hold).toContain(`<Conference beep="false" startConferenceOnEnter="false" endConferenceOnExit="true"`);
    expect(hold).toContain(room.room);

    expect(requests[1]?.path).toBe("/Calls.json");
    expect(requests[1]?.form.get("To")).toBe("+15559999999");
    const staffUrl = requests[1]?.form.get("Url") ?? "";
    expect(staffUrl).toBe(`https://demo.example/twilio/transfer/whisper?room=${room.room}`);
    // No patient details in anything Twilio logs as a URL.
    expect(staffUrl + (requests[1]?.form.get("StatusCallback") ?? "")).not.toContain("0100");
  });

  it("whispers the summary and connects staff on 1", async () => {
    const { client } = fakeTwilio();
    const warm = new TwilioWarmTransfer(client, { fromNumber: "+1", staffNumber: "+2", logger });
    const room = await warm.start(request, "https://demo.example");

    const whisper = warm.whisperTwiml(room.room);
    expect(whisper).toContain("billing question");
    expect(whisper).toContain('<Gather numDigits="1"');

    const accepted = warm.accept(room.room, "1");
    expect(accepted).toContain(`startConferenceOnEnter="true"`);
    expect(warm.get(room.room)?.accepted).toBe(true);
  });

  it("returns the caller to the AI when staff declines or never answers", async () => {
    const { client, requests } = fakeTwilio();
    const warm = new TwilioWarmTransfer(client, { fromNumber: "+1", staffNumber: "+2", logger });

    const declined = await warm.start(request, "https://demo.example");
    expect(warm.accept(declined.room, "9")).toContain("<Hangup/>");
    await new Promise((r) => setTimeout(r, 0));
    const reconnect = requests.at(-1);
    expect(reconnect?.path).toBe("/Calls/CA_caller.json");
    expect(reconnect?.form.get("Twiml")).toContain("wss://demo.example/ws/twilio");
    expect(reconnect?.form.get("Twiml")).toContain('value="transfer_fallback"');

    const unanswered = await warm.start(request, "https://demo.example");
    const before = requests.length;
    await warm.onStaffStatus(unanswered.room, "no-answer");
    expect(requests.length).toBe(before + 1);
    await warm.onStaffStatus(unanswered.room, "completed"); // only once
    expect(requests.length).toBe(before + 1);
  });

  it("does not pull the caller back after staff accepted", async () => {
    const { client, requests } = fakeTwilio();
    const warm = new TwilioWarmTransfer(client, { fromNumber: "+1", staffNumber: "+2", logger });
    const room = await warm.start(request, "https://demo.example");
    warm.accept(room.room, "1");
    const before = requests.length;
    await warm.onStaffStatus(room.room, "completed");
    expect(requests.length).toBe(before);
  });
});

describe("TwilioCallControl", () => {
  it("uses cold transfer when no public URL is available for warm callbacks", async () => {
    const { client, requests } = fakeTwilio();
    const control = new TwilioCallControl(client, {
      transferNumber: "+15559999999",
      mode: "warm",
      publicBaseUrl: "",
      warm: new TwilioWarmTransfer(client, { fromNumber: "+1", staffNumber: "+15559999999", logger }),
      logger,
    });
    expect(control.canTransfer).toBe(true);
    await expect(control.transfer(request)).resolves.toBe("cold");
    expect(requests[0]?.form.get("Twiml")).toContain("<Dial>+15559999999</Dial>");
  });

  it("cannot transfer without a target number", () => {
    const { client } = fakeTwilio();
    const control = new TwilioCallControl(client, { transferNumber: "", mode: "cold", publicBaseUrl: "", warm: null, logger });
    expect(control.canTransfer).toBe(false);
  });
});
