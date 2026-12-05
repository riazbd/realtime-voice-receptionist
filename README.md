# Riley: a real-time AI phone receptionist, built from scratch

Riley answers the phone for a dental clinic (the fictional "Riverside Dental"). It understands the caller, checks real availability in PostgreSQL, books and reschedules, takes messages, sends texts, transfers to staff, and calls patients back. It leaves a voicemail when a machine answers.

There is no voice platform underneath. The pipeline, turn-taking, telephony bridge and tool layer are all written here in **Node.js + TypeScript**: speech-to-text → LLM with tool calling → text-to-speech, streamed over **Twilio** or **Telnyx** media streams, with a browser simulator for testing without a phone.

- **178 automated tests** (unit + integration against real PostgreSQL and real WebSockets): `npm test`
- **Measured latency**, not estimates: [docs/latency](docs/latency/README.md)

## What it does

| Capability | How | Where |
|---|---|---|
| Streaming voice pipeline | STT → LLM (streamed, tool calling) → sentence chunker → TTS. Audio is played while later sentences are still being synthesized. | [conversation-agent.ts](src/server/agent/conversation-agent.ts) |
| Barge-in | Caller speech cancels the LLM and TTS (`AbortController`), flushes carrier audio (`clear`), and history keeps **only what the caller actually heard**, worked out from playback marks | [media-session.ts](src/server/providers/telephony/media-session.ts) |
| Turn-taking and silence | Deepgram endpointing (`endpointing=300`), Silero VAD in the browser, an energy-VAD fallback. Silent callers are re-prompted twice, then politely hung up on. | same |
| Twilio | Inbound and outbound calls, bidirectional Media Streams (μ-law 8 kHz ↔ PCM, written by hand), webhook signature checks, SMS | [twilio.ts](src/server/providers/telephony/twilio.ts) |
| Telnyx | Call Control answer with bidirectional PCMU streaming, Ed25519 webhook signatures, transfer, SMS. Same call logic as Twilio. | [telnyx.ts](src/server/providers/telephony/telnyx.ts) |
| Warm and cold transfer | Warm: caller on hold, staff hear a briefing and press 1. If nobody accepts, the caller returns to the AI to leave a message. | [warm-transfer.ts](src/server/providers/telephony/warm-transfer.ts) |
| Voicemail detection | Async AMD on outbound calls. Greets a human immediately, stays quiet through a voicemail greeting, leaves a message after the beep, texts a follow-up. | [amd.ts](src/server/providers/telephony/amd.ts) |
| Tool calling | `check_availability`, `book_appointment`, `reschedule`, `lookup_customer`, `take_message`, `transfer_to_human`, `send_sms`. 5 s timeouts, two-step confirmation tokens, idempotency keys. | [tools/](src/server/tools/) |
| Guardrails | Dates resolved in code, never by the model. The server owns the booked slot. Replies capped at 2 sentences / 1 question. Booking claims the model invents are dropped. | [domain/](src/server/domain/) |
| Provider choice | STT: Deepgram Nova-3 streaming, Groq Whisper. LLM: OpenAI, Groq gpt-oss-120b, Gemini 2.5 Flash, through one streaming tool-calling adapter. TTS: Deepgram Aura-2, Piper, Kokoro, with automatic failover to the local engine. | [providers/](src/server/providers/) |
| Monitoring | Per-turn STT / LLM / TTS / total latency stored in `turn_metrics`, a live dashboard with P50/P95, a tool log, barge-in diffs, and structured JSON logs with masked phone numbers | [dashboard](src/client/dashboard.ts) |

## Architecture

