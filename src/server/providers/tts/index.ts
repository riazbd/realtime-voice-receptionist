import type { TtsProvider } from "./types.js";
import { DeepgramTts } from "./deepgram.js";
import { DeepgramWsTts } from "./deepgram-ws.js";
import { FallbackTts } from "./fallback.js";
import { KokoroTts } from "./kokoro.js";
import { PiperTts } from "./piper.js";
import { SilentTts } from "./silent.js";
import type { AppConfig } from "../../config.js";
import type { Logger } from "../../logger.js";

export function createTtsProvider(config: AppConfig, logger: Logger): TtsProvider {
  if (config.ttsProvider === "silent") {
    logger.info("using silent TTS (no audio, for tests/offline)");
    return new SilentTts();
  }
  if (config.ttsProvider === "kokoro") {
    logger.info("using Kokoro-82M local TTS sidecar", {
      url: config.kokoroUrl,
      voice: config.kokoroVoice,
      modelDir: config.kokoroModelDir,
    });
    return new KokoroTts({ baseUrl: config.kokoroUrl, logger });
  }
  const localSidecar = new PiperTts({ baseUrl: config.piperUrl, logger });
  if (config.ttsProvider === "deepgram") {
    logger.info("using Deepgram Aura-2 streaming TTS (with local sidecar fallback)", {
      model: config.deepgramTtsModel,
      transport: config.deepgramTtsTransport,
      fallbackUrl: config.piperUrl,
    });
    const http = new DeepgramTts({
      apiKey: config.deepgramApiKey,
      model: config.deepgramTtsModel,
      logger,
    });
    const deepgram =
      config.deepgramTtsTransport === "ws"
        ? new DeepgramWsTts({ apiKey: config.deepgramApiKey, model: config.deepgramTtsModel, fallback: http, logger })
        : http;
    return new FallbackTts(deepgram, localSidecar, logger);
  }
  logger.info("using local neural TTS sidecar", {
    backend: config.ttsProvider,
    url: config.piperUrl,
    voice: config.piperModel,
  });
  return localSidecar;
}

export async function logTtsHealth(tts: TtsProvider, logger: Logger): Promise<void> {
  if (!tts.health) return;
  const health = await tts.health();
  if (!health.ok) {
    logger.warn("TTS provider is not ready", {
      provider: tts.name,
      hint: "For local TTS, run `npm run setup:tts` once, then `npm run dev` (or set TTS_PROVIDER=deepgram with DEEPGRAM_API_KEY).",
    });
    return;
  }
  logger.info("TTS provider ready", {
    provider: tts.name,
    voice: health.voice,
    sampleRate: health.sampleRate,
    loadMs: health.loadMs,
    warmupMs: health.warmupMs,
  });
}
