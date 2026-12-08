import type { ToolResult } from "../tools/executor.js";

/**
 * One plain-English line per tool call, for people watching the call: the clinic's
 * staff, or someone trying the demo. The model gets the machine summary instead.
 * Never includes the caller's phone number.
 */
export function describeActivity(tool: string, args: unknown, result: ToolResult): string {
  const a = record(args);
  const d = record(result.data);

  if (!result.ok) {
    switch (result.error) {
      case "slot_unavailable":
        return "That time was just taken, so Riley offered other times";
      case "sms_failed":
        return "The text message could not be sent";
      case "invalid_arguments":
        return "Riley needed a few more details";
      default:
        return `${FAILED[tool] ?? "Something went wrong"}`;
    }
  }

  switch (tool) {
    case "check_availability": {
      const day = text(d.resolvedFor);
      const part = text(d.timeOfDay);
      const when = [day, part].filter(Boolean).join(" ") || "the schedule";
      if (d.closed) {
        const next = record(d.nextOpen);
        const nextCount = count(next.slots);
        return `The clinic is closed ${day || "then"}; found ${plural(nextCount, "opening")} ${text(next.resolvedFor) || "on the next open day"}`;
      }
      const n = typeof d.count === "number" ? d.count : count(d.slots);
      return n === 0 ? `No openings ${when}` : `Found ${plural(n, "opening")} ${when}`;
    }
    case "book_appointment":
      if (d.booked) return `Booked ${text(a.patientName) || "the appointment"}${text(d.when) ? ` for ${text(d.when)}` : ""}`;
      if (d.needs_confirmation) return "Read the booking back and asked the caller to confirm";
      return "Worked on the booking";
    case "reschedule":
      if (d.rescheduled) return `Moved the appointment${text(d.when) ? ` to ${text(d.when)}` : ""}`;
      return "Read the new time back and asked the caller to confirm";
    case "lookup_customer": {
      if (!d.found) return "No patient record yet for this number";
      const name = text(record(d.patient).name);
      const upcoming = count(d.appointments);
      return `Found ${name || "the patient"}'s record${upcoming ? `, ${plural(upcoming, "upcoming visit")}` : ""}`;
    }
    case "take_message":
      return `Left a message for the front desk${text(a.name) ? ` from ${text(a.name)}` : ""}`;
    case "transfer_to_human":
      return "Handing the call to the front desk";
    case "end_call":
      return "Said goodbye and hung up";
    case "send_sms":
      return text(d.delivery).startsWith("sent_") ? "Sent a text message" : "Wrote the text message (no SMS service is connected, so it was saved, not sent)";
    default:
      return "Done";
  }
}

const FAILED: Record<string, string> = {
  check_availability: "Could not read the schedule",
  book_appointment: "The booking did not go through",
  reschedule: "The appointment could not be moved",
  lookup_customer: "Could not look up the patient",
  take_message: "The message could not be saved",
  transfer_to_human: "The transfer did not go through",
  end_call: "Could not end the call",
  send_sms: "The text message could not be sent",
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
