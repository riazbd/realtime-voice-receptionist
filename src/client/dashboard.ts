import type { DashboardEvent, DashboardServerMessage } from "../shared/protocol";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

const ui = {
  rows: el<HTMLTableSectionElement>("rows"),
  emptyRow: el<HTMLTableRowElement>("empty-row"),
  livePill: el<HTMLSpanElement>("live-pill"),
  liveText: el<HTMLSpanElement>("live-text"),
  calls: el<HTMLDivElement>("stat-calls"),
  turns: el<HTMLDivElement>("stat-turns"),
  stt: el<HTMLDivElement>("stat-stt"),
  sttNote: el<HTMLDivElement>("stat-stt-note"),
  p50Total: el<HTMLDivElement>("stat-p50-total"),
  p95Total: el<HTMLDivElement>("stat-p95-total"),
  errors: el<HTMLDivElement>("stat-errors"),
  providers: el<HTMLSpanElement>("providers"),
};

const MAX_ROWS = 200;
let calls = 0;
let turns = 0;
let errors = 0;
let sttTotal = 0;
let lastStt = 0;
const totalTimes: number[] = [];
const sttTimes: number[] = [];

function resetEmpty(): void {
  if (ui.emptyRow.isConnected) ui.emptyRow.remove();
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function msOrDash(ms: number | null | undefined): string {
  return ms !== null && ms !== undefined ? `${ms} ms` : "—";
}

function tag(kind: DashboardEvent["kind"], label: string): HTMLSpanElement {
  const span = document.createElement("span");
  const cls =
    kind === "stt_result"
      ? "stt"
      : kind === "turn_complete"
        ? "turn"
        : kind === "call_started"
          ? "call"
          : kind === "tool_call"
            ? "stt"
            : kind === "barge_in"
              ? "turn"
              : kind === "call_ended" || kind === "clinic_updated"
                ? "end"
                : "error";
  span.className = `tag ${cls}`;
  span.textContent = label;
  return span;
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil(p * sorted.length) - 1;
  const safeIndex = Math.max(0, Math.min(index, sorted.length - 1));
  return sorted[safeIndex] ?? null;
}

function refreshStats(): void {
  const p50Total = percentile(totalTimes, 0.5);
  const p95Total = percentile(totalTimes, 0.95);
  const p50Stt = percentile(sttTimes, 0.5);
  const p95Stt = percentile(sttTimes, 0.95);
  const avgStt = turns ? Math.round(sttTotal / turns) : null;

  ui.calls.textContent = String(calls);
  ui.turns.textContent = String(turns);
  ui.errors.textContent = String(errors);
  ui.stt.textContent = avgStt !== null ? `${avgStt} ms` : "—";
  ui.sttNote.textContent = turns ? `last: ${lastStt} ms · p50: ${msOrDash(p50Stt)} · p95: ${msOrDash(p95Stt)}` : "last: —";
  ui.p50Total.textContent = msOrDash(p50Total);
  ui.p95Total.textContent = msOrDash(p95Total);
}

function addRow(event: DashboardEvent): void {
  resetEmpty();
  const row = document.createElement("tr");

  const time = document.createElement("td");
  time.className = "num muted";
  time.textContent = formatTime(event.at);

  const eventCell = document.createElement("td");
  const label =
    event.kind === "stt_result"
      ? "transcript"
      : event.kind === "turn_complete"
        ? "turn complete"
        : event.kind === "tool_call"
          ? `tool: ${event.tool}`
          : event.kind === "barge_in"
            ? "barge-in"
            : event.kind === "clinic_updated"
              ? "clinic updated"
              : event.kind === "call_started"
                ? "call started"
                : event.kind === "call_ended"
                  ? "call ended"
                  : "error";
  eventCell.appendChild(tag(event.kind, label));

  const callCell = document.createElement("td");
  callCell.className = "mono";
  const cid = "callId" in event ? event.callId : null;
  callCell.textContent = cid ? cid.slice(0, 8) : "—";
  if (cid) callCell.title = cid;

  const detail = document.createElement("td");
  detail.style.maxWidth = "520px";
  if (event.kind === "stt_result") detail.textContent = event.text || "(no speech)";
  else if (event.kind === "turn_complete") detail.textContent = event.text || "(no speech)";
  else if (event.kind === "tool_call") detail.textContent = `${event.ok ? "ok" : "err"} (${event.ms} ms): ${event.summary}`;
  else if (event.kind === "barge_in") detail.textContent = `heard "${event.heard}" of "${event.generated}" (${event.playedMs} ms)`;
  else if (event.kind === "clinic_updated") detail.textContent = event.reason;
  else if (event.kind === "call_ended") detail.textContent = event.reason;
  else if (event.kind === "error") detail.textContent = `${event.code}: ${event.message}`;
  else detail.textContent = `call connected (${event.channel ?? "browser"})`;

  const stt = document.createElement("td");
  stt.className = "num";
  const sttMsValue = (event.kind === "stt_result" || event.kind === "turn_complete")
    ? (event as { sttMs: number | null }).sttMs
    : null;
  stt.textContent = msOrDash(sttMsValue as number | null);

  const llmTtft = document.createElement("td");
  llmTtft.className = "num muted";
  llmTtft.textContent = msOrDash((event.kind === "turn_complete" ? event.llmTtftMs : null) as number | null);

  const ttsAudio = document.createElement("td");
  ttsAudio.className = "num muted";
  ttsAudio.textContent = msOrDash((event.kind === "turn_complete" ? event.ttsFirstAudioMs : null) as number | null);

  const total = document.createElement("td");
  total.className = "num";
  total.textContent = msOrDash((event.kind === "turn_complete" ? event.totalMs : null) as number | null);

  row.append(time, eventCell, callCell, detail, stt, llmTtft, ttsAudio, total);
  ui.rows.prepend(row);

  while (ui.rows.children.length > MAX_ROWS) {
    ui.rows.lastElementChild?.remove();
  }
}

function applyEvent(event: DashboardEvent): void {
  addRow(event);
  if (event.kind === "call_started") calls += 1;
  if (event.kind === "error") errors += 1;
  if (event.kind === "stt_result") {
    turns += 1;
    sttTotal += event.sttMs;
    lastStt = event.sttMs;
    sttTimes.push(event.sttMs);
  }
  if (event.kind === "turn_complete" && event.totalMs !== null) {
    totalTimes.push(event.totalMs);
  }
  refreshStats();
}

function applySnapshot(events: DashboardEvent[]): void {
  // Clear existing rows
  while (ui.rows.firstChild) {
    ui.rows.removeChild(ui.rows.firstChild);
  }
  calls = 0;
  turns = 0;
  errors = 0;
  sttTotal = 0;
  lastStt = 0;
  totalTimes.length = 0;
  sttTimes.length = 0;

  for (const event of events) {
    if (event.kind === "call_started") calls += 1;
    if (event.kind === "error") errors += 1;
    if (event.kind === "stt_result") {
      turns += 1;
      sttTotal += event.sttMs;
      lastStt = event.sttMs;
      sttTimes.push(event.sttMs);
    }
    if (event.kind === "turn_complete" && event.totalMs !== null) {
      totalTimes.push(event.totalMs);
    }
  }
  refreshStats();

  for (const event of events.slice().reverse()) {
    addRow(event);
  }
}

function connect(): void {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(`${scheme}://${location.host}/ws/dashboard`);

  socket.addEventListener("open", () => {
    ui.livePill.dataset.state = "connected";
    ui.liveText.textContent = "Live";
  });

  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    let message: DashboardServerMessage;
    try {
      message = JSON.parse(event.data) as DashboardServerMessage;
    } catch {
      return;
    }
    if (message.type === "snapshot") {
      applySnapshot(message.events);
    } else if (message.type === "event") {
      applyEvent(message.event);
    }
  });

  socket.addEventListener("close", () => {
    ui.livePill.dataset.state = "error";
    ui.liveText.textContent = "Reconnecting";
    window.setTimeout(connect, 1500);
  });

  socket.addEventListener("error", () => socket.close());
}

connect();

void fetch("/api/health")
  .then((response) => (response.ok ? response.json() : null))
  .then(
    (
      health:
        | {
            clinic?: string;
            providers?: { stt?: { name?: string; model?: string }; llm?: { model?: string }; tts?: { model?: string } };
          }
        | null,
    ) => {
      if (!health?.providers) return;
      const stt = health.providers.stt;
      ui.providers.textContent = [stt?.name, stt?.model].filter(Boolean).join(" / ");
      ui.providers.title = JSON.stringify(health.providers, null, 2);
    },
  )
  .catch(() => {
    /* keep defaults */
  });