```
 Caller (PSTN)                         Browser simulator
     │                                        │
 Twilio Media Streams ── /ws/twilio ┐         │ 16 kHz PCM + JSON
 Telnyx Media Streaming ─ /ws/telnyx┤         │ /ws/phone
                                    ▼         ▼
                     CarrierMediaSession   PhoneSession
                     (one call flow; a small "wire" adapter per carrier:
                      parse events, build media / clear / mark frames)
                                    │
             μ-law 8 kHz ⇄ PCM (hand-written G.711 + resampler)
                                    │
        STT ── Deepgram streaming (speech_started → barge-in, speech_final → turn)
                                    │
        ConversationAgent
          ├─ LLM stream with tool calls (OpenAI / Groq / Gemini)
          ├─ ReplyBudget + booking-claim guard
          ├─ SentenceChunker → clause split → TTS (phrase cache → provider → fallback)
          └─ ToolRegistry ── PostgreSQL (appointments, patients, calls, turn_metrics, sms_outbox)
                                    │
        DashboardHub ── /ws/dashboard (live latency waterfall, tool log, barge-in diffs)
```

`CarrierMediaSession` does not know which carrier it is talking to. Adding Telnyx needed no changes to the call flow: only a wire adapter (envelope parsing, about 40 lines), a REST client and signature verification.

## Latency

Measured on a 2014 quad-core i5 with free-tier providers (Groq Whisper batch STT, Groq gpt-oss-120b, local Piper TTS). Full method and raw data: [docs/latency](docs/latency/README.md).

| Real STT, n = 8 turns | P50 | P95 |
|---|---|---|
| End of speech → **first audio** | **980 ms** | 1464 ms |
| End of speech → **first audio of the actual answer** | 1387 ms | 1998 ms |

Where the milliseconds went (P50):

| Stage | No-tool turn | Tool turn |
|---|---|---|
| STT (batch upload + transcription) | 303 ms | 305 ms |
| LLM to first spoken token | 325 ms | 948 ms (round 1 + DB + round 2) |
| TTS to first audio | 216 ms | 399 ms |
| Caller hears something | 1335 ms | 829 ms ("One moment, let me check.") |

Not measured, and added on a real call:
- endpointing: configured at 300 ms for Deepgram and 650 ms for the browser VAD
- carrier transit
- the handset's jitter buffer

Measuring found real problems, which are now fixed:
- The answer was not pipelined into TTS after tool calls.
- Long sentences went to TTS whole.
- The TTS metric silently included LLM time.
- A booking confirmation was never spoken.

The first run was 14.4 s P50. The write-up has the details.

## How a call works

**Inbound.** Twilio or Telnyx opens a media stream. Riley greets from cached audio and streams the caller's audio to STT. Each final transcript starts a turn. The agent may call tools and streams the answer back as 20 ms μ-law frames. A `mark` after each sentence tells the server what has actually been played.

**Barge-in.** When STT reports `speech_started` while Riley is talking, the server sends `clear` to the carrier, aborts the LLM and TTS, and trims the assistant's history to the words already played. The model then never believes it said something the caller didn't hear.

**Outbound reminder with voicemail detection.** The call is placed with `AsyncAmd=true`, so the caller is not kept waiting on the verdict.
- A short "Hello?" from a person is greeted immediately.
- A long monologue (a voicemail greeting) gets silence until Twilio's `machine_end_*` verdict arrives after the beep. Riley then leaves a message with the clinic's number, hangs up, and texts the details.

**Warm transfer (Twilio).**
1. The caller's leg moves into a private conference with hold music.
2. Staff are dialed and hear a short briefing built in code: the caller's number, the reason, and their last words.
3. Staff press 1 to join the caller.
4. No answer, busy, declined or no key press: the caller is reconnected to Riley, who apologizes and takes a message.

The briefing stays in server memory. Callback URLs carry only a random room id, so no patient details reach the carrier's request logs.

## Hard problems worth reading about

