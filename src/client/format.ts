/** Display formatting in plain, human terms. Pure, so it is unit-tested. */

/** "+15550100142" -> "(555) 010-0142"; other numbers come back as given. */
export function formatPhone(raw: string | null | undefined): string {
  if (!raw) return "";
  const digits = raw.replace(/\D/g, "");
  const us = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits.length === 10 ? digits : null;
  return us ? `(${us.slice(0, 3)}) ${us.slice(3, 6)}-${us.slice(6)}` : raw;
}

export function formatSeconds(ms: number): string {
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** Calendar key in the clinic's time zone, e.g. "2026-12-07". */
export function dayKey(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

/** "Today", "Tomorrow", or "Thursday, December 10". */
export function dayLabel(iso: string, tz: string, now = new Date()): string {
  const key = dayKey(iso, tz);
  const today = dayKey(now.toISOString(), tz);
  const tomorrow = dayKey(new Date(now.getTime() + 86_400_000).toISOString(), tz);
  if (key === today) return "Today";
  if (key === tomorrow) return "Tomorrow";
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric" }).format(new Date(iso));
}

export function timeLabel(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}

/** "just now", "4 min ago", "2:15 PM", "Dec 3". */
export function ago(iso: string, tz: string, now = Date.now()): string {
  const diff = now - new Date(iso).getTime();
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
  if (dayKey(iso, tz) === dayKey(new Date(now).toISOString(), tz)) return timeLabel(iso, tz);
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(new Date(iso));
}

/** What happened on a call, from the outcome the server recorded. */
export function callOutcome(outcome: string | null, ended: boolean): string {
  if (!ended && !outcome) return "On the line now";
  switch (outcome) {
    case "transferred":
      return "Handed to the front desk";
    case "voicemail":
      return "Left a voicemail";
    case "hangup":
    case "caller_hangup":
    case "completed":
      return "Finished";
    case "silence":
    case "silence_timeout":
      return "Ended after silence";
    case "no_answer":
      return "No answer";
    case null:
    case undefined:
    case "":
      return "Finished";
    default:
      return "Call dropped";
  }
}

/** Friendly names for the services behind each part of the call. */
export function serviceName(kind: "stt" | "llm" | "tts", name: string, model?: string): string {
  const m = (model ?? "").toLowerCase();
  if (kind === "stt") {
    if (name === "deepgram") return `Deepgram ${m.includes("nova-3") ? "Nova-3" : model ?? ""}`.trim();
    if (name === "groq") return "Whisper on Groq";
    return "Test transcriber";
  }
  if (kind === "llm") {
    if (name === "groq") return m.includes("gpt-oss-120b") ? "GPT-OSS 120B on Groq" : `${model} on Groq`;
    if (name === "gemini") return model ? prettyModel(model) : "Gemini";
    if (name === "openai") return model ? prettyModel(model) : "OpenAI";
    return "Scripted test model";
  }
  if (name === "deepgram") return "Deepgram Aura-2";
  if (name === "piper") return "Piper, on this computer";
  if (name === "kokoro") return "Kokoro, on this computer";
  return "Silent (tests)";
}

function prettyModel(model: string): string {
  return model
    .split("-")
    .map((part) => (/^\d/.test(part) ? part : part === "gpt" ? "GPT" : part[0]!.toUpperCase() + part.slice(1)))
    .join(" ")
    .replace("Flash Lite", "Flash-Lite");
}
