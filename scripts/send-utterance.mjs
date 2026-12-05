/**
 * Sends a WAV file through the phone WebSocket as if the browser VAD had just
 * produced it. Useful for smoke-testing STT without a microphone.
 *
 *   node scripts/send-utterance.mjs tests/fixtures/caller-question.wav
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";

const file = process.argv[2] ?? "tests/fixtures/caller-question.wav";
const url = process.env.WS_URL ?? "ws://127.0.0.1:8787/ws/phone";
const audio = readFileSync(file);

const ws = new WebSocket(url);
ws.binaryType = "nodebuffer";

ws.on("open", () => {
  ws.send(JSON.stringify({ type: "call_start", callerNumber: "+1 555 010 0100" }));
});

ws.on("message", (data, isBinary) => {
  if (isBinary) return;
  let message;
  try {
    message = JSON.parse(data.toString());
  } catch {
    return;
  }
  if (message.type === "agent_text" && message.kind === "greeting") {
    console.log(`assistant: ${message.text}`);
    const turnId = randomUUID();
    console.log(`sending ${file} (${(audio.length / 1024).toFixed(1)} KB)`);
    ws.send(JSON.stringify({ type: "audio_utterance", turnId, sampleRate: 16000, encoding: "wav" }));
    ws.send(audio);
  } else if (message.type === "stt_result") {
    console.log(`caller:    ${message.text}`);
    console.log(`stt:       ${message.sttMs} ms (audio ${(message.audioMs / 1000).toFixed(2)} s)`);
    ws.send(JSON.stringify({ type: "hangup" }));
  } else if (message.type === "error") {
    console.error(`error:     ${message.code} — ${message.message}`);
    ws.close();
  } else if (message.type === "call_ended") {
    console.log(`call ended: ${message.reason}`);
  }
});

ws.on("close", () => process.exit(0));
ws.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});

setTimeout(() => {
  console.error("timed out");
  ws.close();
}, 30_000);
