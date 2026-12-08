import { existsSync } from "node:fs";

export type SttProviderName = "deepgram" | "groq" | "mock";
export type LlmProviderName = "groq" | "gemini" | "openai" | "scripted";
export type TtsProviderName = "deepgram" | "kokoro" | "piper" | "silent";
export type LocalTtsBackend = "kokoro" | "piper";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface AppConfig {
  port: number;
  host: string;
  logLevel: LogLevel;
  publicBaseUrl: string;
  clinicName: string;
  clinicTz: string;
  sttProvider: SttProviderName;
  llmProvider: LlmProviderName;
  /** Second LLM used when the first fails before speaking (rate limit, outage). null = none. */
  llmFallback: Exclude<LlmProviderName, "scripted"> | null;
  ttsProvider: TtsProviderName;
  deepgramApiKey: string;
  deepgramSttModel: string;
  deepgramTtsModel: string;
  /** ws: pooled streaming WebSocket (default, no per-sentence handshake); http: one HTTPS request per sentence. */
  deepgramTtsTransport: "ws" | "http";
  groqApiKey: string;
  groqBaseUrl: string;
  sttModel: string;
  llmModel: string;
  geminiApiKey: string;
  geminiModel: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  openaiModel: string;
  mockSttText: string;
  localTtsBackend: LocalTtsBackend;
  kokoroVoice: string;
  kokoroModelDir: string;
  kokoroUrl: string;
  piperModel: string;
  piperVoiceDir: string;
  piperPort: number;
  piperUrl: string;
  llmMaxTokens: number;
  llmReasoningEffort: "low" | "medium" | "high";
  databaseUrl: string;
  twilioAccountSid: string;
  twilioAuthToken: string;
  twilioPhoneNumber: string;
  twilioTransferNumber: string;
  twilioValidateSignature: boolean;
  /** warm: brief staff and let them accept before connecting; cold: dial straight through. */
  transferMode: "warm" | "cold";
  telnyxApiKey: string;
  /** Base64 Ed25519 public key from the Telnyx portal, for webhook signatures. */
  telnyxPublicKey: string;
  telnyxPhoneNumber: string;
  telnyxTransferNumber: string;
  /** Browser calls allowed at once; the next caller hears that the line is busy. */
  maxWebCalls: number;
  /** A browser call is wrapped up politely after this long, so a forgotten tab can't run up the bill. */
  maxCallSeconds: number;
  /** Accept Twilio/Telnyx media streams. Off unless a carrier is configured, so a public demo can't be driven through them. */
  carrierStreams: boolean;
}

const LOG_LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

