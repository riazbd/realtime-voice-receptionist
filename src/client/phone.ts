import { MicVAD } from "@ricky0123/vad-web";
import { encodeWav, TARGET_SAMPLE_RATE } from "../shared/wav";
import type { DashboardServerMessage, ServerMessage, TurnTimings } from "../shared/protocol";
import { PcmPlayer } from "./player";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node as T;
}

const ui = {
  callBtn: el<HTMLButtonElement>("call-btn"),
  hangupBtn: el<HTMLButtonElement>("hangup-btn"),
  waveform: el<HTMLCanvasElement>("waveform"),
  timer: el<HTMLDivElement>("timer"),
  timerLabel: el<HTMLDivElement>("timer-label"),
  statusPill: el<HTMLSpanElement>("status-pill"),
  statusText: el<HTMLSpanElement>("status-text"),
  callId: el<HTMLSpanElement>("call-id"),
  vadState: el<HTMLSpanElement>("vad-state"),
  micState: el<HTMLSpanElement>("mic-state"),
  providers: el<HTMLSpanElement>("providers"),
  transcript: el<HTMLDivElement>("transcript"),
  empty: el<HTMLDivElement>("empty"),
  turnCount: el<HTMLSpanElement>("turn-count"),
  toasts: el<HTMLDivElement>("toasts"),
  interimBar: el<HTMLDivElement>("interim-bar"),
  interimText: el<HTMLSpanElement>("interim-text"),
  twilioBadge: el<HTMLSpanElement>("twilio-badge"),
  healthStt: el<HTMLSpanElement>("health-stt"),
  healthLlm: el<HTMLSpanElement>("health-llm"),
  healthTts: el<HTMLSpanElement>("health-tts"),
  healthDb: el<HTMLSpanElement>("health-db"),
  healthTwilio: el<HTMLSpanElement>("health-twilio"),
  bargeInBtn: el<HTMLButtonElement>("bargein-btn"),
  simForm: el<HTMLFormElement>("sim-form"),
  simInput: el<HTMLInputElement>("sim-input"),
  simSend: el<HTMLButtonElement>("sim-send"),
  outboundForm: el<HTMLFormElement>("outbound-form"),
  outboundPhone: el<HTMLInputElement>("outbound-phone"),
  outboundBtn: el<HTMLButtonElement>("outbound-btn"),
  dbStatus: el<HTMLParagraphElement>("db-status"),
  apptsRows: el<HTMLTableSectionElement>("appts-rows"),
  commsRows: el<HTMLTableSectionElement>("comms-rows"),
  callsRows: el<HTMLTableSectionElement>("calls-rows"),
  countAppts: el<HTMLSpanElement>("count-appts"),
  countComms: el<HTMLSpanElement>("count-comms"),
  countCalls: el<HTMLSpanElement>("count-calls"),
  kpiP50: el<HTMLElement>("kpi-p50"),
  kpiP95: el<HTMLElement>("kpi-p95"),
  kpiStt: el<HTMLElement>("kpi-stt"),
  waterfallList: el<HTMLDivElement>("waterfall-list"),
  bargeInBox: el<HTMLDivElement>("bargein-box"),
  toolLog: el<HTMLDivElement>("tool-log"),
};

interface StreamingBubble {
  element: HTMLElement;
  textElement: HTMLElement;
  text: string;
}

interface ClinicStateResponse {
  dbConnected: boolean;
  appointments: Array<{
    id: string;
    provider_name: string;
    patient_name: string;
    patient_phone: string;
    starts_at: string;
    status: string;
    reason: string;
  }>;
  messages: Array<{ id: string; name: string; phone: string; message: string; status: string }>;
  smsOutbox: Array<{ id: string; phone: string; message: string; status: string }>;
  calls: Array<{ id: string; caller_number: string | null; outcome: string | null; failure_count: number }>;
  stats: {
    avgSttMs: number | null;
    p50TotalMs: number | null;
    p95TotalMs: number | null;
  };
}

let socket: WebSocket | null = null;
let dashboardSocket: WebSocket | null = null;
let vad: MicVAD | null = null;
let audioCtx: AudioContext | null = null;
let micStream: MediaStream | null = null;
let micAnalyser: AnalyserNode | null = null;
let streamNode: ScriptProcessorNode | null = null;
let player: PcmPlayer | null = null;
let waveformRaf: number | null = null;
let callActive = false;
let sttMode: "streaming" | "utterance" = "utterance";
let callStartedAt = 0;
let callTimer: number | null = null;
let turns = 0;
let pendingTurns = 0;
let suppressMic = false;
let resumeTimer: number | null = null;
const pendingBubbles = new Map<string, HTMLElement>();
const streams = new Map<string, StreamingBubble>();
let currentUtteranceId: string | null = null;
let currentSentenceId = 0;

