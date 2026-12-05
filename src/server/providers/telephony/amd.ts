/**
 * Outbound call opening: who picked up, and what do we do first?
 *
 * Twilio's answering machine detection (AMD) runs asynchronously
 * (`AsyncAmd=true`, `MachineDetection=DetectMessageEnd`), so the media stream is
 * live immediately and we do not add AMD's 2-4 s decision time to a human's
 * first impression. While the verdict is pending we use two cheap signals:
 *
 *  - A human answers with a short phrase ("Hello?", "This is Sam"): greet
 *    right away.
 *  - A voicemail greeting is a long monologue: stay quiet and wait for AMD's
 *    `machine_end_*` verdict, which arrives after the beep, then leave a
 *    message and hang up.
 *
 * Pure logic, no I/O, so every branch is unit tested.
 */

export type AnsweredByClass = "human" | "machine_start" | "machine_end" | "fax" | "unknown";

/** Map Twilio's AnsweredBy values onto the classes we act on. */
export function classifyAnsweredBy(value: string | undefined | null): AnsweredByClass {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "human") return "human";
  if (v === "fax") return "fax";
  if (v === "machine_start") return "machine_start";
  if (v.startsWith("machine_end")) return "machine_end";
  return "unknown";
}

export type OpeningAction = "greet" | "voicemail" | "hangup" | "none";

/** Replies at or under this many words read as a person answering the phone. */
const HUMAN_HELLO_MAX_WORDS = 4;

export class OutboundOpening {
  private state: "pending" | "talking" | "voicemail" | "done" = "pending";
  private callerTurns = 0;

  get isPending(): boolean {
    return this.state === "pending";
  }

  /** True while the agent should not answer transcripts (waiting, or leaving a voicemail). */
  get suppressReplies(): boolean {
    return this.state === "pending" || this.state === "voicemail" || this.state === "done";
  }

  onAnsweredBy(answeredBy: string | undefined | null): OpeningAction {
    const kind = classifyAnsweredBy(answeredBy);
    if (this.state === "voicemail" || this.state === "done") return "none";

    if (kind === "fax") {
      this.state = "done";
      return "hangup";
    }
    if (kind === "machine_end") {
      // A real two-way conversation outranks a late machine verdict: AMD
      // occasionally flags people who talk in long sentences.
      if (this.state === "talking" && this.callerTurns >= 2) return "none";
      this.state = "voicemail";
      return "voicemail";
    }
    if (kind === "machine_start") return "none"; // wait for the beep
    if (this.state === "pending") {
      this.state = "talking";
      return "greet"; // human or unknown: talking first is the safer error
    }
    return "none";
  }

  /** A final transcript arrived. Returns whether to greet, and whether to pass it to the agent. */
  onTranscript(text: string): { action: OpeningAction; forward: boolean } {
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    if (this.state === "pending") {
      if (words > 0 && words <= HUMAN_HELLO_MAX_WORDS) {
        this.state = "talking";
        this.callerTurns += 1;
        return { action: "greet", forward: false };
      }
      return { action: "none", forward: false }; // probably a voicemail greeting
    }
    if (this.state === "talking") {
      this.callerTurns += 1;
      return { action: "none", forward: true };
    }
    return { action: "none", forward: false };
  }

  /** Nobody spoke and AMD has not decided: greet so a silent human is not left hanging. */
  onTimeout(): OpeningAction {
    if (this.state !== "pending") return "none";
    this.state = "talking";
    return "greet";
  }

  finish(): void {
    this.state = "done";
  }
}

export function buildVoicemailMessage(opts: {
  clinicName: string;
  patientName?: string;
  appointmentLabel?: string;
  callbackNumber?: string;
}): string {
  const hello = opts.patientName ? `Hi ${opts.patientName}, this` : "Hi, this";
  const about = opts.appointmentLabel
    ? ` about your appointment on ${opts.appointmentLabel}`
    : "";
  const callback = opts.callbackNumber ? ` at ${speakablePhone(opts.callbackNumber)}` : "";
  return (
    `${hello} is Riley from ${opts.clinicName}, calling${about}. ` +
    `Please call us back${callback} to confirm or reschedule. ` +
    `I'm also sending you a text with the details. Thank you!`
  );
}

export function buildVoicemailSms(opts: {
  clinicName: string;
  appointmentLabel?: string;
  callbackNumber?: string;
}): string {
  const about = opts.appointmentLabel ? ` about your appointment on ${opts.appointmentLabel}` : "";
  const callback = opts.callbackNumber ? ` Call or text ${opts.callbackNumber}` : " Call us";
  return `${opts.clinicName}: we just tried to reach you${about}.${callback} to confirm or reschedule.`;
}

/** "+15550100100" -> "555, 010, 0100" so TTS reads digit groups, not a big number. */
export function speakablePhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  const local = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (local.length !== 10) return phone;
  return `${local.slice(0, 3)}, ${local.slice(3, 6)}, ${local.slice(6)}`;
}
