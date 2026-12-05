import WebSocket from "ws";

const ws = new WebSocket("ws://127.0.0.1:8787/ws/phone");
let stage = -1;
let audio = [];
let sr = 22050;

ws.on("open", () => ws.send(JSON.stringify({ type: "call_start", callerNumber: "+1 555 010 0100" })));
ws.on("message", (data, bin) => {
  if (bin) { audio.push(Buffer.from(data)); return; }
  const m = JSON.parse(data.toString());
  if (m.type === "assistant_start") { audio = []; }
  else if (m.type === "tts_start") { sr = m.sampleRate; }
  else if (m.type === "assistant_end") {
    stage++;
    const pcm = Buffer.concat(audio);
    console.log(`S${stage} assistant (${(pcm.length / 2 / sr).toFixed(1)}s audio):`, m.text);
    if (stage === 0) {
      console.log(">>> Staying silent for 35s to test realistic silence handling...");
      setTimeout(() => { console.log(">>> Still silent — expecting check-in, not disconnect"); }, 35_000);
    } else {
      ws.send(JSON.stringify({ type: "hangup" }));
    }
  }
  else if (m.type === "call_ended") {
    console.log(">>> CALL ENDED:", m.reason);
    ws.close();
  }
});

setTimeout(() => { console.error(">>> TIMEOUT"); ws.close(); }, 90_000);
ws.on("close", () => process.exit(0));