const totalTimes: number[] = [];
const sttTimes: number[] = [];

declare global {
  interface Window {
    __callDebug?: { scheduledMs: () => number; suppressed: () => boolean };
  }
}

type StatusState = "idle" | "connecting" | "connected" | "listening" | "busy" | "error";

function setStatus(state: StatusState, text: string): void {
  ui.statusPill.dataset.state = state === "connecting" ? "busy" : state;
  ui.statusText.textContent = text;
}

function setVadState(text: string): void {
  ui.vadState.textContent = text;
}

function showToast(message: string, kind: "info" | "error" | "warn" = "info"): void {
  const toast = document.createElement("div");
  toast.className = `toast ${kind === "info" ? "" : kind}`.trim();
  toast.textContent = message;
  ui.toasts.appendChild(toast);
  window.setTimeout(() => toast.remove(), 6500);
}

function setDemoControlsEnabled(enabled: boolean): void {
  ui.simSend.disabled = !enabled;
  ui.bargeInBtn.disabled = !enabled || currentUtteranceId === null;
  document.querySelectorAll<HTMLButtonElement>(".preset-btn[data-text]").forEach((btn) => {
    btn.disabled = !enabled;
  });
}

function startTimer(): void {
  callStartedAt = Date.now();
  ui.timer.textContent = "00:00";
  ui.timerLabel.textContent = "In call";
  callTimer = window.setInterval(() => {
    const seconds = Math.floor((Date.now() - callStartedAt) / 1000);
    const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
    const ss = String(seconds % 60).padStart(2, "0");
    ui.timer.textContent = `${mm}:${ss}`;
  }, 500);
}

function stopTimer(): void {
  if (callTimer !== null) window.clearInterval(callTimer);
  callTimer = null;
}

function clearEmpty(): void {
  if (ui.empty && ui.empty.isConnected) ui.empty.remove();
}

function scrollTranscript(): void {
  ui.transcript.scrollTop = ui.transcript.scrollHeight;
}

function addBubble(who: "caller" | "assistant", text: string): HTMLElement {
  clearEmpty();
  const bubble = document.createElement("div");
  bubble.className = `bubble ${who}`;

  const label = document.createElement("div");
  label.className = "who";
  label.textContent = who === "caller" ? "Caller" : "Receptionist";

  const body = document.createElement("div");
  body.className = "text";
  body.textContent = text;

  bubble.append(label, body);
  ui.transcript.appendChild(bubble);
  scrollTranscript();
  return bubble;
}

function addToolChip(tool: string, ok: boolean, summary: string, ms: number): void {
  clearEmpty();
  const chip = document.createElement("div");
  chip.className = "bubble tool-chip";
  chip.textContent = `${ok ? "✓" : "✕"} ${tool} (${ms} ms) — ${summary}`;
  ui.transcript.appendChild(chip);
  scrollTranscript();

  const item = document.createElement("div");
  item.className = "tool-item";
  const head = document.createElement("div");
  head.className = "tool-item-head";
  const name = document.createElement("span");
  name.textContent = `${ok ? "✓" : "✕"} ${tool}`;
  const dur = document.createElement("span");
  dur.className = "mono muted";
  dur.textContent = `${ms} ms`;
  head.append(name, dur);

  const detail = document.createElement("div");
  detail.className = "muted";
  detail.textContent = summary;

  item.append(head, detail);
  const emptyNote = ui.toolLog.querySelector(".empty-note");
  if (emptyNote) emptyNote.remove();
  ui.toolLog.prepend(item);
}

function startAssistantBubble(utteranceId: string): void {
  const bubble = addBubble("assistant", "…");
  bubble.classList.add("pending");
  const textElement = bubble.querySelector(".text") as HTMLElement | null;
  if (!textElement) return;
  streams.set(utteranceId, { element: bubble, textElement, text: "" });
}

function appendAssistantText(utteranceId: string, delta: string): void {
  const stream = streams.get(utteranceId);
  if (!stream) return;
  stream.text += delta;
  stream.element.classList.remove("pending");
  stream.textElement.textContent = stream.text;
  scrollTranscript();
}

