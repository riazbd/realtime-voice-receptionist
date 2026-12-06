export interface ToolCall {
  id: string;
  name: string;
  args: unknown;
  rawArguments?: string;
  parseError?: string;
  /** Opaque provider data echoed back with the call (Gemini's thought signature). */
  extraContent?: unknown;
}

export interface ToolContext {
  callId: string;
  turnId: string | null;
  toolCallId: string;
  guardrails: import("../domain/guardrails.js").Guardrails;
  callerNumber: string | undefined;
}

export interface ToolResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  message?: string;
}

export interface ToolExecutor {
  execute(call: ToolCall, context: ToolContext): Promise<ToolResult>;
}

/**
 * Phase 2 stand-in. The model can discover and call tools, but nothing is booked
 * until phase 3 wires PostgreSQL. Returning a structured error (instead of
 * pretending success) is what the guardrail prompt relies on.
 */
export const unavailableTools: ToolExecutor = {
  async execute(call) {
    return {
      ok: false,
      error: "tool_unavailable",
      message: `${call.name} is not connected in this build. Apologize briefly and offer the front desk.`,
    };
  },
};
