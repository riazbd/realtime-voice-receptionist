/**
 * Measure per-turn latency through the real pipeline (STT -> LLM -> TTS) and
 * print P50/P95 per stage. Run against a live server (`npm run dev` or
 * `npm start` + `npm run tts`).
 *
 *   node scripts/bench-latency.mjs                  # 3 calls x 4 turns, text turns (no STT)
 *   node scripts/bench-latency.mjs --audio          # send WAV fixtures, so STT is measured too
 *   node scripts/bench-latency.mjs --calls 5 --gap 12000 --out docs/latency/run.json
 *
 * Timings are server-side, from the server's own clock:
 *   stt        upload + transcription (audio mode) or 0 (text mode)
 *   llm_ttft   LLM request -> first spoken token (includes tool rounds on tool turns)
 *   tts_first  first sentence handed to TTS -> first audio chunk back
 *   first      end of caller speech received -> first reply audio sent to the caller
 *   answer     same, but to the first audio of the actual answer (a "let me check" filler excluded)
 * Not included: endpointing wait, carrier/network transit, client jitter buffer.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const audioMode = args.includes("--audio");
const calls = Number(flag("calls", "3"));
const gapMs = Number(flag("gap", "8000")); // free-tier LLMs rate-limit; space turns out
const out = flag("out", "");
const url = process.env.WS_URL ?? "ws://127.0.0.1:8787/ws/phone";

/** A realistic mix: small talk, availability lookups (tool turns), and policy questions. */
const SCRIPT = [
  "Hi, what time do you open tomorrow?",
  "Do you have anything Friday afternoon for a cleaning?",
  "What about Thursday morning instead?",
  "Do you take new patients?",
];
const AUDIO = ["tests/fixtures/caller-question.wav", "tests/fixtures/onepm.wav", "tests/fixtures/ui-speech.wav", "tests/fixtures/yes.wav"];

function runCall(callIndex) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "nodebuffer";
    const turns = [];
    let step = 0;
    let current = null;
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`call ${callIndex} timed out`));
    }, 10 * 60_000);

    const sendNext = () => {
      if (step >= SCRIPT.length) {
        ws.send(JSON.stringify({ type: "hangup" }));
        return;
      }
      const i = step++;
      current = { text: SCRIPT[i], tools: [], stt: null };
      if (audioMode) {
        const wav = readFileSync(AUDIO[i % AUDIO.length]);
        ws.send(JSON.stringify({ type: "audio_utterance", turnId: randomUUID(), sampleRate: 16000, encoding: "wav" }));
        ws.send(wav);
      } else {
        ws.send(JSON.stringify({ type: "simulate_utterance", text: SCRIPT[i] }));
      }
    };

    ws.on("open", () => ws.send(JSON.stringify({ type: "call_start", callerNumber: "+1 555 010 0100" })));
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      const m = JSON.parse(data.toString());
      if (m.type === "stt_result" && current) {
        current.stt = m.sttMs;
        current.heard = m.text;
      } else if (m.type === "tool_event" && current) {
        current.tools.push(m.tool);
      } else if (m.type === "error") {
        console.error(`  [call ${callIndex}] error ${m.code}: ${m.message}`);
      } else if (m.type === "assistant_end") {
        if (current && m.turnId) {
          turns.push({ ...current, reply: m.text, ...m.timings });
          const t = m.timings;
          console.log(
            `  call ${callIndex} turn ${turns.length}: first audio ${t.totalMs} ms | answer ${t.answerMs} | stt ${t.sttMs ?? 0} | llm ${t.llmFirstTokenMs} | tts ${t.ttsFirstAudioMs}` +
              (current.tools.length ? ` | tools: ${current.tools.join(",")}` : ""),
          );
          current = null;
          setTimeout(sendNext, gapMs);
        } else if (!m.turnId && step === 0) {
          setTimeout(sendNext, 300); // greeting finished
        }
      } else if (m.type === "call_ended") {
        clearTimeout(timeout);
        ws.close();
      }
    });
    ws.on("close", () => {
      clearTimeout(timeout);
      resolve(turns);
    });
    ws.on("error", (e) => reject(e));
  });
}

function pct(values, p) {
  const v = values.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return null;
  const idx = Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1));
  return v[idx];
}

function summarize(turns) {
  const row = (key) => ({ p50: pct(turns.map((t) => t[key]), 0.5), p95: pct(turns.map((t) => t[key]), 0.95) });
  return {
    n: turns.length,
    stt: row("sttMs"),
    llm_ttft: row("llmFirstTokenMs"),
    tts_first: row("ttsFirstAudioMs"),
    total: row("totalMs"),
    answer: row("answerMs"),
  };
}

const health = await fetch(url.replace(/^ws/, "http").replace(/\/ws\/phone$/, "/api/health"))
  .then((r) => r.json())
  .catch(() => null);
const providers = health?.providers ?? {};
console.log(`providers: ${JSON.stringify(providers)}  mode: ${audioMode ? "audio (STT measured)" : "text (STT skipped)"}`);

const all = [];
for (let c = 1; c <= calls; c++) all.push(...(await runCall(c)));

const plain = all.filter((t) => t.tools.length === 0);
const withTools = all.filter((t) => t.tools.length > 0);
const result = {
  measuredAt: new Date().toISOString(),
  mode: audioMode ? "audio" : "text",
  providers,
  all: summarize(all),
  noTool: summarize(plain),
  toolTurns: summarize(withTools),
  turns: all.map(({ text, heard, reply, tools, sttMs, llmFirstTokenMs, ttsFirstAudioMs, totalMs, answerMs }) => ({
    text,
    heard,
    reply,
    tools,
    sttMs,
    llmFirstTokenMs,
    ttsFirstAudioMs,
    totalMs,
    answerMs,
  })),
};

const fmt = (r) => (r.p50 === null ? "—" : `${r.p50} / ${r.p95}`);
console.log("\n| turns | n | STT p50/p95 | LLM first token p50/p95 | TTS first audio p50/p95 | First audio p50/p95 | Answer audio p50/p95 |");
console.log("|---|---|---|---|---|---|---|");
for (const [label, s] of [["all", result.all], ["no tool call", result.noTool], ["with tool call", result.toolTurns]]) {
  console.log(`| ${label} | ${s.n} | ${fmt(s.stt)} | ${fmt(s.llm_ttft)} | ${fmt(s.tts_first)} | ${fmt(s.total)} | ${fmt(s.answer)} |`);
}

if (out) {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(`\nwrote ${out}`);
}
