import type { ToolSchema } from "../providers/llm/types.js";

/**
 * Tool contracts shared with the model. Kept intentionally terse: the free tier
 * allows 8K tokens/minute, and tool schemas count against every request.
 */
export const TOOL_SCHEMAS: ToolSchema[] = [
  {
    type: "function",
    function: {
      name: "check_availability",
      description: "List real open 30-minute slots. Pass the caller's date words as `when`.",
      parameters: {
        type: "object",
        properties: {
          when: { type: "string", description: "Caller's words, e.g. tomorrow, Wednesday, December 9" },
          timeOfDay: { type: "string", enum: ["morning", "afternoon"] },
          from: { type: "string", description: "Start date YYYY-MM-DD" },
          to: { type: "string", description: "End date YYYY-MM-DD" },
        },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "book_appointment",
      description: "Book an open slot. First call returns a token; call again with the token after the caller confirms.",
      parameters: {
        type: "object",
        properties: {
          patientName: { type: "string", description: "Full name" },
          phone: { type: "string", description: "Phone number" },
          startsAt: { type: "string", description: "ISO 8601 start from check_availability" },
          when: { type: "string", description: "Caller's time words, e.g. Wednesday at 12:30 p.m." },
          reason: { type: "string", description: "e.g. cleaning" },
          confirmationToken: { type: "string", description: "Token from the first call" },
        },
        required: ["patientName", "phone", "startsAt", "reason"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reschedule",
      description: "Move an existing appointment to an open slot.",
      parameters: {
        type: "object",
        properties: {
          phone: { type: "string" },
          appointmentId: { type: "string" },
          newStartsAt: { type: "string", description: "ISO 8601 start" },
          confirmationToken: { type: "string" },
        },
        required: ["phone", "newStartsAt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "lookup_customer",
      description: "Find a patient and their upcoming appointments by phone.",
      parameters: {
        type: "object",
        properties: { phone: { type: "string" } },
        required: ["phone"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "take_message",
      description: "Record a message for the front desk.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          phone: { type: "string" },
          message: { type: "string" },
        },
        required: ["name", "phone", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "transfer_to_human",
      description: "Transfer to the front desk when the caller asks for a person or is stuck.",
      parameters: {
        type: "object",
        properties: { reason: { type: "string" } },
        required: ["reason"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "end_call",
      description:
        "Hang up once the caller is done: they said goodbye, or said they need nothing else. Put a short goodbye in the same reply.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "send_sms",
      description: "Send a confirmation text (mock in this prototype).",
      parameters: {
        type: "object",
        properties: {
          phone: { type: "string" },
          message: { type: "string" },
        },
        required: ["phone", "message"],
      },
    },
  },
];

/** Tools every turn needs, plus the ones the caller's words point at. Sending
 * all seven every turn costs ~600 tokens; a booking call only needs three. */
const ALWAYS_AVAILABLE = new Set(["check_availability", "book_appointment", "transfer_to_human"]);

const TOOL_HINTS: Array<[RegExp, string]> = [
  [/\b(reschedul\w*|move (my|the)|change (my|the)|push (it|my))\b/i, "reschedule"],
  [/\b(leave a message|take a message|call me back|voicemail|note for)\b/i, "take_message"],
  [/\b(text|sms|message me|send me)\b/i, "send_sms"],
  [/\b(look ?up|existing appointment|my appointment|on file)\b/i, "lookup_customer"],
  // Offered only when the caller sounds finished, so Riley can't hang up mid-conversation.
  [
    /\b(bye|goodbye|that'?s (all|it|everything)|nothing else|all set|i'?m (good|done|set|fine)|have a (good|great|nice) (day|one|night|evening)|thanks?|thank you)\b|^\s*(no|nope|nah)[\s.!,]*$/i,
    "end_call",
  ],
];

export function selectToolSchemas(transcript: string, booked = false): ToolSchema[] {
  const names = new Set(ALWAYS_AVAILABLE);
  if (booked) {
    names.delete("book_appointment");
    names.add("send_sms");
  }
  for (const [pattern, name] of TOOL_HINTS) {
    if (pattern.test(transcript)) names.add(name);
  }
  return TOOL_SCHEMAS.filter((tool) => names.has(tool.function.name));
}