function finishAssistantBubble(utteranceId: string, text: string, timings: TurnTimings): void {
  const stream = streams.get(utteranceId);
  if (!stream) return;
  const finalText = text || stream.text || "…";
  stream.textElement.textContent = finalText;
  stream.element.classList.remove("pending");
  stream.element.dataset.done = "true";

  const info = document.createElement("div");
  info.className = "info";
  info.textContent = formatTimings(timings);
  if (info.textContent) stream.element.appendChild(info);
  streams.delete(utteranceId);
  scrollTranscript();

  if (timings.totalMs !== null) {
    totalTimes.push(timings.totalMs);
    if (timings.sttMs !== null) sttTimes.push(timings.sttMs);
    addWaterfallRow(timings);
    refreshMiniKpis();
  }
}

function formatTimings(timings: TurnTimings): string {
  const parts: string[] = [];
  if (timings.sttMs !== null) parts.push(`STT ${timings.sttMs} ms`);
  if (timings.llmFirstTokenMs !== null) parts.push(`LLM ${timings.llmFirstTokenMs} ms`);
  if (timings.ttsFirstAudioMs !== null) parts.push(`TTS ${timings.ttsFirstAudioMs} ms`);
  if (timings.totalMs !== null) parts.push(`Total ${timings.totalMs} ms`);
  return parts.join(" · ");
}

function addWaterfallRow(timings: TurnTimings): void {
  const stt = timings.sttMs ?? 0;
  const llm = timings.llmFirstTokenMs ?? 0;
  const tts = timings.ttsFirstAudioMs ?? 0;
  const sum = Math.max(1, stt + llm + tts);

  const emptyNote = ui.waterfallList.querySelector(".empty-note");
  if (emptyNote) emptyNote.remove();

  const row = document.createElement("div");
  row.className = "wf-row";
  const meta = document.createElement("div");
  meta.className = "wf-meta";
  meta.innerHTML = `<span>STT ${stt} · LLM ${llm} · TTS ${tts}</span><strong>${timings.totalMs ?? sum} ms</strong>`;

  const bar = document.createElement("div");
  bar.className = "wf-bar";
  bar.innerHTML = `
    <div class="wf-seg-stt" style="width:${(stt / sum) * 100}%"></div>
    <div class="wf-seg-llm" style="width:${(llm / sum) * 100}%"></div>
    <div class="wf-seg-tts" style="width:${(tts / sum) * 100}%"></div>
  `;
  row.append(meta, bar);
  ui.waterfallList.prepend(row);
  while (ui.waterfallList.children.length > 10) {
    ui.waterfallList.lastElementChild?.remove();
  }
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1));
  return sorted[idx] ?? null;
}

function refreshMiniKpis(): void {
  const p50 = percentile(totalTimes, 0.5);
  const p95 = percentile(totalTimes, 0.95);
  const avgStt = sttTimes.length ? Math.round(sttTimes.reduce((a, b) => a + b, 0) / sttTimes.length) : null;
  ui.kpiP50.textContent = p50 !== null ? `${p50} ms` : "—";
  ui.kpiP95.textContent = p95 !== null ? `${p95} ms` : "—";
  ui.kpiStt.textContent = avgStt !== null ? `${avgStt} ms` : "—";
}

function renderBargeInDetail(generated: string, heard: string, playedMs: number): void {
  ui.bargeInBox.innerHTML = "";
  const gen = document.createElement("div");
  gen.className = "diff-block";
  gen.innerHTML = `<strong>Generated before abort</strong>`;
  const genText = document.createElement("div");
  genText.textContent = generated || "—";
  gen.appendChild(genText);

  const hrd = document.createElement("div");
  hrd.className = "diff-block";
  hrd.innerHTML = `<strong>Heard &amp; kept in LLM history (${Math.round(playedMs)} ms played)</strong>`;
  const hrdText = document.createElement("div");
  hrdText.textContent = heard || "(nothing heard — aborted immediately)";
  hrd.appendChild(hrdText);

  ui.bargeInBox.append(gen, hrd);
}

function pendingBubble(turnId: string): void {
  const bubble = addBubble("caller", "Transcribing");
  bubble.classList.add("pending");
  const dots = document.createElement("span");
  dots.className = "dots";
  dots.innerHTML = "<span></span><span></span><span></span>";
  bubble.querySelector(".text")?.appendChild(dots);
  pendingBubbles.set(turnId, bubble);
}

function resolvePending(turnId: string): void {
  const bubble = pendingBubbles.get(turnId);
  if (bubble) {
    bubble.remove();
    pendingBubbles.delete(turnId);
  }
}

