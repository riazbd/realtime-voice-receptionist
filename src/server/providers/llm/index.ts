import type { LlmProvider } from "./types.js";
import { GroqOssLlm } from "./groq-oss.js";
import { ScriptedLlm } from "./scripted.js";
import type { AppConfig } from "../../config.js";
import type { Logger } from "../../logger.js";

export function createLlmProvider(config: AppConfig, logger: Logger): LlmProvider {
  if (config.llmProvider === "scripted") {
    logger.info("using scripted LLM (deterministic, no network)");
    return new ScriptedLlm();
  }
  if (config.llmProvider === "openai") {
    logger.info("using OpenAI LLM", { model: config.openaiModel, maxTokens: config.llmMaxTokens });
    return new GroqOssLlm({
      providerName: "openai",
      apiKey: config.openaiApiKey,
      baseUrl: config.openaiBaseUrl,
      model: config.openaiModel,
      maxTokens: config.llmMaxTokens,
      logger,
    });
  }
  if (config.llmProvider === "gemini") {
    logger.info("using Gemini Flash LLM", {
      model: config.geminiModel,
      maxTokens: config.llmMaxTokens,
    });
    return new GroqOssLlm({
      providerName: "gemini",
      apiKey: config.geminiApiKey,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: config.geminiModel,
      maxTokens: config.llmMaxTokens,
      logger,
    });
  }
  logger.info("using Groq LLM", {
    model: config.llmModel,
    maxTokens: config.llmMaxTokens,
    reasoningEffort: config.llmReasoningEffort,
  });
  return new GroqOssLlm({
    providerName: "groq",
    apiKey: config.groqApiKey,
    baseUrl: config.groqBaseUrl,
    model: config.llmModel,
    maxTokens: config.llmMaxTokens,
    reasoningEffort: config.llmReasoningEffort,
    logger,
  });
}
