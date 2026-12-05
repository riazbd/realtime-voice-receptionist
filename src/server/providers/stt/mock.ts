import type { SttProvider, SttRequest, SttResult } from "./types.js";
import { abortError } from "../http.js";

/**
 * Deterministic STT for tests and offline demos. Enabled with STT_PROVIDER=mock.
 * `delayMs` simulates provider latency so the UI's "thinking" state is exercised.
 */
export class MockStt implements SttProvider {
  readonly name = "mock-stt";
  readonly model = "mock";
  private index = 0;

  constructor(
    private readonly options: {
      text?: string;
      lines?: string[];
      delayMs?: number;
    } = {},
  ) {}

  async transcribe({ signal }: SttRequest): Promise<SttResult> {
    const started = performance.now();
    const delayMs = this.options.delayMs ?? 40;
    if (delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(abortError());
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (signal.aborted) throw abortError();

    const lines = this.options.lines ?? [
      "Hi, I'd like to book a cleaning next week.",
      "My name is Jordan Ellis, and my number is 555 0142.",
      "Thursday afternoon would be great.",
    ];
    const text =
      this.options.text ??
      lines[this.index++ % lines.length] ??
      "I'd like to book an appointment.";
    return { text, ms: Math.round(performance.now() - started) };
  }
}
