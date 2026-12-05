import type { WebSocket } from "ws";
import type { DashboardEvent, DashboardServerMessage } from "../../shared/protocol.js";
import type { Logger } from "../logger.js";

const MAX_HISTORY = 200;
const MAX_METRICS = 500;

interface TurnMetric {
  sttMs: number | null;
  llmTtftMs: number | null;
  ttsFirstAudioMs: number | null;
  totalMs: number | null;
  at: string;
}

/** Fan-out hub for the metrics dashboard. Computes p50/p95 from turn metrics. */
export class DashboardHub {
  private readonly clients = new Set<WebSocket>();
  private readonly history: DashboardEvent[] = [];
  private readonly metrics: TurnMetric[] = [];

  constructor(private readonly logger: Logger) {}

  add(socket: WebSocket): void {
    this.clients.add(socket);
    const snapshot: DashboardServerMessage = { type: "snapshot", events: [...this.history] };
    socket.send(JSON.stringify(snapshot));
    socket.on("close", () => this.clients.delete(socket));
    socket.on("error", () => this.clients.delete(socket));
    this.logger.debug("dashboard client connected", { clients: this.clients.size });
  }

  publish(event: DashboardEvent): void {
    this.history.push(event);
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
    if (event.kind === "turn_complete") {
      this.metrics.push({
        sttMs: event.sttMs,
        llmTtftMs: event.llmTtftMs,
        ttsFirstAudioMs: event.ttsFirstAudioMs,
        totalMs: event.totalMs,
        at: event.at,
      });
      if (this.metrics.length > MAX_METRICS) this.metrics.splice(0, this.metrics.length - MAX_METRICS);
    }
    const message: DashboardServerMessage = { type: "event", event };
    const payload = JSON.stringify(message);
    for (const client of this.clients) {
      if (client.readyState === 1) {
        try {
          client.send(payload);
        } catch {
          this.clients.delete(client);
        }
      }
    }
  }

  get size(): number {
    return this.clients.size;
  }

  get snapshot(): DashboardServerMessage {
    return { type: "snapshot", events: [...this.history] };
  }

  get stats(): {
    callCount: number;
    turnCount: number;
    errorCount: number;
    avgSttMs: number | null;
    p50TotalMs: number | null;
    p95TotalMs: number | null;
    p50SttMs: number | null;
    p95SttMs: number | null;
  } {
    let callCount = 0;
    let turnCount = 0;
    let errorCount = 0;
    let sttSum = 0;
    let sttCount = 0;
    const totalTimes: number[] = [];
    const sttTimes: number[] = [];

    for (const event of this.history) {
      if (event.kind === "call_started") callCount += 1;
      if (event.kind === "error") errorCount += 1;
      if (event.kind === "stt_result") {
        turnCount += 1;
        sttSum += event.sttMs;
        sttCount += 1;
        sttTimes.push(event.sttMs);
      }
      if (event.kind === "turn_complete" && event.totalMs !== null) {
        totalTimes.push(event.totalMs);
      }
    }

    const avgSttMs = sttCount > 0 ? Math.round(sttSum / sttCount) : null;
    const p50TotalMs = percentile(totalTimes, 0.5);
    const p95TotalMs = percentile(totalTimes, 0.95);
    const p50SttMs = percentile(sttTimes, 0.5);
    const p95SttMs = percentile(sttTimes, 0.95);

    return { callCount, turnCount, errorCount, avgSttMs, p50TotalMs, p95TotalMs, p50SttMs, p95SttMs };
  }
}

function percentile(values: (number | null)[], p: number): number | null {
  const sorted = values
    .filter((v): v is number => v !== null && v !== undefined)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const index = Math.ceil(p * sorted.length) - 1;
  const safeIndex = Math.max(0, Math.min(index, sorted.length - 1));
  return sorted[safeIndex] ?? null;
}
