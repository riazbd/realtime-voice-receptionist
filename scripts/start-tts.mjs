/**
 * Launcher for the local Kokoro/Piper TTS sidecar used by `npm run dev`.
 *
 * When Deepgram TTS is active, the sidecar stays warm as a runtime fallback if
 * `.venv` and local weights are installed. If they are not installed yet while
 * Deepgram or silent TTS is configured, this process idles cleanly instead of
 * exiting non-zero and triggering `concurrently -k` to kill the whole dev stack.
 */
import "dotenv/config";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { venvPython } from "./tts-python.mjs";

const deepgramKey = (process.env.DEEPGRAM_API_KEY ?? "").trim();
const ttsProvider = (process.env.TTS_PROVIDER || (deepgramKey ? "deepgram" : "kokoro")).trim();
const localRequired = ttsProvider === "kokoro" || ttsProvider === "piper";

function holdIdle(reason) {
  console.log(`[tts] ${reason}`);
  const keepAlive = setInterval(() => {}, 60_000);
  const shutdown = () => {
    clearInterval(keepAlive);
    process.exit(0);
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, shutdown);
  }
}

if (ttsProvider === "silent") {
  holdIdle("TTS_PROVIDER=silent — local sidecar idle.");
} else if (!existsSync(venvPython())) {
  if (localRequired) {
    console.error("[tts] .venv not found. Run `npm run setup:tts` once, then start again.");
    process.exit(1);
  } else {
    holdIdle(
      `.venv not found — running with ${ttsProvider} TTS without local fallback. Run \`npm run setup:tts\` anytime to enable offline Kokoro fallback.`,
    );
  }
} else {
  const serverScript =
    ttsProvider === "kokoro" ? "tts/kokoro_server.py" : "tts/server.py";
  const child = spawn(venvPython(), [serverScript], {
    stdio: "inherit",
    env: process.env,
  });

  child.on("exit", (code) => {
    if (!localRequired && code === 2) {
      holdIdle(
        `No local TTS model found — continuing with ${ttsProvider} TTS without local fallback. Run \`npm run setup:tts\` to download Kokoro-82M.`,
      );
      return;
    }
    process.exit(code ?? 0);
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
}
