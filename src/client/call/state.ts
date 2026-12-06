import type { TurnTimings } from "../../shared/protocol";
import type { EngineEvent } from "./engine";

export interface SpokenSentence {
  id: number;
  text: string;
  /** performance.now() when this sentence became audible. */
  at: number;
  /** Audio length, once all of it has arrived. */
  ms: number | null;
}

export type Entry =
  | { kind: "caller"; id: string; text: string; typed: boolean }
  | {
      kind: "riley";
      id: string;
      /** What has been heard so far, sentence by sentence, in time with the audio. */
      sentences: SpokenSentence[];
      /** Everything Riley wrote, including text not spoken yet. */
      written: string;
      done: boolean;
      heardInMs: number | null;
      /** Set when the caller talked over Riley: only `heard` reached them. */
      cut: { heard: string } | null;
      /** What she did while answering (checked the schedule, booked...), in order. */
      actions: Action[];
    }
  | { kind: "activity"; id: string; tool: string; label: string; ok: boolean };

export interface Action {
  id: string;
  tool: string;
  label: string;
  ok: boolean;
}

export interface ReplySpeed {
  id: string;
  heardInMs: number | null;
  timings: TurnTimings | null;
}

export interface Notice {
  id: number;
  tone: "info" | "warn" | "error";
  message: string;
}

export interface CallState {
  status: "idle" | "connecting" | "live" | "ended";
  endReason: string | null;
  mic: "off" | "starting" | "on" | "blocked";
  youSpeaking: boolean;
  playing: boolean;
  /** The caller has spoken and Riley hasn't started answering yet. */
  awaiting: boolean;
  interim: string;
  entries: Entry[];
  providers: { stt: string; llm: string; tts: string; streaming: boolean } | null;
  startedAt: number | null;
  /** Reply speeds for this browser session (kept across calls). */
  speeds: ReplySpeed[];
  notices: Notice[];
}

export type Phase = "idle" | "connecting" | "listening" | "you" | "thinking" | "speaking" | "ended";

export type CallAction =
  | { type: "engine"; event: EngineEvent }
  | { type: "begin"; at: number }
  | { type: "dismiss"; id: number };

export const initialCallState: CallState = {
  status: "idle",
  endReason: null,
  mic: "off",
  youSpeaking: false,
  playing: false,
  awaiting: false,
  interim: "",
  entries: [],
  providers: null,
  startedAt: null,
  speeds: [],
  notices: [],
};

export function phaseOf(state: CallState): Phase {
  if (state.status !== "live") return state.status === "connecting" ? "connecting" : state.status === "ended" ? "ended" : "idle";
  if (state.playing) return "speaking";
  if (state.youSpeaking || state.interim) return "you";
  if (state.awaiting) return "thinking";
  return "listening";
}

let noticeIds = 0;

