/**
 * Small HTTP helpers shared by provider adapters. Keeping 429 handling here means
 * every provider gets identical retry-after behaviour.
 */

export const DEFAULT_MAX_RETRY_WAIT_MS = 8_000;

/**
 * Parse `retry-after` (seconds or HTTP date). Clamped so a misconfigured or
 * hostile header cannot stall a live phone call.
 */
export function retryAfterMs(
  headers: Headers,
  { capMs = DEFAULT_MAX_RETRY_WAIT_MS, fallbackMs = 1_500 } = {},
): number {
  const raw = headers.get("retry-after");
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.round(seconds * 1000), capMs);
    }
    const date = Date.parse(raw);
    if (!Number.isNaN(date)) {
      return Math.min(Math.max(0, date - Date.now()), capMs);
    }
  }

  const reset = headers.get("x-ratelimit-reset-requests");
  if (reset) {
    const parsed = parseDuration(reset);
    if (parsed !== null) return Math.min(parsed, capMs);
  }
  return Math.min(fallbackMs, capMs);
}

/** Groq returns durations like "2m59.56s", "7.66s", "1.5m". */
export function parseDuration(input: string): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
  let total = 0;
  let matched = false;
  for (const match of trimmed.matchAll(re)) {
    matched = true;
    const value = Number(match[1]);
    switch ((match[2] ?? "").toLowerCase()) {
      case "h":
        total += value * 3_600_000;
        break;
      case "m":
        total += value * 60_000;
        break;
      case "s":
        total += value * 1_000;
        break;
      case "ms":
        total += value;
        break;
    }
  }
  return matched ? Math.round(total) : null;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * Combine a caller signal with a timeout. `dispose()` must be called to clear
 * the timer; otherwise a quiet server keeps an event-loop timer alive.
 */
export function linkTimeout(
  parent: AbortSignal,
  ms: number,
): { signal: AbortSignal; timedOut: () => boolean; dispose: () => void } {
  const controller = new AbortController();
  let didTimeout = false;
  const onAbort = () => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, ms);

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    dispose: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onAbort);
    },
  };
}
