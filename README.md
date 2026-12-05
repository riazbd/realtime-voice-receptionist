# Riverside Dental — Custom Real-Time Voice Engine ($0 Production-Grade Stack)

A custom-built, low-latency AI phone receptionist built from scratch in **Node.js + TypeScript + Express + WebSockets + PostgreSQL**, supporting both **live browser calling** (with streaming PCM + Silero VAD barge-in) and **real PSTN phone calls via Twilio Programmable Voice & Media Streams**.

---

## Architecture

```
┌──────────── Browser Command Center (/) ──────────────┐   ┌────────── PSTN / Twilio ──────────┐
│ Mic ─► 16 kHz s16le PCM stream (or MicVAD WAV) ──────┼─┐ │ Caller ─► Twilio Programmable Voice │
│ Web Audio Player ◄─ 24 kHz s16le PCM ◄───────────────┼─┤ │  POST /twilio/voice (TwiML)       │
│ Live Postgres Calendar + Turn Latency Waterfall      │ │ │  WS /ws/twilio (μ-law 8 kHz)      │
└──────────────────────────────────────────────────────┘ │ └─────────────────┬─────────────────┘
                                                         ▼                   ▼
┌────────────────────────────── Node.js + TypeScript + Express + ws ──────────────────────┐
│                                                                                         │
│  Audio Codec & Resampler (ITU-T G.711 μ-law 8 kHz ↔ s16le 16/24 kHz)                    │
│         │                                                                               │
│         ▼                                                                               │
│  STT: Deepgram Nova-3 WebSocket (streaming) | Groq Whisper | Mock                       │
│         │  (speech_started → barge-in; interim captions; speech_final → turn)           │
│         ▼                                                                               │
│  ConversationAgent                                                                      │
│   ├─ LLM: Groq (`openai/gpt-oss-120b`) | Gemini 2.5 Flash | Scripted                  │
│   ├─ SentenceChunker → TTS: Kokoro-82M ONNX (local sidecar, `kokoro-onnx`) | Deepgram Aura-2 fallback   │
│   ├─ Barge-In: AbortController + heard-only history truncation + Twilio `clear`         │
│   └─ ToolRegistry: 5s timeout, confirmation tokens, idempotency, Twilio SMS / transfer  │
│                                                                                         │
│  PostgreSQL 17 (appointments, patients, calls, turn_metrics, messages_inbox, sms_outbox)│
└─────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## Stack (100% Free Tier / No Credit Card Required)

| Layer | Technology | Cost / Tier |
|---|---|---|
| **Server & API** | Node.js 24, TypeScript, Express, Zod, `ws` | Open source ($0) |
| **Streaming STT** | **Deepgram Nova-3 WebSocket** (`Groq Whisper` fallback) | $200 free credit, no card |
| **Streaming TTS** | **Kokoro-82M ONNX** (local sidecar via `kokoro-onnx`) | Local $0 — runs on-device, no API key |
| **LLM** | **Groq `openai/gpt-oss-120b`** | Free tier, no card |
| **Telephony** | **Twilio Programmable Voice + Media Streams** (μ-law 8 kHz, outbound, `<Dial>` transfer, SMS) | 30-day free trial, no card |
| **Database** | **PostgreSQL 17** (Docker) with unique slot constraints & idempotency keys | Open source ($0) |

---

## Where Every Millisecond Goes (Latency Budget)

1. **Audio framing:** 20–40 ms (Twilio 20 ms RTP frames / browser PCM chunks).
2. **Endpointing + Streaming STT (Deepgram Nova-3):** ~200–350 ms after end-of-speech because audio streams continuously during speech (unlike batch WAV uploads).
3. **LLM First Token (`openai/gpt-oss-120b` / `gemini-2.5-flash`):** ~700–1,100 ms on Groq's free tier (streaming; reasoning effort `low`).
4. **Sentence Chunker + Streaming TTS TTFB (Deepgram Aura-2):** ~150–250 ms; sentence *N+1* synthesizes while sentence *N* plays.
5. **Barge-In Cancellation:** <50 ms server abort (`AbortController` + Twilio `clear` frame) and heard-only history truncation.

---

## How TTS Selection & Automatic Fallback Work

- **Startup selection:** If `DEEPGRAM_API_KEY` is set (and `TTS_PROVIDER` is unset), the server selects `deepgram` (Aura-2). If `DEEPGRAM_API_KEY` is blank, it selects `kokoro` (local sidecar).
- **Automatic runtime failover (`FallbackTts`):** When `TTS_PROVIDER=deepgram` is active, it automatically wraps Deepgram Aura-2 with your local TTS sidecar (`PIPER_URL`, `http://127.0.0.1:5001`). If Deepgram errors before audio starts (network drop, rate limit, or exhausted credits), the server immediately fails over to the local sidecar for that sentence without dropping the call.
- **Local sidecar (`tts/kokoro_server.py`):** `npm run dev` launches the Kokoro sidecar when `TTS_PROVIDER=kokoro` (or when no Deepgram key is set). `npm run setup:tts` installs `kokoro-onnx` and downloads `model.onnx` + voices into `.voices/kokoro`. Piper remains available via `TTS_PROVIDER=piper` and `tts/server.py`. If `.venv` is not installed yet while Deepgram is active, `scripts/start-tts.mjs` idles cleanly instead of crashing `npm run dev`.

