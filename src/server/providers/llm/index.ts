import type { LlmProvider } from "./types.js";
import { FallbackLlm } from "./fallback.js";
import { GroqOssLlm } from "./groq-oss.js";
import { ScriptedLlm } from "./scripted.js";
import type { AppConfig, LlmProviderName } from "../../config.js";
import type { Logger } from "../../logger.js";

export function createLlmProvider(config: AppConfig, logger: Logger): LlmProvider {
  if (config.llmProvider === "scripted") {
    logger.info("using scripted LLM (deterministic, no network)");
    return new ScriptedLlm();
  }
  const fallback = config.llmFallback;
  // With a fallback, a 429 switches providers at once instead of retrying in silence.
  const primary = createNetworkLlm(config.llmProvider, config, logger, fallback ? 0 : 2);
  if (!fallback) {
    logger.info("using LLM", { provider: primary.name, maxTokens: config.llmMaxTokens });
    return primary;
  }
  const secondary = createNetworkLlm(fallback, config, logger, 1);
  logger.info("using LLM with failover", { primary: primary.name, fallback: secondary.name });
  return new FallbackLlm(primary, secondary, { logger });
}

function createNetworkLlm(
  provider: Exclude<LlmProviderName, "scripted">,
  config: AppConfig,
  logger: Logger,
  rateLimitRetries: number,
): GroqOssLlm {
  const common = { maxTokens: config.llmMaxTokens, rateLimitRetries, logger };
  if (provider === "openai") {
    return new GroqOssLlm({
      ...common,
      providerName: "openai",
      apiKey: config.openaiApiKey,
      baseUrl: config.openaiBaseUrl,
      model: config.openaiModel,
    });
  }
  if (provider === "gemini") {
    return new GroqOssLlm({
      ...common,
      providerName: "gemini",
      apiKey: config.geminiApiKey,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: config.geminiModel,
    });
  }
  return new GroqOssLlm({
    ...common,
    providerName: "groq",
    apiKey: config.groqApiKey,
    baseUrl: config.groqBaseUrl,
    model: config.llmModel,
    reasoningEffort: config.llmReasoningEffort,
  });
}
