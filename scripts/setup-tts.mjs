/**
 * One-time local neural TTS setup: virtualenv + kokoro-onnx (or piper-tts) + model weights.
 * Free, open-source, no API keys required.
 */
import "dotenv/config";
import { createWriteStream, existsSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ensureDir, run, systemPython, venvPython } from "./tts-python.mjs";

const backend = (process.env.LOCAL_TTS_BACKEND ?? "kokoro").trim();
const kokoroDir = process.env.KOKORO_MODEL_DIR ?? ".voices/kokoro";
const piperDir = process.env.PIPER_VOICE_DIR ?? ".voices";
const piperModel = process.env.PIPER_MODEL ?? "en_US-lessac-medium";

const KOKORO_MODEL_URL =
  "https://huggingface.co/onnx-community/Kokoro-82M-ONNX/resolve/main/onnx/model.onnx";
const KOKORO_VOICES = ["af_sky", "af_bella", "am_adam", "am_michael"];

async function downloadFile(url: string, dest: string) {
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

async function createVoicesNpz(kokoroDir: string) {
  const { venvPython } = await import("./tts-python.mjs");
  const python = venvPython();
  const script = `
import numpy as np
import os
voices = {}
for name in ${JSON.stringify(KOKORO_VOICES)}:
    path = os.path.join("${kokoroDir.replace(/\\/g, "\\\\")}", f"{name}.bin")
    data = np.fromfile(path, dtype=np.float32).reshape(512, 256)
    voices[name] = data
np.savez(os.path.join("${kokoroDir.replace(/\\/g, "\\\\")}", "voices.npz"), **voices)
print("voices.npz created with:", list(voices.keys()))
`;
  run(python, ["-c", script]);
}

try {
  if (!existsSync(venvPython())) {
    console.log(`[tts] creating virtualenv at .venv using ${systemPython()}`);
    run(systemPython(), ["-m", "venv", ".venv"]);
  } else {
    console.log("[tts] virtualenv already exists");
  }

  run(venvPython(), ["-m", "pip", "install", "--quiet", "--upgrade", "pip"]);

  if (backend === "kokoro") {
    console.log("[tts] installing kokoro-onnx + numpy (free, local neural TTS)");
    run(venvPython(), ["-m", "pip", "install", "--quiet", "kokoro-onnx>=0.4", "numpy"]);
    ensureDir(kokoroDir);
    const modelDest = path.join(kokoroDir, "model.onnx");
    if (existsSync(modelDest)) {
      console.log(`[tts] model already present: ${modelDest}`);
    } else {
      console.log("[tts] downloading Kokoro model.onnx...");
      await downloadFile(KOKORO_MODEL_URL, modelDest);
    }
    for (const voice of KOKORO_VOICES) {
      const dest = path.join(kokoroDir, `${voice}.bin`);
      if (existsSync(dest)) {
        console.log(`[tts] voice already present: ${dest}`);
      } else {
        console.log(`[tts] downloading voice ${voice}...`);
        await downloadFile(
          `https://huggingface.co/onnx-community/Kokoro-82M-ONNX/resolve/main/voices/${voice}.bin`,
          dest,
        );
      }
    }
    const npzDest = path.join(kokoroDir, "voices.npz");
    if (existsSync(npzDest)) {
      console.log(`[tts] voices.npz already present: ${npzDest}`);
    } else {
      console.log("[tts] creating voices.npz...");
      await createVoicesNpz(kokoroDir);
    }
  } else {
    console.log("[tts] installing piper-tts (free, local)");
    run(venvPython(), ["-m", "pip", "install", "--quiet", "piper-tts>=1.8,<2"]);
    const modelPath = path.join(piperDir, `${piperModel}.onnx`);
    if (existsSync(modelPath)) {
      console.log(`[tts] voice already present: ${modelPath}`);
    } else {
      ensureDir(piperDir);
      console.log(`[tts] downloading voice ${piperModel}`);
      run(venvPython(), ["-m", "piper.download_voices", piperModel, "--data-dir", piperDir]);
    }
  }

  console.log("[tts] done. Start the stack with: npm run dev");
} catch (error) {
  console.error(`[tts] setup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