function windowUrl(path: string): string {
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}${path}`;
}

async function ensureAudio(): Promise<void> {
  if (!audioCtx) {
    audioCtx = new AudioContext({ latencyHint: "interactive" });
    player = new PcmPlayer(audioCtx);
    window.__callDebug = {
      scheduledMs: () => player?.scheduledMs ?? 0,
      suppressed: () => suppressMic,
    };
  }
  if (audioCtx.state === "suspended") await audioCtx.resume();
}

function scheduleMicResume(): void {
  if (resumeTimer !== null) window.clearTimeout(resumeTimer);
  const wait = (player?.remainingMs() ?? 0) + 350;
  resumeTimer = window.setTimeout(() => {
    resumeTimer = null;
    suppressMic = false;
    if (!callActive) return;
    setStatus("connected", "Connected");
    setVadState(sttMode === "streaming" ? "streaming PCM" : "listening for speech");
  }, Math.max(0, wait));
}

async function handleBargeIn(): Promise<void> {
  if (!socket || socket.readyState !== WebSocket.OPEN || !currentUtteranceId) return;
  const playedMs = player?.stopAll() ?? 0;
  socket.send(
    JSON.stringify({
      type: "interrupt",
      utteranceId: currentUtteranceId,
      sentenceId: currentSentenceId,
      playedMs,
    }),
  );
  const stream = streams.get(currentUtteranceId);
  if (stream) {
    stream.element.remove();
    streams.delete(currentUtteranceId);
  }
  currentUtteranceId = null;
  currentSentenceId = 0;
  ui.bargeInBtn.disabled = true;
  suppressMic = false;
  setStatus("busy", "Interrupted");
  setVadState("barge-in triggered");
}

function downsampleToInt16(input: Float32Array, fromRate: number, toRate: number): ArrayBuffer {
  if (fromRate === toRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i] ?? 0));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out.buffer;
  }
  const ratio = fromRate / toRate;
  const newLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const idx = Math.min(input.length - 1, Math.round(i * ratio));
    const s = Math.max(-1, Math.min(1, input[idx] ?? 0));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out.buffer;
}

function drawWaveform(): void {
  const canvas = ui.waveform;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const bars = 48;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const outAnalyser = player?.analyser;
  const activeOut = currentUtteranceId !== null && outAnalyser;
  const analyser = activeOut ? outAnalyser : micAnalyser;

  const data = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
  if (analyser && data) analyser.getByteFrequencyData(data);

  const step = w / bars;
  const barW = Math.max(4, step * 0.54);
  const now = performance.now() / 1000;

  for (let i = 0; i < bars; i++) {
    let amp = 0.08;
    if (data && callActive) {
      const bin = Math.min(data.length - 1, Math.floor((i / bars) * data.length * 0.75));
      amp = Math.max(0.08, (data[bin] ?? 0) / 255);
    } else if (callActive) {
      amp = 0.1 + 0.05 * Math.sin(now * 3 + i * 0.35);
    }

    const barH = Math.max(3, amp * (h - 8));
    const x = i * step + (step - barW) / 2;
    const y = (h - barH) / 2;
    ctx.fillStyle = activeOut ? "#10b981" : callActive ? "#06b6d4" : "#334155";
    ctx.beginPath();
    ctx.roundRect(x, y, barW, barH, 3);
    ctx.fill();
  }

  waveformRaf = window.requestAnimationFrame(drawWaveform);
}

function attachMicAnalyser(stream: MediaStream): void {
  if (!audioCtx || micAnalyser) return;
  const source = audioCtx.createMediaStreamSource(stream);
  micAnalyser = audioCtx.createAnalyser();
  micAnalyser.fftSize = 128;
  micAnalyser.smoothingTimeConstant = 0.75;
  source.connect(micAnalyser);
}

function startContinuousPcmStream(stream: MediaStream): void {
  if (!audioCtx || !socket || socket.readyState !== WebSocket.OPEN) return;
  socket.send(
    JSON.stringify({
      type: "audio_stream_start",
      sampleRate: TARGET_SAMPLE_RATE,
      encoding: "s16le",
    }),
  );
  attachMicAnalyser(stream);
  const source = audioCtx.createMediaStreamSource(stream);

  const processor = audioCtx.createScriptProcessor(2048, 1, 1);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;

  processor.onaudioprocess = (event) => {
    if (!callActive || !socket || socket.readyState !== WebSocket.OPEN || suppressMic) return;
    const channelData = event.inputBuffer.getChannelData(0);
    const pcm16 = downsampleToInt16(channelData, audioCtx?.sampleRate ?? TARGET_SAMPLE_RATE, TARGET_SAMPLE_RATE);
    socket.send(pcm16);
  };

  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(audioCtx.destination);
  streamNode = processor;
}

async function startCall(): Promise<void> {
  if (callActive || socket) return;
  ui.callBtn.disabled = true;
  setStatus("connecting", "Connecting");
  ui.timerLabel.textContent = "Connecting";

  try {
    await ensureAudio();
  } catch (error) {
    showToast(
      `Audio output could not start: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
    ui.callBtn.disabled = false;
    setStatus("idle", "Idle");
    return;
  }

  const ws = new WebSocket(windowUrl("/ws/phone"));
  ws.binaryType = "arraybuffer";
  socket = ws;

  ws.onmessage = (event) => {
    if (typeof event.data !== "string") {
      if (event.data instanceof ArrayBuffer) player?.append(event.data);
      return;
    }
    let message: ServerMessage;
    try {
      message = JSON.parse(event.data) as ServerMessage;
    } catch {
      return;
    }
    handleServerMessage(message);
  };

  ws.onerror = () => showToast("Connection error. Is the server running?", "error");
  ws.onclose = () => {
    if (socket !== ws) return;
    if (callActive) showToast("Call disconnected.", "warn");
    void cleanup("disconnected");
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("connection timed out")), 5000);
      ws.addEventListener("open", () => {
        window.clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        window.clearTimeout(timer);
        reject(new Error("could not connect"));
      });
    });
  } catch (error) {
    showToast(error instanceof Error ? error.message : "could not connect", "error");
    await cleanup("connect_failed");
    return;
  }

  suppressMic = true;
  ws.send(JSON.stringify({ type: "call_start", callerNumber: "+1 555 010 0100" }));
  callActive = true;
  startTimer();
  ui.callBtn.hidden = true;
  ui.hangupBtn.hidden = false;
  ui.hangupBtn.disabled = false;
  setDemoControlsEnabled(true);

  ui.micState.textContent = "requesting permission";
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    vad = await MicVAD.new({
      model: "v5",
      baseAssetPath: "/vad/",
      onnxWASMBasePath: "/vad/",
      startOnLoad: false,
      redemptionMs: 650,
      preSpeechPadMs: 250,
      minSpeechMs: 250,
      positiveSpeechThreshold: 0.45,
      negativeSpeechThreshold: 0.3,
      getStream: async () => micStream!,
      onSpeechStart: () => {
        if (!callActive) return;
        setVadState("speech detected");
        setStatus("listening", "Listening");
        if (currentUtteranceId !== null && socket && socket.readyState === WebSocket.OPEN) {
          void handleBargeIn();
        }
      },
      onSpeechEnd: (audio) => {
        if (!callActive || !socket || socket.readyState !== WebSocket.OPEN) return;
        if (sttMode === "streaming") return; // Deepgram handles endpointing continuously
        if (audio.length < TARGET_SAMPLE_RATE * 0.2) {
          setVadState("too short");
          return;
        }
        const turnId = crypto.randomUUID();
        const wav = encodeWav(audio, TARGET_SAMPLE_RATE);
        pendingTurns += 1;
        pendingBubble(turnId);
        socket.send(
          JSON.stringify({
            type: "audio_utterance",
            turnId,
            sampleRate: TARGET_SAMPLE_RATE,
            encoding: "wav",
          }),
        );
        socket.send(wav);
        suppressMic = true;
        setVadState("utterance sent");
        setStatus("busy", "Thinking");
      },
      onVADMisfire: () => {
        setVadState("too short");
        setStatus("connected", "Connected");
      },
    });

    await vad.start();
    attachMicAnalyser(micStream);
    if (sttMode === "streaming" && micStream) {
      startContinuousPcmStream(micStream);
    }
    ui.micState.textContent = "live";
    setStatus("connected", "Connected");
    setVadState(sttMode === "streaming" ? "streaming PCM" : "listening for speech");
  } catch {
    ui.micState.textContent = "no-mic demo mode";
    setVadState("text/preset scenarios");
    setStatus("connected", "Connected (No Mic)");
    showToast("Microphone unavailable — use the No-Mic Demo Scenarios on the left.", "warn");
  }
}

