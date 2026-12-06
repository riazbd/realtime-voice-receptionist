import type { LlmEvent, LlmProvider, LlmStreamRequest } from "./types.js";
import { LlmError } from "./types.js";
import type { Logger } from "../../logger.js";

export interface FallbackLlmOptions {
  /** How long to stay on the fallback after the primary is rate limited. */
  rateLimitCooldownMs?: number;
  /** ... or after any other failure (outage, timeout, bad key). */
  errorCooldownMs?: number;
  now?: () => number;
  logger?: Logger;
}

/**
 * Two LLMs behind one interface. A request goes to the primary; if the primary fails
 * before producing any event (free-tier 429, outage, network), the same request goes
 * to the fallback, so the caller hears an answer instead of an apology. After a
 * failure the primary is skipped for a cooldown, so later turns don't pay for a
 * request that will fail again.
 *
 * Once the primary has produced output, its errors are not retried: part of the
 * answer may already be spoken, and repeating it would be worse than stopping.
 */
export class FallbackLlm implements LlmProvider {
  readonly name: string;
  private readonly rateLimitCooldownMs: number;
  private readonly errorCooldownMs: number;
  private readonly now: () => number;
  private readonly logger?: Logger;
  private primaryBlockedUntil = 0;

  constructor(
    private readonly primary: LlmProvider,
    private readonly fallback: LlmProvider,
    options: FallbackLlmOptions = {},
  ) {
    this.name = `${primary.name}+${fallback.name}`;
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? 60_000;
    this.errorCooldownMs = options.errorCooldownMs ?? 20_000;
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
  }

  async *stream(request: LlmStreamRequest): AsyncIterable<LlmEvent> {
    if (this.now() < this.primaryBlockedUntil) {
      yield* this.fallback.stream(request);
      return;
    }

    let emitted = false;
    try {
      for await (const event of this.primary.stream(request)) {
        emitted = true;
        yield event;
      }
      return;
    } catch (error) {
      if (emitted || request.signal.aborted || isAbortError(error)) throw error;
      const rateLimited = error instanceof LlmError && error.code === "rate_limited";
      this.primaryBlockedUntil = this.now() + (rateLimited ? this.rateLimitCooldownMs : this.errorCooldownMs);
      this.logger?.warn("primary LLM failed before output; using fallback", {
        primary: this.primary.name,
        fallback: this.fallback.name,
        code: error instanceof LlmError ? error.code : undefined,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    yield* this.fallback.stream(request);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
