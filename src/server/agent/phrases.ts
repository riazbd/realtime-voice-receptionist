import { speechSegments } from "./sentences.js";

/**
 * Fixed lines the agent speaks. Kept in one place so the TTS phrase cache can
 * synthesize them once at startup and replay them with no TTS wait.
 */

export function inboundGreeting(clinicName: string): string {
  return `Hi, thanks for calling ${clinicName}. This is Riley, the virtual receptionist. How can I help you today?`;
}

/**
 * Spoken the moment the model asks for a lookup, before the tool runs and the
 * second LLM round writes the answer. Turns ~2 s of dead air into an immediate
 * acknowledgement, the way a human receptionist says "let me check".
 */
export const LOOKUP_FILLERS = ["One moment, let me check.", "Sure, let me take a look.", "Let me check that for you."] as const;

/** Tools slow enough (DB lookup + a second LLM round) to deserve a filler. */
export const FILLER_TOOLS = new Set(["check_availability", "lookup_customer", "reschedule", "book_appointment"]);

export function pickFiller(turnIndex: number): string {
  return LOOKUP_FILLERS[turnIndex % LOOKUP_FILLERS.length]!;
}

export const SILENCE_PROMPTS = [
  "Are you still there?",
  "I'm still here whenever you're ready.",
  "I haven't heard anything, so I'll let you go. Feel free to call back anytime. Goodbye!",
] as const;

/** Riley's sign-off when the caller is done and the model gave no goodbye of its own. */
export function closingLine(clinicName: string): string {
  return `Thanks for calling ${clinicName}. Have a great day!`;
}

/** Every TTS segment worth caching for this clinic. */
export function cacheablePhrases(clinicName: string): string[] {
  const lines = [inboundGreeting(clinicName), closingLine(clinicName), ...LOOKUP_FILLERS, ...SILENCE_PROMPTS];
  return [...new Set(lines.flatMap(speechSegments))];
}