function handleServerMessage(message: ServerMessage): void {
  switch (message.type) {
    case "call_started": {
      callActive = true;
      sttMode = message.sttMode ?? "utterance";
      ui.callId.textContent = message.callId.slice(0, 8);
      ui.callId.title = message.callId;
      ui.providers.textContent = `${message.providers.stt} · ${message.providers.tts}`;
      ui.providers.title = `STT: ${message.providers.stt} | LLM: ${message.providers.llm} | TTS: ${message.providers.tts}`;
      if (sttMode === "streaming" && micStream && !streamNode) {
        startContinuousPcmStream(micStream);
      }
      break;
    }
    case "stt_interim": {
      ui.interimBar.hidden = !message.text;
      ui.interimText.textContent = message.text;
      break;
    }
    case "assistant_start": {
      suppressMic = true;
      ui.interimBar.hidden = true;
      if (resumeTimer !== null) {
        window.clearTimeout(resumeTimer);
        resumeTimer = null;
      }
      setStatus("busy", "Speaking");
      setVadState("paused during reply");
      startAssistantBubble(message.utteranceId);
      currentUtteranceId = message.utteranceId;
      currentSentenceId = 0;
      ui.bargeInBtn.disabled = false;
      break;
    }
    case "assistant_delta": {
      appendAssistantText(message.utteranceId, message.text);
      break;
    }
    case "tts_start": {
      if (audioCtx?.state === "suspended") void audioCtx.resume();
      player?.beginSentence(message.sampleRate);
      currentSentenceId = message.sentenceId;
      currentUtteranceId = message.utteranceId;
      ui.bargeInBtn.disabled = false;
      setStatus("busy", "Speaking");
      break;
    }
    case "tts_end": {
      player?.endSentence();
      break;
    }
    case "assistant_end": {
      finishAssistantBubble(message.utteranceId, message.text, message.timings);
      currentUtteranceId = null;
      currentSentenceId = 0;
      ui.bargeInBtn.disabled = true;
      scheduleMicResume();
      break;
    }
    case "tool_event": {
      addToolChip(message.tool, message.ok, message.summary, message.ms);
      void refreshClinicState();
      break;
    }
    case "barge_in_detail": {
      renderBargeInDetail(message.generated, message.heard, message.playedMs);
      break;
    }
    case "stt_result": {
      ui.interimBar.hidden = true;
      pendingTurns = Math.max(0, pendingTurns - 1);
      resolvePending(message.turnId);
      turns += 1;
      ui.turnCount.textContent = `${turns} turn${turns === 1 ? "" : "s"}`;
      const text = message.text || "(no speech detected)";
      const bubble = addBubble("caller", text);
      const info = document.createElement("div");
      info.className = "info";
      info.textContent =
        message.sttMs > 0
          ? `STT ${message.sttMs} ms · ${(message.audioMs / 1000).toFixed(2)} s audio`
          : "simulated caller turn";
      bubble.appendChild(info);
      suppressMic = true;
      setStatus("busy", "Thinking");
      setVadState("reply incoming");
      if (pendingTurns === 0) scrollTranscript();
      break;
    }
    case "agent_text": {
      addBubble("assistant", message.text);
      break;
    }
    case "error": {
      showToast(message.message, message.code === "internal" ? "error" : "warn");
      for (const [, bubble] of pendingBubbles) bubble.remove();
      pendingBubbles.clear();
      pendingTurns = 0;
      if (callActive) {
        setStatus("error", "Error");
        window.setTimeout(() => {
          if (callActive) setStatus("connected", "Connected");
        }, 1800);
      }
      break;
    }
    case "interrupt":
      break;
    case "call_ended": {
      void cleanup("ended", true);
      void refreshClinicState();
      break;
    }
    case "pong":
      break;
  }
}

