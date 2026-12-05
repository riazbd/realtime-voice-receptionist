import { describe, expect, it } from "vitest";
import {
  buildVoicemailMessage,
  buildVoicemailSms,
  classifyAnsweredBy,
  OutboundOpening,
  speakablePhone,
} from "../../src/server/providers/telephony/amd";

describe("classifyAnsweredBy", () => {
  it("maps every Twilio AnsweredBy value", () => {
    expect(classifyAnsweredBy("human")).toBe("human");
    expect(classifyAnsweredBy("machine_start")).toBe("machine_start");
    expect(classifyAnsweredBy("machine_end_beep")).toBe("machine_end");
    expect(classifyAnsweredBy("machine_end_silence")).toBe("machine_end");
    expect(classifyAnsweredBy("machine_end_other")).toBe("machine_end");
    expect(classifyAnsweredBy("fax")).toBe("fax");
    expect(classifyAnsweredBy("unknown")).toBe("unknown");
    expect(classifyAnsweredBy(undefined)).toBe("unknown");
  });
});

describe("OutboundOpening", () => {
  it("greets as soon as AMD says human", () => {
    const o = new OutboundOpening();
    expect(o.suppressReplies).toBe(true);
    expect(o.onAnsweredBy("human")).toBe("greet");
    expect(o.suppressReplies).toBe(false);
    expect(o.onAnsweredBy("human")).toBe("none"); // only once
  });

  it("greets a short hello before the AMD verdict, without sending it to the LLM", () => {
    const o = new OutboundOpening();
    expect(o.onTranscript("Hello?")).toEqual({ action: "greet", forward: false });
    expect(o.onTranscript("yes I can talk")).toEqual({ action: "none", forward: true });
  });

  it("stays quiet through a long voicemail greeting, then leaves a message after the beep", () => {
    const o = new OutboundOpening();
    expect(o.onTranscript("Hi, you've reached Sam. I can't come to the phone right now, leave a message")).toEqual({
      action: "none",
      forward: false,
    });
    expect(o.onAnsweredBy("machine_start")).toBe("none");
    expect(o.onAnsweredBy("machine_end_beep")).toBe("voicemail");
    expect(o.suppressReplies).toBe(true);
    expect(o.onTranscript("anything")).toEqual({ action: "none", forward: false });
    expect(o.onTimeout()).toBe("none");
  });

  it("switches to voicemail if an early 'Hi!' was really a machine", () => {
    const o = new OutboundOpening();
    expect(o.onTranscript("Hi!").action).toBe("greet");
    expect(o.onAnsweredBy("machine_end_silence")).toBe("voicemail");
  });

  it("ignores a late machine verdict once a real conversation is under way", () => {
    const o = new OutboundOpening();
    o.onTranscript("Hello?");
    o.onTranscript("Yes this is Sam, what is it about");
    expect(o.onAnsweredBy("machine_end_other")).toBe("none");
  });

  it("hangs up on a fax and greets on timeout", () => {
    expect(new OutboundOpening().onAnsweredBy("fax")).toBe("hangup");
    const o = new OutboundOpening();
    expect(o.onTimeout()).toBe("greet");
    expect(o.onTimeout()).toBe("none");
  });
});

describe("voicemail copy", () => {
  it("reads the callback number in digit groups", () => {
    expect(speakablePhone("+15550100100")).toBe("555, 010, 0100");
    expect(speakablePhone("12345")).toBe("12345");
    const msg = buildVoicemailMessage({
      clinicName: "Riverside Dental",
      patientName: "Sam",
      appointmentLabel: "Friday at 3 p.m.",
      callbackNumber: "+15550100100",
    });
    expect(msg).toContain("Hi Sam");
    expect(msg).toContain("Friday at 3 p.m.");
    expect(msg).toContain("555, 010, 0100");
  });

  it("keeps the follow-up text short", () => {
    const sms = buildVoicemailSms({ clinicName: "Riverside Dental", appointmentLabel: "Friday at 3 p.m.", callbackNumber: "+15550100100" });
    expect(sms.length).toBeLessThan(160);
    expect(sms).toContain("+15550100100");
  });
});
