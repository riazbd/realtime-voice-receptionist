import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, ttsAssetsPresent } from "../../src/server/config";

describe("loadConfig", () => {
  it("fills sensible v2 defaults and supports free-tier providers", () => {
    const config = loadConfig({ STT_PROVIDER: "mock", TTS_PROVIDER: "kokoro" });
    expect(config.port).toBe(8787);
    expect(config.clinicTz).toBe("America/New_York");
    expect(config.deepgramSttModel).toBe("nova-3");
    expect(config.deepgramTtsModel).toBe("aura-2-thalia-en");
    expect(config.llmModel).toBe("openai/gpt-oss-120b");
    expect(config.ttsProvider).toBe("kokoro");
  });

  it("auto-selects deepgram STT and TTS when DEEPGRAM_API_KEY is present", () => {
    const config = loadConfig({ DEEPGRAM_API_KEY: "dg_test" });
    expect(config.sttProvider).toBe("deepgram");
    expect(config.ttsProvider).toBe("deepgram");
  });

  it("fails fast when Deepgram or Groq STT is selected without a key", () => {
    expect(() => loadConfig({ STT_PROVIDER: "deepgram", DEEPGRAM_API_KEY: "" })).toThrow(
      /DEEPGRAM_API_KEY is required/,
    );
    expect(() => loadConfig({ STT_PROVIDER: "groq", GROQ_API_KEY: "" })).toThrow(
      /GROQ_API_KEY is required/,
    );
  });

  it("supports OpenAI through the same streaming adapter", () => {
    const config = loadConfig({ STT_PROVIDER: "mock", LLM_PROVIDER: "openai", OPENAI_API_KEY: "sk-test", OPENAI_MODEL: "gpt-test" });
    expect(config.llmProvider).toBe("openai");
    expect(config.openaiModel).toBe("gpt-test");
    expect(config.openaiBaseUrl).toBe("https://api.openai.com/v1");
    expect(() => loadConfig({ STT_PROVIDER: "mock", LLM_PROVIDER: "openai" })).toThrow(/OPENAI_API_KEY is required/);
  });

  it("defaults to warm transfers and reuses the Twilio transfer number for Telnyx", () => {
    const config = loadConfig({ STT_PROVIDER: "mock", TWILIO_TRANSFER_NUMBER: "+15550109999" });
    expect(config.transferMode).toBe("warm");
    expect(config.telnyxTransferNumber).toBe("+15550109999");
    expect(() => loadConfig({ STT_PROVIDER: "mock", TRANSFER_MODE: "lukewarm" })).toThrow(/TRANSFER_MODE/);
  });

  it("picks an LLM fallback from whichever other key exists, unless told not to", () => {
    const both = loadConfig({ STT_PROVIDER: "mock", GROQ_API_KEY: "g", GEMINI_API_KEY: "m" });
    expect(both.llmProvider).toBe("groq");
    expect(both.llmFallback).toBe("gemini");
    expect(both.geminiModel).toBe("gemini-3.5-flash-lite");
    expect(loadConfig({ STT_PROVIDER: "mock", GROQ_API_KEY: "g" }).llmFallback).toBeNull();
    expect(loadConfig({ STT_PROVIDER: "mock", GROQ_API_KEY: "g", GEMINI_API_KEY: "m", LLM_FALLBACK: "none" }).llmFallback).toBeNull();
    expect(loadConfig({ STT_PROVIDER: "mock", LLM_PROVIDER: "gemini", GROQ_API_KEY: "g", GEMINI_API_KEY: "m" }).llmFallback).toBe("groq");
    expect(loadConfig({ STT_PROVIDER: "mock", LLM_PROVIDER: "scripted", GEMINI_API_KEY: "m" }).llmFallback).toBeNull();
    expect(() => loadConfig({ STT_PROVIDER: "mock", GROQ_API_KEY: "g", LLM_FALLBACK: "openai" })).toThrow(/OPENAI_API_KEY/);
  });

  it("uses the pooled WebSocket for Deepgram TTS unless HTTP is asked for", () => {
    expect(loadConfig({ DEEPGRAM_API_KEY: "dg" }).deepgramTtsTransport).toBe("ws");
    expect(loadConfig({ DEEPGRAM_API_KEY: "dg", DEEPGRAM_TTS_TRANSPORT: "http" }).deepgramTtsTransport).toBe("http");
    expect(() => loadConfig({ DEEPGRAM_API_KEY: "dg", DEEPGRAM_TTS_TRANSPORT: "grpc" })).toThrow(/DEEPGRAM_TTS_TRANSPORT/);
  });

  it("strips accidental quotes from keys", () => {
    const config = loadConfig({
      STT_PROVIDER: "deepgram",
      DEEPGRAM_API_KEY: '"dg_test"',
      GROQ_API_KEY: "'gsk_test'",
    });
    expect(config.deepgramApiKey).toBe("dg_test");
    expect(config.groqApiKey).toBe("gsk_test");
  });

  it("rejects unknown providers and bad ports", () => {
    expect(() => loadConfig({ STT_PROVIDER: "unknown" })).toThrow(/STT_PROVIDER must be one of/);
    expect(() => loadConfig({ STT_PROVIDER: "mock", PORT: "0" })).toThrow(/PORT must be an integer/);
  });

  it("reports whether configured Piper/Deepgram TTS assets are ready", () => {
    const deepgram = loadConfig({ STT_PROVIDER: "mock", TTS_PROVIDER: "deepgram", DEEPGRAM_API_KEY: "dg_test" });
    expect(ttsAssetsPresent(deepgram)).toBe(true);
    // Hermetic: model weights are gitignored, so don't rely on a local .voices folder.
    const dir = mkdtempSync(path.join(tmpdir(), "voices-"));
    writeFileSync(path.join(dir, "en_US-amy-medium.onnx"), "");
    const piper = loadConfig({ STT_PROVIDER: "mock", TTS_PROVIDER: "piper", PIPER_VOICE_DIR: dir, PIPER_MODEL: "en_US-amy-medium" });
    expect(ttsAssetsPresent(piper)).toBe(true);
    const missing = loadConfig({ STT_PROVIDER: "mock", TTS_PROVIDER: "piper", PIPER_VOICE_DIR: path.join(dir, "nope") });
    expect(ttsAssetsPresent(missing)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});
