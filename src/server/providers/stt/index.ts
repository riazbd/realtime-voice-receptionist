import type { SttProvider } from "./types.js";
import { DeepgramStt } from "./deepgram.js";
import { GroqWhisperStt } from "./groq-whisper.js";
import { MockStt } from "./mock.js";
import type { AppConfig } from "../../config.js";
import type { Logger } from "../../logger.js";

export function createSttProvider(config: AppConfig, logger: Logger): SttProvider {
  if (config.sttProvider === "mock") {
    logger.info("using mock STT (no network, deterministic transcripts)");
    return new MockStt({ text: config.mockSttText || undefined });
  }
  if (config.sttProvider === "deepgram") {
    logger.info("using Deepgram streaming STT", { model: config.deepgramSttModel });
    return new DeepgramStt({
      apiKey: config.deepgramApiKey,
      model: config.deepgramSttModel,
      logger,
    });
  }
  logger.info("using Groq STT", { model: config.sttModel });
  return new GroqWhisperStt({
    apiKey: config.groqApiKey,
    baseUrl: config.groqBaseUrl,
    model: config.sttModel,
    logger,
  });
}