export function callReducer(state: CallState, action: CallAction): CallState {
  if (action.type === "begin") {
    return { ...initialCallState, status: "connecting", startedAt: action.at, speeds: state.speeds };
  }
  if (action.type === "dismiss") {
    return { ...state, notices: state.notices.filter((n) => n.id !== action.id) };
  }

  const e = action.event;
  switch (e.type) {
    case "status":
      if (e.status === "ended") {
        return { ...state, status: "ended", endReason: e.reason ?? null, playing: false, youSpeaking: false, awaiting: false, interim: "" };
      }
      return { ...state, status: e.status };
    case "mic":
      return { ...state, mic: e.mic };
    case "providers":
      return { ...state, providers: { stt: e.stt, llm: e.llm, tts: e.tts, streaming: e.streaming } };
    case "you-speaking":
      return { ...state, youSpeaking: e.speaking };
    case "interim":
      return { ...state, interim: e.text };
    case "caller":
      return {
        ...state,
        interim: "",
        youSpeaking: false,
        awaiting: true,
        entries: [...state.entries, { kind: "caller", id: e.turnId, text: e.text, typed: e.typed }],
      };
    case "reply-start":
      if (state.entries.some((x) => x.kind === "riley" && x.id === e.utteranceId)) return state;
      return {
        ...state,
        entries: [
          ...state.entries,
          { kind: "riley", id: e.utteranceId, sentences: [], written: "", done: false, heardInMs: null, cut: null, actions: [] },
        ],
      };
    case "reply-text":
      return updateRiley(state, e.utteranceId, (r) => ({ ...r, written: r.written + e.delta }));
    case "sentence": {
      const next = updateRiley(state, e.utteranceId, (r) =>
        r.cut || r.sentences.some((s) => s.id === e.sentenceId)
          ? r
          : { ...r, sentences: [...r.sentences, { id: e.sentenceId, text: e.text, at: e.at, ms: null }] },
      );
      return { ...next, awaiting: false };
    }
    case "sentence-length":
      return updateRiley(state, e.utteranceId, (r) => ({
        ...r,
        sentences: r.sentences.map((s) => (s.id === e.sentenceId ? { ...s, ms: e.ms } : s)),
      }));
    case "heard-in":
      return {
        ...updateRiley(state, e.utteranceId, (r) => ({ ...r, heardInMs: e.ms })),
        speeds: upsertSpeed(state.speeds, e.utteranceId, { heardInMs: e.ms }),
      };
    case "reply-end": {
      const next = updateRiley(state, e.utteranceId, (r) => ({ ...r, done: true, written: e.text || r.written }));
      const isAnswer = e.answer && e.timings.totalMs !== null;
      return {
        ...next,
        awaiting: false,
        speeds: isAnswer ? upsertSpeed(next.speeds, e.utteranceId, { timings: e.timings }) : next.speeds,
      };
    }
    case "activity": {
      // Belongs to the reply in progress, so it reads as part of that answer.
      const action = { id: e.id, tool: e.tool, label: e.label, ok: e.ok };
      const open = [...state.entries].reverse().find((x) => x.kind === "riley" && !x.done && !x.cut);
      if (open) return updateRiley(state, open.id, (r) => ({ ...r, actions: [...r.actions, action] }));
      return { ...state, entries: [...state.entries, { kind: "activity", ...action }] };
    }
    case "interrupted":
      return updateRiley(state, e.utteranceId, (r) => ({ ...r, cut: { heard: e.heard }, done: true }));
    case "playing":
      return { ...state, playing: e.playing };
    case "notice": {
      const notices = [...state.notices, { id: ++noticeIds, tone: e.tone, message: e.message }].slice(-3);
      return { ...state, notices };
    }
    default:
      return state;
  }
}

function updateRiley(
  state: CallState,
  id: string,
  fn: (entry: Extract<Entry, { kind: "riley" }>) => Extract<Entry, { kind: "riley" }>,
): CallState {
  let changed = false;
  const entries = state.entries.map((entry) => {
    if (entry.kind !== "riley" || entry.id !== id) return entry;
    const next = fn(entry);
    if (next !== entry) changed = true;
    return next;
  });
  return changed ? { ...state, entries } : state;
}

function upsertSpeed(speeds: ReplySpeed[], id: string, patch: Partial<ReplySpeed>): ReplySpeed[] {
  const existing = speeds.find((s) => s.id === id);
  if (existing) return speeds.map((s) => (s.id === id ? { ...s, ...patch } : s));
  return [...speeds, { id, heardInMs: null, timings: null, ...patch }].slice(-50);
}

/** Every action taken during the call, wherever it is shown. */
export function allActions(entries: Entry[]): Action[] {
  return entries.flatMap((e) =>
    e.kind === "riley" ? e.actions : e.kind === "activity" ? [{ id: e.id, tool: e.tool, label: e.label, ok: e.ok }] : [],
  );
}

/** The text to show for a Riley line: what was spoken, or what was written if there was no audio. */
export function rileyLine(entry: Extract<Entry, { kind: "riley" }>): string {
  if (entry.cut) return entry.written;
  if (entry.sentences.length) return joinSpoken(entry.sentences.map((s) => s.text));
  return entry.done ? entry.written : "";
}

/** Join spoken pieces back into one line; a clause cut after a dash rejoins without a space. */
export function joinSpoken(parts: string[]): string {
  return parts.reduce((line, part) => (!line ? part : line.endsWith("—") ? line + part : `${line} ${part}`), "");
}

/** Median and 95th percentile, nearest-rank. */
export function percentiles(values: number[]): { p50: number; p95: number } | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const at = (p: number) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))]!;
  return { p50: at(0.5), p95: at(0.95) };
}