/**
 * Parse + validate environment once. Fails fast with a message that says what to
 * fix, instead of a cryptic 401 halfway through a call.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const deepgramApiKey = stripQuotes(env.DEEPGRAM_API_KEY);
  const groqApiKey = stripQuotes(env.GROQ_API_KEY);
  const geminiApiKey = stripQuotes(env.GEMINI_API_KEY);
  const openaiApiKey = stripQuotes(env.OPENAI_API_KEY);

  const defaultStt: SttProviderName = deepgramApiKey ? "deepgram" : "groq";
  const defaultLlm: LlmProviderName = !groqApiKey && geminiApiKey ? "gemini" : "groq";
  // Piper is the local default: Kokoro sounds nicer but is too slow on a laptop CPU (docs/latency).
  const defaultTts: TtsProviderName = deepgramApiKey ? "deepgram" : "piper";

  const sttProvider = enumValue(env.STT_PROVIDER, ["deepgram", "groq", "mock"], "STT_PROVIDER", defaultStt);
  const llmProvider = enumValue(env.LLM_PROVIDER, ["groq", "gemini", "openai", "scripted"], "LLM_PROVIDER", defaultLlm);
  const llmFallback = resolveLlmFallback(env.LLM_FALLBACK, llmProvider, { groqApiKey, geminiApiKey, openaiApiKey });
  const ttsProvider = enumValue(env.TTS_PROVIDER, ["deepgram", "kokoro", "piper", "silent"], "TTS_PROVIDER", defaultTts);
  const localTtsBackend = enumValue(env.LOCAL_TTS_BACKEND, ["kokoro", "piper"], "LOCAL_TTS_BACKEND", "kokoro");
  const logLevel = enumValue(env.LOG_LEVEL, LOG_LEVELS, "LOG_LEVEL", "info");

  if (sttProvider === "deepgram" && deepgramApiKey.length === 0) {
    throw new Error(
      "DEEPGRAM_API_KEY is required when STT_PROVIDER=deepgram. " +
        "Sign up free ($200 credit, no card) at https://console.deepgram.com/ and put it in .env, " +
        "or set STT_PROVIDER=groq / STT_PROVIDER=mock.",
    );
  }
  if (sttProvider === "groq" && groqApiKey.length === 0) {
    throw new Error(
      "GROQ_API_KEY is required when STT_PROVIDER=groq. " +
        "Create a free key at https://console.groq.com/keys and put it in .env, " +
        "or set STT_PROVIDER=mock to run without network access.",
    );
  }
  if (ttsProvider === "deepgram" && deepgramApiKey.length === 0) {
    throw new Error(
      "DEEPGRAM_API_KEY is required when TTS_PROVIDER=deepgram. " +
        "Set DEEPGRAM_API_KEY or switch to TTS_PROVIDER=kokoro (local) / TTS_PROVIDER=silent.",
    );
  }
  if (llmProvider === "openai" && openaiApiKey.length === 0) {
    throw new Error("OPENAI_API_KEY is required when LLM_PROVIDER=openai.");
  }
  if (llmProvider === "gemini" && geminiApiKey.length === 0) {
    throw new Error(
      "GEMINI_API_KEY is required when LLM_PROVIDER=gemini. " +
        "Create a free key at https://aistudio.google.com/apikey or set LLM_PROVIDER=groq.",
    );
  }

  const port = intValue(env.PORT, 8787, "PORT", 1, 65535);
  const piperPort = intValue(env.PIPER_PORT, 5001, "PIPER_PORT", 1, 65535);
  const piperVoiceDir = env.PIPER_VOICE_DIR?.trim() || ".voices";
  const kokoroModelDir = env.KOKORO_MODEL_DIR?.trim() || ".voices/kokoro";
  const llmReasoningEffort = enumValue(
    env.LLM_REASONING_EFFORT,
    ["low", "medium", "high"] as const,
    "LLM_REASONING_EFFORT",
    "low",
  );

  return {
    port,
    host: env.HOST?.trim() || "127.0.0.1",
    logLevel,
    publicBaseUrl: (env.PUBLIC_BASE_URL?.trim() || "").replace(/\/$/, ""),
    clinicName: env.CLINIC_NAME?.trim() || "Riverside Dental",
    clinicTz: env.CLINIC_TZ?.trim() || "America/New_York",
    sttProvider,
    llmProvider,
    llmFallback,
    ttsProvider,
    deepgramApiKey,
    deepgramSttModel: env.DEEPGRAM_STT_MODEL?.trim() || "nova-3",
    deepgramTtsModel: env.DEEPGRAM_TTS_MODEL?.trim() || "aura-2-thalia-en",
    deepgramTtsTransport: enumValue(env.DEEPGRAM_TTS_TRANSPORT, ["ws", "http"] as const, "DEEPGRAM_TTS_TRANSPORT", "ws"),
    groqApiKey,
    groqBaseUrl: (env.GROQ_BASE_URL?.trim() || "https://api.groq.com/openai/v1").replace(/\/$/, ""),
    sttModel: env.STT_MODEL?.trim() || "whisper-large-v3",
    llmModel: env.LLM_MODEL?.trim() || "openai/gpt-oss-120b",
    geminiApiKey,
    geminiModel: env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite",
    openaiApiKey,
    openaiBaseUrl: (env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/$/, ""),
    openaiModel: env.OPENAI_MODEL?.trim() || "gpt-4.1-mini",
    mockSttText: env.MOCK_STT_TEXT?.trim() || "",
    localTtsBackend,
    kokoroVoice: env.KOKORO_VOICE?.trim() || "af_sky",
    kokoroModelDir,
    kokoroUrl: (env.KOKORO_URL?.trim() || `http://127.0.0.1:${piperPort}`).replace(/\/$/, ""),
    piperModel: env.PIPER_MODEL?.trim() || "en_US-lessac-medium",
    piperVoiceDir,
    piperPort,
    piperUrl: (env.PIPER_URL?.trim() || `http://127.0.0.1:${piperPort}`).replace(/\/$/, ""),
    llmMaxTokens: intValue(env.LLM_MAX_TOKENS, 160, "LLM_MAX_TOKENS", 40, 1024),
    maxWebCalls: intValue(env.MAX_WEB_CALLS, 4, "MAX_WEB_CALLS", 1, 200),
    maxCallSeconds: intValue(env.MAX_CALL_SECONDS, 600, "MAX_CALL_SECONDS", 30, 86_400),
    carrierStreams: env.CARRIER_STREAMS?.trim()
      ? env.CARRIER_STREAMS.trim().toLowerCase() === "true"
      : Boolean((env.TWILIO_ACCOUNT_SID?.trim() && env.TWILIO_AUTH_TOKEN?.trim()) || env.TELNYX_API_KEY?.trim()),
    llmReasoningEffort,
    databaseUrl:
      env.DATABASE_URL?.trim() ||
      "postgres://reception:reception@localhost:5433/reception",
    twilioAccountSid: stripQuotes(env.TWILIO_ACCOUNT_SID),
    twilioAuthToken: stripQuotes(env.TWILIO_AUTH_TOKEN),
    twilioPhoneNumber: env.TWILIO_PHONE_NUMBER?.trim() || "",
    twilioTransferNumber: env.TWILIO_TRANSFER_NUMBER?.trim() || "",
    twilioValidateSignature: (env.TWILIO_VALIDATE_SIGNATURE?.trim() || "true").toLowerCase() !== "false",
    transferMode: enumValue(env.TRANSFER_MODE, ["warm", "cold"] as const, "TRANSFER_MODE", "warm"),
    telnyxApiKey: stripQuotes(env.TELNYX_API_KEY),
    telnyxPublicKey: stripQuotes(env.TELNYX_PUBLIC_KEY),
    telnyxPhoneNumber: env.TELNYX_PHONE_NUMBER?.trim() || "",
    telnyxTransferNumber: env.TELNYX_TRANSFER_NUMBER?.trim() || env.TWILIO_TRANSFER_NUMBER?.trim() || "",
  };
}

/**
 * LLM_FALLBACK: none | groq | gemini | openai. Unset means "auto": the first other
 * provider that has a key (Gemini, then Groq, then OpenAI). The scripted test LLM never
 * gets a fallback.
 */
