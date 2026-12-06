/**
 * WebSocket protocol shared by the web app, the server, and the clinic view.
 * Kept explicit and runtime-validated: a malformed frame should never crash a call.
 */

export type ClientMessage =
  | { type: "call_start"; callerNumber?: string; mode?: "streaming" | "utterance" }
  | {
      type: "audio_utterance";
      turnId: string;
      sampleRate: number;
      encoding: "wav";
    }
  | {
      type: "audio_stream_start";
      sampleRate: number;
      encoding: "s16le";
    }
  | { type: "audio_stream_stop" }
  | { type: "simulate_utterance"; text: string }
  | {
      type: "interrupt";
      utteranceId: string;
      sentenceId: number;
      playedMs: number;
    }
  | { type: "hangup" }
  | { type: "ping"; t: number };

export type ServerMessage =
  | {
      type: "call_started";
      callId: string;
      greeting: string;
      providers: { stt: string; llm: string; tts: string };
      sttMode?: "streaming" | "utterance";
      twilioNumber?: string;
    }
  | {
      type: "stt_interim";
      text: string;
      isFinal: boolean;
    }
  | {
      type: "stt_result";
      turnId: string;
      text: string;
      sttMs: number;
      audioMs: number;
      provider: string;
    }
  | { type: "agent_text"; text: string; kind: "greeting" | "notice" | "reply" }
  | { type: "assistant_start"; utteranceId: string; turnId?: string }
  | { type: "assistant_delta"; utteranceId: string; text: string }
  | {
      type: "tts_start";
      utteranceId: string;
      sentenceId: number;
      /** The words in this stretch of audio, so a client can caption it as it plays. */
      text: string;
      sampleRate: number;
      channels: 1;
      encoding: "s16le";
    }
  | {
      type: "tts_end";
      utteranceId: string;
      sentenceId: number;
      durationMs: number;
      bytes: number;
    }
  | {
      type: "assistant_end";
      utteranceId: string;
      turnId?: string;
      text: string;
      timings: TurnTimings;
    }
  | {
      type: "tool_event";
      callId: string;
      tool: string;
      args: unknown;
      ok: boolean;
      summary: string;
      /** Plain-English description of what happened, for display. */
      label: string;
      ms: number;
      at: string;
    }
  | {
      type: "barge_in_detail";
      utteranceId: string;
      generated: string;
      heard: string;
      playedMs: number;
    }
  | {
      type: "interrupt";
      utteranceId: string;
      sentenceId: number;
      playedMs: number;
    }
  | { type: "call_ended"; callId: string; reason: string }
  | { type: "error"; code: ErrorCode; message: string; recoverable: boolean }
  | { type: "interrupt"; utteranceId: string; acknowledged: boolean }
  | { type: "pong"; t: number };

export type ErrorCode =
  | "bad_protocol"
  | "bad_audio"
  | "stt_failed"
  | "stt_rate_limited"
  | "llm_failed"
  | "llm_rate_limited"
  | "tts_failed"
  | "internal"
  | "not_in_call";

export interface TurnTimings {
  sttMs: number | null;
  llmFirstTokenMs: number | null;
  ttsFirstAudioMs: number | null;
  /** End of caller speech -> first reply audio (a filler counts). */
  totalMs: number | null;
  /** End of caller speech -> first audio of the actual answer (fillers excluded). */
  answerMs?: number | null;
}

export type DecodeResult =
  | { ok: true; message: ClientMessage }
  | { ok: false; error: string };