async function hangUp(): Promise<void> {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "hangup" }));
  }
  await cleanup("hangup");
}

async function cleanup(reason: string, remote = false): Promise<void> {
  callActive = false;
  suppressMic = false;
  currentUtteranceId = null;
  currentSentenceId = 0;
  ui.interimBar.hidden = true;
  setDemoControlsEnabled(false);
  stopTimer();
  if (resumeTimer !== null) {
    window.clearTimeout(resumeTimer);
    resumeTimer = null;
  }
  player?.stopAll();
  player = null;
  if (streamNode) {
    streamNode.disconnect();
    streamNode = null;
  }
  micAnalyser = null;
  if (micStream) {
    for (const track of micStream.getTracks()) track.stop();
    micStream = null;
  }
  if (audioCtx) {
    const ctx = audioCtx;
    audioCtx = null;
    void ctx.close().catch(() => {});
  }

  pendingTurns = 0;
  for (const [, bubble] of pendingBubbles) bubble.remove();
  pendingBubbles.clear();
  streams.clear();

  if (vad) {
    const instance = vad;
    vad = null;
    try {
      await instance.destroy();
    } catch {
      /* already torn down */
    }
  }
  if (socket) {
    const ws = socket;
    socket = null;
    try {
      ws.onclose = null;
      ws.close(1000, "client hangup");
    } catch {
      /* already closed */
    }
  }

  ui.callBtn.hidden = false;
  ui.callBtn.disabled = false;
  ui.hangupBtn.hidden = true;
  ui.hangupBtn.disabled = true;
  ui.callId.textContent = "NO SESSION";
  ui.timer.textContent = "00:00";
  ui.timerLabel.textContent = reason === "ended" || remote ? "Ended" : "Ready";
  ui.micState.textContent = "standby";
  ui.vadState.textContent = "off";
  setStatus("idle", "Idle");
  if (reason === "ended") showToast("The receptionist ended the call.", "info");
}