function resolveLlmFallback(
  raw: string | undefined,
  primary: LlmProviderName,
  keys: { groqApiKey: string; geminiApiKey: string; openaiApiKey: string },
): AppConfig["llmFallback"] {
  const hasKey = { groq: !!keys.groqApiKey, gemini: !!keys.geminiApiKey, openai: !!keys.openaiApiKey };
  const value = raw?.trim().toLowerCase();
  if (value === "none") return null;
  if (value) {
    const chosen = enumValue(value, ["groq", "gemini", "openai"] as const, "LLM_FALLBACK", "gemini");
    if (!hasKey[chosen]) throw new Error(`LLM_FALLBACK=${chosen} needs ${chosen.toUpperCase()}_API_KEY`);
    return chosen === primary ? null : chosen;
  }
  if (primary === "scripted") return null;
  return (["gemini", "groq", "openai"] as const).find((p) => p !== primary && hasKey[p]) ?? null;
}

export function voiceModelPath(config: AppConfig): string {
  return `${config.piperVoiceDir}/${config.piperModel}.onnx`;
}

export function kokoroModelPath(config: AppConfig): string {
  return `${config.kokoroModelDir}/model.onnx`;
}

export function ttsAssetsPresent(config: AppConfig): boolean {
  try {
    if (config.ttsProvider === "deepgram" || config.ttsProvider === "silent") return true;
    if (config.ttsProvider === "kokoro") {
      return existsSync(kokoroModelPath(config)) || existsSync(voiceModelPath(config));
    }
    return existsSync(voiceModelPath(config));
  } catch {
    return false;
  }
}

function stripQuotes(raw: string | undefined): string {
  return (raw ?? "").trim().replace(/^["']|["']$/g, "");
}

function enumValue<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  name: string,
  fallback: T,
): T {
  const value = (raw ?? "").trim();
  if (!value) return fallback;
  if (!allowed.includes(value as T)) {
    throw new Error(`${name} must be one of: ${allowed.join(", ")} (got "${value}")`);
  }
  return value as T;
}

function intValue(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  const value = (raw ?? "").trim();
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got "${value}")`);
  }
  return parsed;
}
