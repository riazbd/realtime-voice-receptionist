import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";

const ws = new WebSocket("ws://127.0.0.1:8787/ws/phone");
ws.binaryType = "nodebuffer";
let phase = "greeting";
let audio = [];
let sr = 22050;
let text = "";

ws.on("open", () => ws.send(JSON.stringify({ type: "call_start", callerNumber: "+1 555 010 0100" })));
ws.on("message", (data, bin) => {
  if (bin) { audio.push(Buffer.from(data)); return; }
  const m = JSON.parse(data.toString());
  if (m.type === "assistant_start") { audio = []; text = ""; }
  else if (m.type === "assistant_delta") text += m.text;
  else if (m.type === "tts_start") sr = m.sampleRate;
  else if (m.type === "stt_result") console.log("caller:", m.text, `(stt ${m.sttMs}ms)`);
  else if (m.type === "error") console.error("error:", m.message);
  else if (m.type === "assistant_end") done(m);
});

function done(m) {
  if (phase === "greeting") {
    console.log("greeting:", m.text);
    phase = "reply";
    ws.send(JSON.stringify({ type: "audio_utterance", turnId: randomUUID(), sampleRate: 16000, encoding: "wav" }));
    ws.send(readFileSync("tests/fixtures/caller-question.wav"));
    return;
  }
  console.log("reply:", m.text);
  console.log("timings:", JSON.stringify(m.timings));
  const pcm = Buffer.concat(audio);
  console.log("audio:", (pcm.length / 2 / sr).toFixed(2), "s @", sr);
  writeFileSync("tests/fixtures/reply.pcm", pcm);
  writeFileSync("tests/fixtures/reply.sr", String(sr));
  ws.send(JSON.stringify({ type: "hangup" }));
}

ws.on("close", () => process.exit(0));
setTimeout(() => { console.error("timeout"); ws.close(); }, 60000);


