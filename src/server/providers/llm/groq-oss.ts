import type { LlmEvent, LlmMessage, LlmStreamRequest, LlmToolCall, LlmProvider } from "./types.js";
import { LlmError } from "./types.js";
import { abortableSleep, abortError, isAbortError, retryAfterMs } from "../http.js";
import type { Logger } from "../../logger.js";

export interface GroqOssOptions {
  apiKey: string;
  providerName?: string;
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  logger?: Logger;
}

interface PartialToolCall {
  id?: string;
  name?: string;
  arguments: string;
}

/**
 * OpenAI-compatible chat-completions streaming adapter (Groq Llama/GPT-OSS and Gemini).
 *
 * Tool calls arrive as incremental JSON-string fragments; we accumulate by index
 * and emit them once at the end of the stream, when the arguments are valid JSON.
 * A pre-stream 429 gets one retry that honours retry-after.
 */
export class GroqOssLlm implements LlmProvider {
  readonly name: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  readonly model: string;
  private readonly maxTokens: number;
  private readonly reasoningEffort?: "low" | "medium" | "high";
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly logger?: Logger;

  constructor(options: GroqOssOptions) {
    this.name = options.providerName ?? "groq-gpt-oss";
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.groq.com/openai/v1").replace(/\/$/, "");
    this.model = options.model ?? "llama-3.3-70b-versatile";
    this.maxTokens = options.maxTokens ?? 220;
    this.reasoningEffort = options.reasoningEffort ?? "low";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? abortableSleep;
    this.logger = options.logger;
  }

  async *stream(request: LlmStreamRequest): AsyncIterable<LlmEvent> {
    const body = JSON.stringify(this.buildBody(request));
    let attempt = 0;

    while (true) {
      if (request.signal.aborted) throw abortError();

      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            "content-type": "application/json",
          },
          body,
          signal: request.signal,
        });
      } catch (error) {
        if (isAbortError(error) || request.signal.aborted) throw abortError();
        throw new LlmError(`Groq LLM network error: ${describe(error)}`, "upstream", undefined, true);
      }

      if (response.status === 429) {
        const waitMs = retryAfterMs(response.headers);
        this.logger?.warn("groq llm rate limited", {
          waitMs,
          attempt,
          remainingRequests: response.headers.get("x-ratelimit-remaining-requests"),
        });
        await response.text().catch(() => "");
        // The free tier is 8K tokens/minute. A retry after the advertised
        // window usually succeeds; two retries cover a turn that straddles the
        // minute boundary. Beyond that, fail gracefully instead of hanging.
        if (attempt < 2 && waitMs <= 15_000) {
          await this.sleep(waitMs, request.signal);
          attempt += 1;
          continue;
        }
        throw new LlmError("Groq LLM rate limit exceeded", "rate_limited", 429, true);
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const code =
          response.status === 401 || response.status === 403
            ? "auth"
            : response.status === 400 || response.status === 422
              ? "bad_request"
              : "upstream";
        throw new LlmError(`Groq LLM HTTP ${response.status}: ${text.slice(0, 400)}`, code, response.status);
      }

      const remaining = response.headers.get("x-ratelimit-remaining-tokens");
      if (remaining) this.logger?.debug("groq tokens remaining", { remaining });

      yield* this.consume(response, request.signal);
      return;
    }
  }

  private buildBody(request: LlmStreamRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages.map(toWireMessage),
      stream: true,
      max_completion_tokens: request.maxTokens ?? this.maxTokens,
    };
    if (request.tools.length > 0) {
      body.tools = request.tools;
      body.tool_choice = "auto";
    }
    if (this.model.includes("gpt-oss") && this.reasoningEffort) {
      body.reasoning_effort = this.reasoningEffort;
    }
    return body;
  }

  private async *consume(response: Response, signal: AbortSignal): AsyncIterable<LlmEvent> {
    if (!response.body) throw new LlmError("Groq LLM returned an empty stream", "upstream");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const toolCalls = new Map<number, PartialToolCall>();
    let buffer = "";
    let finishReason: string | null = null;
    let sawDone = false;

    try {
      while (!sawDone) {
        if (signal.aborted) throw abortError();
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          let line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          if (payload === "[DONE]") {
            sawDone = true;
            break;
          }

          let json: {
            choices?: Array<{
              delta?: {
                content?: unknown;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
              finish_reason?: string | null;
            }>;
          };
          try {
            json = JSON.parse(payload);
          } catch {
            continue;
          }

          const choice = json.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta ?? {};
          if (typeof delta.content === "string" && delta.content.length > 0) {
            yield { type: "text", text: delta.content };
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const part of delta.tool_calls) {
              const index = typeof part.index === "number" ? part.index : toolCalls.size;
              const current = toolCalls.get(index) ?? { arguments: "" };
              if (part.id) current.id = part.id;
              if (part.function?.name) current.name = (current.name ?? "") + part.function.name;
              if (part.function?.arguments) current.arguments += part.function.arguments;
              toolCalls.set(index, current);
            }
          }
          if (choice.finish_reason) finishReason = choice.finish_reason;
        }
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw abortError();
      throw new LlmError(`Groq LLM stream failed: ${describe(error)}`, "upstream");
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* already closed */
      }
    }

    for (const [index, call] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!call.name) continue;
      const id = call.id ?? `call_${index}`;
      let args: unknown = {};
      let parseError: string | undefined;
      if (call.arguments.trim()) {
        try {
          args = JSON.parse(call.arguments);
        } catch (error) {
          parseError = error instanceof Error ? error.message : String(error);
          this.logger?.warn("tool arguments were not valid JSON", { tool: call.name, id });
        }
      }
      yield {
        type: "tool_call",
        id,
        name: call.name,
        args,
        rawArguments: call.arguments,
        parseError,
      };
    }

    yield { type: "done", finishReason };
  }
}

function toWireMessage(message: LlmMessage): Record<string, unknown> {
  if (message.role === "assistant") {
    return {
      role: "assistant",
      content: message.content ?? "",
      ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
    };
  }
  return message;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