---

## Quick Start

### 1. Install dependencies & database

```bash
npm install
npm run db:up
npm run db:migrate
```

### 2. Configure `.env`

```bash
cp .env.example .env
```

Set your free (no-card) keys in `.env`:
- `DEEPGRAM_API_KEY` — <https://console.deepgram.com/> ($200 free credit, no card; powers Nova-3 streaming STT + Aura-2 TTS)
- `GROQ_API_KEY` — <https://console.groq.com/keys> (free tier, no card; powers `openai/gpt-oss-120b`)
  - *Alternative LLM:* `LLM_PROVIDER=gemini` with `GEMINI_API_KEY` from <https://aistudio.google.com/apikey>
- *(Recommended for offline TTS & automatic Deepgram failover)* Run once to install **Kokoro-82M (`kokoro-onnx`)** and download its weights into `.voices/kokoro`:
  ```bash
  npm run setup:tts
  ```

### 3. Run the Clinic Command Center

```bash
npm run dev
```

Open **<http://localhost:5173>** for the 3-panel **Clinic Command Center**:
- **Left:** Voice dialer, live streaming interim captions, **No-Mic Demo Scenarios** (works even without a microphone), and **Outbound Reminder Call**.
- **Center:** Live conversation transcript + real-time **PostgreSQL Clinic Board** (`Appointments`, `SMS & Inbox`, `Calls`).
- **Right:** Per-turn **STT → LLM → TTS Latency Waterfall**, P50/P95 KPIs, **Barge-In Truncation** diff, and **Tool Execution Log**.

Open **<http://localhost:5173/dashboard.html>** for the full tabular event log.

For a production build:

```bash
npm run build
npm start
```

---

## Live Phone Calls via Twilio (30-Day Free Trial, No Card)

1. Sign up at <https://www.twilio.com/try-twilio> (no credit card required) and claim your **1 trial phone number**.
2. In Twilio Console → **Phone Numbers → Verified Caller IDs**, verify your own personal phone number (trial accounts can only place outbound calls or `<Dial>` transfers to verified numbers).
3. Add these variables to `.env`:
   ```dotenv
   TWILIO_ACCOUNT_SID=AC...
   TWILIO_AUTH_TOKEN=...
   TWILIO_PHONE_NUMBER=+1...
   TWILIO_TRANSFER_NUMBER=+1...   # verified human number for transfer_to_human
   TWILIO_VALIDATE_SIGNATURE=true
   ```
4. Expose your local backend over HTTPS/WSS using a free Cloudflare Quick Tunnel (no account required):
   ```bash
   npx cloudflared tunnel --url http://127.0.0.1:8787
   ```