function sendSimulatedUtterance(text: string): void {
  if (!callActive || !socket || socket.readyState !== WebSocket.OPEN) {
    showToast("Start a call first.", "warn");
    return;
  }
  socket.send(JSON.stringify({ type: "simulate_utterance", text }));
}

async function refreshClinicState(): Promise<void> {
  try {
    const res = await fetch("/api/clinic/state");
    if (!res.ok) return;
    const data = (await res.json()) as ClinicStateResponse;
    ui.dbStatus.textContent = data.dbConnected
      ? "PostgreSQL connected · live sync active"
      : "PostgreSQL offline (start Docker with npm run db:up)";
    ui.healthDb.innerHTML = data.dbConnected
      ? `<i class="dot-ind ok"></i>connected`
      : `<i class="dot-ind err"></i>offline`;

    ui.countAppts.textContent = String(data.appointments.length);
    ui.countComms.textContent = String(data.smsOutbox.length + data.messages.length);
    ui.countCalls.textContent = String(data.calls.length);

    ui.apptsRows.innerHTML = "";
    if (data.appointments.length === 0) {
      ui.apptsRows.innerHTML = `<tr><td colspan="6" class="muted">No appointments yet. Ask Riley to book one!</td></tr>`;
    } else {
      for (const appt of data.appointments) {
        const tr = document.createElement("tr");
        const when = new Date(appt.starts_at).toLocaleString([], {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        });
        tr.innerHTML = `
          <td class="num">${when}</td>
          <td>${escapeHtml(appt.patient_name)}</td>
          <td>${escapeHtml(appt.provider_name)}</td>
          <td>${escapeHtml(appt.reason)}</td>
          <td><span class="tag ${appt.status === "cancelled" ? "end" : "call"}">${escapeHtml(appt.status)}</span></td>
          <td></td>
        `;
        if (appt.status !== "cancelled") {
          const btn = document.createElement("button");
          btn.className = "cancel-btn";
          btn.textContent = "Cancel";
          btn.onclick = async () => {
            await fetch(`/api/appointments/${appt.id}/cancel`, { method: "POST" });
            void refreshClinicState();
          };
          tr.lastElementChild?.appendChild(btn);
        }
        ui.apptsRows.appendChild(tr);
      }
    }

    ui.commsRows.innerHTML = "";
    const comms = [
      ...data.smsOutbox.map((s) => ({ kind: "SMS", contact: s.phone, body: s.message, status: s.status })),
      ...data.messages.map((m) => ({ kind: "Inbox", contact: `${m.name} (${m.phone})`, body: m.message, status: m.status })),
    ];
    if (comms.length === 0) {
      ui.commsRows.innerHTML = `<tr><td colspan="4" class="muted">No SMS or front-desk messages yet.</td></tr>`;
    } else {
      for (const c of comms) {
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td><span class="tag stt">${c.kind}</span></td>
          <td>${escapeHtml(c.contact)}</td>
          <td>${escapeHtml(c.body)}</td>
          <td><span class="tag">${escapeHtml(c.status)}</span></td>
        `;
        ui.commsRows.appendChild(tr);
      }
    }

    ui.callsRows.innerHTML = "";
    if (data.calls.length === 0) {
      ui.callsRows.innerHTML = `<tr><td colspan="4" class="muted">No calls recorded yet.</td></tr>`;
    } else {
      for (const call of data.calls) {
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td class="mono">${escapeHtml(call.id.slice(0, 8))}</td>
          <td>${escapeHtml(call.caller_number ?? "browser")}</td>
          <td>${escapeHtml(call.outcome ?? "active")}</td>
          <td class="num">${call.failure_count}</td>
        `;
        ui.callsRows.appendChild(tr);
      }
    }
  } catch {
    /* ignore */
  }
}

