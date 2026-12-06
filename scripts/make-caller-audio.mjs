/**
 * Synthesize the benchmark caller lines as 16 kHz mono WAVs (Deepgram Aura-2,
 * a different voice from Riley's) so audio benchmarks say what the script says.
 *
 *   DEEPGRAM_API_KEY=... node scripts/make-caller-audio.mjs
 *
 * Writes tests/fixtures/bench/turn-1.wav ... turn-N.wav. The files are committed,
 * so running the benchmark does not need this script.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import "dotenv/config";

export const BENCH_LINES = [
  "Hi, what time do you open tomorrow?",
  "Do you have anything Friday afternoon for a cleaning?",
  "What about Thursday morning instead?",
  "Do you take new patients?",
];

export async function synthesizeCaller(text, { voice = "aura-2-orion-en", key = process.env.DEEPGRAM_API_KEY } = {}) {
  if (!key) throw new Error("DEEPGRAM_API_KEY is required");
  const url = `https://api.deepgram.com/v1/speak?model=${voice}&encoding=linear16&sample_rate=16000&container=wav`;
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Token ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`Deepgram TTS HTTP ${res.status}: ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/make-caller-audio.mjs")) {
  mkdirSync("tests/fixtures/bench", { recursive: true });
  for (const [i, line] of BENCH_LINES.entries()) {
    const wav = await synthesizeCaller(line);
    const file = `tests/fixtures/bench/turn-${i + 1}.wav`;
    writeFileSync(file, wav);
    console.log(`${file}  ${(wav.length / 1024).toFixed(0)} KB  "${line}"`);
  }
}