5. Copy the generated `https://....trycloudflare.com` URL into `.env`:
   ```dotenv
   PUBLIC_BASE_URL=https://your-subdomain.trycloudflare.com
   ```
   Restart `npm run dev` so the server picks up `PUBLIC_BASE_URL`.
6. In Twilio Console → **Phone Numbers → Manage → Active Numbers → your number → Voice Configuration**:
   - **A call comes in:** Webhook → `https://your-subdomain.trycloudflare.com/twilio/voice` (`HTTP POST`)
   - **Call status changes (optional):** `https://your-subdomain.trycloudflare.com/twilio/status` (`HTTP POST`)
7. Call your Twilio number from a phone—or trigger an outbound reminder call from the Command Center UI (`Dial Reminder`).

---

## HIPAA-Aware & Reliability Design

- **No raw audio persistence:** Audio frames stay in memory and are never written to disk or database.
- **PII-safe logging:** Phone numbers are masked in structured logs; secrets are never logged.
- **Webhook verification:** `/twilio/*` routes verify `X-Twilio-Signature` (HMAC-SHA1).
- **Double-booking & retry safety:** `appointments_slot_unique` partial unique index, transactional `idempotency_keys`, two-step `confirmation_tokens`, and 5 s hard tool timeouts.

## Conversation Safety (dates, repetition, rambling)

- **No date math in the model.** The prompt gives only today's date, and `check_availability` accepts the caller's own words (`when: "tomorrow"`, `"Wednesday"`, `"next Friday"`, `"December 9"`). `src/server/domain/dates.ts` resolves them deterministically in the clinic timezone and overrides any `from`/`to` the model guessed. This fixed a real failure where the model mapped "Wednesday" to a Sunday and kept repeating "we're closed on Saturdays".
- **Closed-day recovery in one tool call.** When the resolved day is a weekend, the tool returns `closed: true` plus the next open weekday's real slots (`nextOpen`), so the agent apologizes once and offers them instead of looping.
- **One question per reply.** `ReplyBudget` in `conversation-agent.ts` drops the model's role-played extra turns and caps a reply at two sentences / one question. Prose emitted before a tool call is discarded, so the caller never hears the model invent the caller's side of the conversation.
- **Time-of-day filtering.** "Morning"/"afternoon" is detected server-side and applied to availability, so an afternoon request does not return only 9:00 a.m. slots.
- **Server owns the booked slot.** The model's `startsAt` is only trusted if it matches a slot the server actually offered. Otherwise the registry matches the caller's own clock time (`12:30 p.m.`) against real availability. This caught the model sending `2024-12-09` on a 2026 call.
- **Confirmation does not depend on the LLM.** After a `needs_confirmation` result, a clear "yes" completes the booking in code (`tryAutoConfirm`), reads the real slot back, and offers a text. Once a booking exists, `book_appointment` is removed from the tool set so the caller cannot be double-booked.
- **Phone canonicalization.** `normalizePhone` maps `555-010-0100`, `+1 555 010 0100`, and `(555) 010-0100` to the same `+15550100100`, so a confirmation turn cannot fail with "details changed".

## Honest Limitations

- **Groq free tier is 8K tokens/minute.** A long booking call can hit the limit; the client retries twice after the advertised `retry-after`, but a very active call may still hear "sorry, trouble on my end". Set `LLM_PROVIDER=gemini` (free tier, much higher TPM) if this happens often.
- **Kokoro is local and CPU-bound.** First audio is ~5–7 s on a laptop CPU; later sentences are faster once the model is warm. Deepgram Aura-2 is the low-latency path when a key is available.
- **Browser VAD is not a telephone echo canceller.** Use headphones for the cleanest barge-in; speaker output can occasionally be picked up by the mic.
- **The LLM is still an LLM.** The code guards dates, booking confirmation, and reply length, but it can still phrase things awkwardly. The tools and guardrails, not the prompt, are the source of truth.

---

## Verification

```bash
npm run build   # TypeScript typecheck (tsc --noEmit) + Vite production bundle
npm test        # Unit + integration test suite (Vitest)
```