function connectDashboardFeed(): void {
  const ws = new WebSocket(windowUrl("/ws/dashboard"));
  dashboardSocket = ws;
  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data) as DashboardServerMessage;
      if (msg.type === "event" && msg.event.kind === "clinic_updated") {
        void refreshClinicState();
      } else if (msg.type === "event" && msg.event.kind === "call_ended") {
        void refreshClinicState();
      }
    } catch {
      /* ignore */
    }
  };
  ws.onclose = () => {
    if (dashboardSocket === ws) {
      window.setTimeout(connectDashboardFeed, 2500);
    }
  };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Tabs
document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab;
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    el("pane-appointments").hidden = target !== "appointments";
    el("pane-outbox").hidden = target !== "outbox";
    el("pane-calls").hidden = target !== "calls";
  });
});

// Preset & simulation controls
document.querySelectorAll<HTMLButtonElement>(".preset-btn[data-text]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const text = btn.dataset.text;
    if (text) sendSimulatedUtterance(text);
  });
});

ui.bargeInBtn.addEventListener("click", () => {
  void handleBargeIn();
});

ui.simForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = ui.simInput.value.trim();
  if (!text) return;
  ui.simInput.value = "";
  sendSimulatedUtterance(text);
});

ui.outboundForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const to = ui.outboundPhone.value.trim();
  if (!to) return;
  ui.outboundBtn.disabled = true;
  try {
    const res = await fetch("/api/calls/outbound", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to, patientName: "Alex Rivera", appointmentLabel: "tomorrow at 2:00 p.m." }),
    });
    const body = (await res.json()) as { ok?: boolean; mode?: string; greeting?: string; callSid?: string; error?: string };
    if (body.mode === "twilio") {
      showToast(`Twilio outbound call queued (${body.callSid})!`, "info");
    } else if (body.ok) {
      showToast(`Simulated outbound: "${body.greeting}"`, "info");
    } else {
      showToast(body.error ?? "Outbound call failed", "error");
    }
  } finally {
    ui.outboundBtn.disabled = false;
  }
});

ui.callBtn.addEventListener("click", () => void startCall());
ui.hangupBtn.addEventListener("click", () => void hangUp());

window.addEventListener("beforeunload", () => {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "hangup" }));
  }
});

setDemoControlsEnabled(false);
if (waveformRaf === null) drawWaveform();
void refreshClinicState();
connectDashboardFeed();

void fetch("/api/health")
  .then((response) => (response.ok ? response.json() : null))
  .then(
    (
      health: {
        clinic?: string;
        sttMode?: string;
        twilioConfigured?: boolean;
        twilioNumber?: string | null;
        providers?: {
          stt?: { name: string; model?: string };
          llm?: { name: string; model?: string };
          tts?: { name: string; model?: string };
        };
      } | null,
    ) => {
      if (!health) return;
      if (health.clinic) ui.callBtn.title = `Call ${health.clinic}`;
      const heading = document.getElementById("clinic-name");
      if (heading && health.clinic) heading.textContent = health.clinic;
      if (health.providers?.stt && health.providers.tts && health.providers.llm) {
        ui.providers.textContent = `${health.providers.stt.name} (${health.sttMode}) · ${health.providers.llm.name} · ${health.providers.tts.name}`;
        ui.healthStt.innerHTML = `<i class="dot-ind ok"></i>${escapeHtml(health.providers.stt.name)}`;
        ui.healthLlm.innerHTML = `<i class="dot-ind ok"></i>${escapeHtml(health.providers.llm.name)}`;
        ui.healthTts.innerHTML = `<i class="dot-ind ok"></i>${escapeHtml(health.providers.tts.name)}`;
      }
      if (health.twilioConfigured && health.twilioNumber) {
        ui.twilioBadge.textContent = `PSTN: ${health.twilioNumber}`;
        ui.twilioBadge.classList.add("ready");
        ui.healthTwilio.innerHTML = `<i class="dot-ind ok"></i>live`;
      } else {
        ui.twilioBadge.textContent = "PSTN: Twilio Media Streams Ready";
        ui.healthTwilio.innerHTML = `<i class="dot-ind warn"></i>standby`;
      }
    },
  )
  .catch(() => {});
