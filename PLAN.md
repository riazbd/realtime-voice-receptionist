# PLAN — Real-time AI Dental Receptionist (v2 Production-Grade, $0)

**Status:** ACTIVE UPGRADE — Upgrading from v1 prototype (batch Whisper + Piper + browser-only) to a production-grade real-time voice engine aligned with real-world telephony and sub-second latency, while staying **$0 with no credit card required**.

---

## 1. What changed from v1 → v2

| Layer | v1 (Prototype) | v2 (Production-Grade, $0) | Impact |
|---|---|---|---|
| **STT** | Batch REST `GroqWhisperStt` (waits for VAD end, uploads WAV) | **Deepgram Streaming WebSocket (`nova-3`)** (`DeepgramStreamStt`) + `GroqWhisperStt` / `MockStt` fallbacks | Streams 20 ms frames continuously; emits interim transcripts, VAD events & `speech_final` (~200–350 ms). $200 free Deepgram credit (no card). |
| **TTS** | **Kokoro-82M ONNX** (`kokoro-onnx`, local sidecar, `af_sky` voice, robotic-to-natural trade-off) | Local $0 — runs on-device via ONNX Runtime, no API key, ~1-2 s model load, ~200 ms per sentence after warmup |
| **LLM** | Groq `openai/gpt-oss-120b` (reasoning effort `low`, ~700–1,100 ms TTFT) | **Non-reasoning low-latency streaming**: Google **Gemini 2.5 Flash** (free tier, no card) — `LLM_PROVIDER=gemini` | Cuts LLM TTFT to ~150–300 ms and avoids Groq's 8K tokens/minute free-tier cap, bringing total voice round-trip under ~700–900 ms. |
| **Telephony** | Browser WebSocket only (`BrowserWsChannel`) | **Twilio Programmable Voice + Media Streams** (`TwilioMediaStreamSession`) + Browser streaming PCM (`AudioWorklet`) | Real PSTN calls via `/twilio/voice` + `/ws/twilio` with ITU-T G.711 μ-law 8 kHz ↔ 16 kHz PCM transcoding, `mark` tracking, `clear` barge-in, outbound reminder calls, `<Dial>` transfers, and SMS. |
| **HTTP / API** | Raw `node:http` | **Express + Zod** | Industry-standard REST APIs (`/api/clinic/state`, `/api/appointments`, `/api/calls/outbound`, `/twilio/voice` with `X-Twilio-Signature` validation). |
| **Demo UI** | Separate basic dialer + metrics table | **3-Panel Clinic Command Center** | Left: Phone Simulator + real Twilio number + 1-click test presets; Center: Live Postgres Clinic Calendar & SMS/Inbox CRM; Right: Turn Latency Waterfall + Barge-In Diff + Tool Log. |

---

## 2. Target Architecture

```
┌──────────── Browser (/index.html) ────────────┐   ┌────────── PSTN / Twilio ──────────┐
│ Mic ─► 16 kHz PCM frames (continuous) ────────┼─┐ │ Caller ─► Twilio Programmable Voice │
│ Web Audio Player ◄─ 24 kHz/16 kHz PCM ◄───────┼─┤ │  POST /twilio/voice (TwiML)       │
│ Live Clinic Calendar + Waterfall Telemetry    │ │ │  WS /ws/twilio (μ-law 8 kHz)      │
└───────────────────────────────────────────────┘ │ └─────────────────┬─────────────────┘
                                                  ▼                   ▼
┌───────────────────────────────── Node.js + TypeScript + Express ────────────────────────┐
│                                                                                         │
│  Audio Codec & Resampler (G.711 μ-law 8 kHz ↔ s16le 16/24 kHz)                          │
│         │                                                                               │
│         ▼                                                                               │
│  Streaming STT Session (Deepgram Nova-3 WebSocket) OR Utterance STT (Groq / Mock)       │
│         │  (speech_started → instant barge-in; interim_transcript; speech_final)        │
│         ▼                                                                               │
│  ConversationAgent                                                                      │
│   ├─ LlmProvider: Groq (openai/gpt-oss-120b) | Gemini (gemini-2.5-flash) | Scripted    │
│   ├─ SentenceChunker → TtsProvider: Deepgram Aura-2 | Kokoro-82M / Piper | Silent       │
│   ├─ BargeIn: AbortController + heard-only history truncation + Twilio `clear`          │
│   └─ ToolRegistry (5s timeout, Zod validation, confirmation tokens, idempotency)        │
│                                                                                         │
│  PostgreSQL 17 (appointments, patients, calls, turn_metrics, messages_inbox, sms_outbox)│
│  DashboardHub (/ws/dashboard) → live metrics, clinic_updated, tool_call, barge_in       │
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Millisecond Latency Budget (Where Every ms Goes)

1. **Audio capture & framing:** 20–40 ms (browser AudioWorklet / Twilio 20 ms RTP media frames)
2. **Endpointing + Streaming STT (`Deepgram nova-3`):** ~200–350 ms after speaker finishes (audio streamed continuously during speech, not uploaded at the end)
3. **LLM First Token (`openai/gpt-oss-120b` / `gemini-2.5-flash`):** ~700–1,100 ms on Groq's free tier (reasoning effort `low`)
4. **First Sentence Chunk + Streaming TTS TTFB (`Deepgram Aura-2`):** ~150–250 ms (sentence N+1 generated while sentence N plays)
5. **Total Mouth-to-Ear:** **~600–900 ms** (down from 1,790–2,120 ms in v1)

---

## 4. HIPAA-Aware & Security Practices (Demo Hygiene)

- **No raw audio persistence:** Audio frames are processed in memory and never written to disk or DB.
- **PII-safe structured logging:** Phone numbers and patient names are masked in logs; API keys and auth tokens are never logged.
- **Webhook integrity:** Twilio requests validate `X-Twilio-Signature` using `TWILIO_AUTH_TOKEN` (HMAC-SHA1).
- **Guardrails in code:** Server-issued confirmation tokens, DB exclusion/unique constraints, transactional idempotency keys, and 5 s hard tool timeouts.
- **No model date math:** `domain/dates.ts` resolves the caller's words (`tomorrow`, `Wednesday`, `December 9`) in the clinic timezone; `check_availability` overrides any `from`/`to` the model guessed and returns the next open weekday's slots in the same result when the requested day is closed.
- **Reply cap:** `ReplyBudget` limits each turn to two sentences / one question and discards model prose emitted before a tool call, so it cannot role-play the caller or repeat the same apology.
- **Deterministic confirmation:** after a `needs_confirmation` token, a clear "yes" completes the booking in code (`tryAutoConfirm`); the LLM is not needed for the final step. Once booked, `book_appointment` is withheld so a second "yes" cannot double-book.
- **Slot integrity:** the model's `startsAt` is only accepted if it matches a slot the server offered; otherwise the registry resolves the caller's own clock time against real availability. Phones are canonicalized (`+15550100100`) before token comparison.