export function decodeClientMessage(raw: string): DecodeResult {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: "not valid JSON" };
  }
  if (!isRecord(value) || typeof value.type !== "string") {
    return { ok: false, error: "missing message type" };
  }

  switch (value.type) {
    case "call_start": {
      if (value.callerNumber !== undefined && typeof value.callerNumber !== "string") {
        return { ok: false, error: "callerNumber must be a string" };
      }
      if (value.mode !== undefined && value.mode !== "streaming" && value.mode !== "utterance") {
        return { ok: false, error: "mode must be streaming or utterance" };
      }
      return {
        ok: true,
        message:
          value.mode !== undefined
            ? { type: "call_start", callerNumber: value.callerNumber, mode: value.mode }
            : { type: "call_start", callerNumber: value.callerNumber },
      };
    }
    case "audio_utterance": {
      if (typeof value.turnId !== "string" || value.turnId.length === 0) {
        return { ok: false, error: "turnId is required" };
      }
      if (value.encoding !== "wav") return { ok: false, error: "encoding must be wav" };
      if (typeof value.sampleRate !== "number" || value.sampleRate <= 0) {
        return { ok: false, error: "sampleRate must be a positive number" };
      }
      return {
        ok: true,
        message: {
          type: "audio_utterance",
          turnId: value.turnId,
          sampleRate: value.sampleRate,
          encoding: "wav",
        },
      };
    }
    case "audio_stream_start": {
      if (value.encoding !== "s16le") return { ok: false, error: "encoding must be s16le" };
      if (typeof value.sampleRate !== "number" || value.sampleRate <= 0) {
        return { ok: false, error: "sampleRate must be a positive number" };
      }
      return {
        ok: true,
        message: {
          type: "audio_stream_start",
          sampleRate: value.sampleRate,
          encoding: "s16le",
        },
      };
    }
    case "audio_stream_stop":
      return { ok: true, message: { type: "audio_stream_stop" } };
    case "simulate_utterance": {
      if (typeof value.text !== "string" || value.text.trim().length === 0) {
        return { ok: false, error: "text is required" };
      }
      return { ok: true, message: { type: "simulate_utterance", text: value.text.trim().slice(0, 500) } };
    }
    case "interrupt": {
      if (typeof value.utteranceId !== "string" || value.utteranceId.length === 0) {
        return { ok: false, error: "utteranceId is required" };
      }
      if (typeof value.sentenceId !== "number" || value.sentenceId < 0) {
        return { ok: false, error: "sentenceId must be a non-negative number" };
      }
      if (typeof value.playedMs !== "number" || value.playedMs < 0) {
        return { ok: false, error: "playedMs must be a non-negative number" };
      }
      return {
        ok: true,
        message: {
          type: "interrupt",
          utteranceId: value.utteranceId,
          sentenceId: value.sentenceId,
          playedMs: value.playedMs,
        },
      };
    }
    case "hangup":
      return { ok: true, message: { type: "hangup" } };
    case "ping": {
      if (typeof value.t !== "number") return { ok: false, error: "ping.t must be a number" };
      return { ok: true, message: { type: "ping", t: value.t } };
    }
    default:
      return { ok: false, error: `unknown message type: ${value.type}` };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type DashboardEvent =
  | { kind: "call_started"; callId: string; channel?: "browser" | "twilio" | "telnyx"; at: string }
  | {
      kind: "stt_result";
      callId: string;
      turnId: string;
      text: string;
      sttMs: number;
      audioMs: number;
      at: string;
    }
  | {
      kind: "turn_complete";
      callId: string;
      turnId: string;
      text: string;
      sttMs: number | null;
      llmTtftMs: number | null;
      ttsFirstAudioMs: number | null;
      totalMs: number | null;
      toolCalls: number;
      at: string;
    }
  | {
      kind: "tool_call";
      callId: string;
      tool: string;
      ok: boolean;
      ms: number;
      summary: string;
      label: string;
      at: string;
    }
  | {
      kind: "barge_in";
      callId: string;
      utteranceId: string;
      generated: string;
      heard: string;
      playedMs: number;
      at: string;
    }
  | { kind: "clinic_updated"; reason: string; at: string }
  | { kind: "call_ended"; callId: string; reason: string; at: string }
  | { kind: "error"; callId: string | null; code: string; message: string; at: string };

export type DashboardServerMessage =
  | { type: "snapshot"; events: DashboardEvent[] }
  | { type: "event"; event: DashboardEvent };

export const MOCK_GREETING =
  "Hi, thanks for calling Riverside Dental. This is the virtual receptionist. How can I help you today?";