- **Dates are never done by the model.** The model once mapped "Wednesday" to a Sunday and kept repeating "we're closed". `check_availability` now takes the caller's own words ("next Friday", "December 9") and [dates.ts](src/server/domain/dates.ts) resolves them in the clinic's timezone. A closed day returns the next open day's real slots in the same tool call.
- **The server owns the booked slot.** The model's `startsAt` is trusted only if it matches a slot the server offered. It once sent a 2024 date on a 2026 call.
- **Confirmation does not depend on the LLM.** After a read-back, a clear "yes" completes the booking in code, which also covers a rate-limited LLM. `book_appointment` is then withheld so a second "yes" cannot double-book. A partial unique index enforces the same thing in the database.
- **"Heard" vs "sent".** Audio goes to the carrier faster than real time, so "sent" is not "heard". Carrier `mark` echoes drive barge-in truncation, the silence timer, and waiting for "connecting you now" to finish before a transfer.

## Run it

Requirements: Node 20.19+ (developed on 24), Docker (for PostgreSQL), Python 3.10+ (for the local TTS sidecar).

```bash
npm install
npm run db:up && npm run db:migrate
cp .env.example .env           # add a free GROQ_API_KEY (no card); DEEPGRAM_API_KEY is optional
npm run setup:tts              # one-time: Python venv + local voices
npm run dev                    # server :8787, simulator :5173, TTS sidecar :5001
```

- Open <http://localhost:5173> for the simulator: a dialer, live transcript, clinic board, and a latency waterfall. It has no-microphone demo scenarios.
- <http://localhost:5173/dashboard.html> has the full event log.
- On a laptop CPU, set `TTS_PROVIDER=piper`. Kokoro sounds better but cannot keep up in real time without a GPU (see the [measurements](docs/latency/README.md)).

### Real phone calls (Twilio)

1. Get a trial number (verify your own phone as a caller ID), and set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` and `TWILIO_TRANSFER_NUMBER` in `.env`.
2. Expose the server: `npx cloudflared tunnel --url http://127.0.0.1:8787`, then set `PUBLIC_BASE_URL` to the https URL and restart.
3. Set the number's voice webhook to `POST {PUBLIC_BASE_URL}/twilio/voice`. Outbound reminders start from the simulator's **Dial Reminder** button.

### Real phone calls (Telnyx)

Create a Call Control application with webhook `{PUBLIC_BASE_URL}/telnyx/webhook`, assign a number, and set `TELNYX_API_KEY`, `TELNYX_PHONE_NUMBER` and `TELNYX_PUBLIC_KEY` (enables signature checks).

### Tests and benchmarks

```bash
npm test                                   # 178 tests; integration tests need the Docker DB
npm run build                              # typecheck + production bundle
npm run bench -- --audio                   # P50/P95 per stage against a running server
```

On Windows, run tests from a path with an uppercase drive letter (`C:\...`). Vitest loads twice under `c:\...` and every suite fails with `Cannot read properties of undefined (reading 'config')`.

## Privacy and safety

- Raw audio is never stored. Logs mask phone numbers and never contain secrets.
- Twilio webhooks are checked with HMAC-SHA1 and Telnyx webhooks with Ed25519, including a replay window.
- Only fixed phrases are cached as audio. Generated replies, which may contain patient details, never are.
- Double-booking is prevented by a database constraint, not by prompt wording.

## Limitations and next steps

- **Telnyx** has inbound calls, cold transfer and SMS. Warm transfer and outbound/AMD are Twilio-only so far. The carrier-neutral session makes both an adapter-level change.
- **No WebRTC or SIP endpoint.** Phone audio arrives through carrier media streams over WebSocket, and the browser simulator uses WebSocket PCM.
- **Free-tier limits.** Groq allows 8K tokens/minute, so a long, busy call can get rate-limited. The agent retries, then apologizes, and the booking path does not need the LLM to finish.
- **Not production-hardened.** The dashboard and REST endpoints have no authentication, and media-stream WebSocket upgrades are not signature-checked. No load testing has been done.
- **Latency.** The next wins are template answers for availability (skipping LLM round 2), speculative TTS on round 1, and streaming STT. They are ranked in [docs/latency](docs/latency/README.md#remaining-budget-largest-first).
