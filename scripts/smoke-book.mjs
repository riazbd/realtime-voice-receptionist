import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";

const ws = new WebSocket("ws://127.0.0.1:8787/ws/phone");
ws.binaryType = "nodebuffer";
let audio = [];
let sr = 22050;
let stage = -1;

const files = ["tests/fixtures/caller-question.wav", "tests/fixtures/onepm.wav", "tests/fixtures/yes.wav"];

function sendWav(file, turnId) {
  ws.send(JSON.stringify({ type: "audio_utterance", turnId, sampleRate: 16000, encoding: "wav" }));
  ws.send(readFileSync(file));
}

ws.on("open", () => ws.send(JSON.stringify({ type: "call_start", callerNumber: "+1 555 010 0100" })));
ws.on("message", (data, bin) => {
  if (bin) { audio.push(Buffer.from(data)); return; }
  const m = JSON.parse(data.toString());
  if (m.type === "assistant_start") { audio = []; text = ""; }
  else if (m.type === "assistant_delta") text += m.text;
  else if (m.type === "tts_start") sr = m.sampleRate;
  else if (m.type === "tool_call") console.log("TOOL:", m.name, m.rawArguments);
  else if (m.type === "stt_result") console.log("caller:", m.text);
  else if (m.type === "error") console.error("error:", m.message);
  else if (m.type === "assistant_end") done(m);
});
let text = "";

function done(m) {
  stage++;
  console.log("S" + stage + " assistant:", m.text, "| timings:", JSON.stringify(m.timings));
  const pcm = Buffer.concat(audio);
  console.log("   audio:", (pcm.length / 2 / sr).toFixed(2), "s");
  if (stage >= 0 && stage < files.length) {
    sendWav(files[stage], randomUUID());
  } else {
    ws.send(JSON.stringify({ type: "hangup" }));
  }
}

setTimeout(() => { console.error("timeout"); ws.close(); }, 120000);
ws.on("close", () => process.exit(0));
