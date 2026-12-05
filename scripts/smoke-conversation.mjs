import WebSocket from "ws";

const utterances = process.argv.slice(2);
const ws = new WebSocket(process.env.WS_URL ?? "ws://127.0.0.1:8787/ws/phone");
ws.binaryType = "nodebuffer";
let idx = 0;
let greeted = false;

ws.on("open", () => ws.send(JSON.stringify({ type: "call_start", callerNumber: "+1 555 010 0100" })));
ws.on("message", (data, bin) => {
  if (bin) return;
  const m = JSON.parse(data.toString());
  if (m.type === "stt_result") console.log(`Caller: ${m.text}`);
  else if (m.type === "assistant_end") {
    console.log(`Riley:  ${m.text}`);
    if (!greeted) {
      greeted = true;
      next();
    } else next();
  } else if (m.type === "tool_event") {
    console.log(`  [tool] ${m.tool} ok=${m.ok} args=${JSON.stringify(m.args)}`);
  } else if (m.type === "error") {
    console.log(`  [error] ${m.code} ${m.message}`);
  }
});
function next() {
  if (idx >= utterances.length) return setTimeout(() => ws.send(JSON.stringify({ type: "hangup" })), 200);
  const text = utterances[idx++];
  setTimeout(() => ws.send(JSON.stringify({ type: "simulate_utterance", text })), 100);
}
ws.on("close", () => process.exit(0));
ws.on("error", (e) => { console.error(e.message); process.exit(1); });
setTimeout(() => { console.error("timeout"); ws.close(); }, 240000);
