export interface LlmToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type LlmMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: LlmToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type LlmEvent =
  | { type: "text"; text: string }
  | {
      type: "tool_call";
      id: string;
      name: string;
      args: unknown;
      rawArguments: string;
      parseError?: string;
    }
  | { type: "done"; finishReason: string | null };

export interface LlmStreamRequest {
  messages: LlmMessage[];
  tools: ToolSchema[];
  signal: AbortSignal;
  maxTokens?: number;
}

export interface LlmProvider {
  readonly name: string;
  stream(request: LlmStreamRequest): AsyncIterable<LlmEvent>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly code: "auth" | "rate_limited" | "bad_request" | "upstream" | "timeout",
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "LlmError";
  }
}
