# Riley: a real-time AI phone receptionist, built from scratch

Riley answers the phone for a dental clinic (the fictional "Riverside Dental"). She understands the caller and checks real availability in PostgreSQL. She books and reschedules visits, takes messages, sends texts and transfers to staff. She also calls patients back and leaves a voicemail when a machine answers.

There is no voice platform underneath. The pipeline, turn-taking, telephony bridge and tool layer are all written here in **Node.js + TypeScript**: streaming speech-to-text → LLM with tool calling → streaming text-to-speech. It runs over **Twilio** or **Telnyx** media streams, or in the browser through the web app below.

**Try it live: <https://voice.riaznur.com>**, press Call Riley and talk.

- **Starts speaking 0.6 s after the caller's turn ends** (P50, server-side, streaming Deepgram + Groq). That's 1.4 s from the caller's last word, counting the wait to be sure they've finished. [Measured, with raw data](docs/latency/README.md).
- **230 automated tests**: unit tests, plus integration tests against real PostgreSQL and real WebSockets. `npm test`
- **End-to-end check in real Chrome**: a spoken call through a fake microphone, and a full typed booking. `node scripts/ui-check.mjs`

![A call in progress: live captions on the left, the clinic's schedule updating on the right](docs/screenshots/call.png)

## Try it

**Live demo: <https://voice.riaznur.com>** (use Chrome, Edge or Safari, allow the microphone). Open it, press **Call Riley** and talk. Or run it locally (below). Riley greets you, and you can ask the things a patient would ask. While you talk:

- **Captions** light up word by word, in time with her voice. If you talk over her, she stops, and the words you never heard are struck through. The model remembers only what you heard.
- **What she did** appears under each answer in plain words ("Found 4 openings Friday afternoon", "Booked Sam Carter for Friday at 12:00 PM").
- **The clinic panel** (schedule, messages, call log) updates live as she books.
- **How fast** shows how long each answer took, timed in your browser.

Typing works too, and so do the suggested questions. A phone layout is included.

<p>
<img src="docs/screenshots/idle.png" width="62%" alt="The start screen: Call the front desk">
<img src="docs/screenshots/mobile-call.png" width="23%" alt="A call on a phone-sized screen">
</p>

## What it does

| Capability | How | Where |
|---|---|---|
| Streaming voice pipeline | STT → LLM (streamed, tool calling) → sentence and clause chunker → TTS. A sentence plays while the next one is still being synthesized. | [conversation-agent.ts](src/server/agent/conversation-agent.ts) |
| Barge-in | Caller speech cancels the LLM and TTS (`AbortController`) and flushes carrier audio (`clear`). History keeps **only what the caller actually heard**, worked out from playback marks. | [media-session.ts](src/server/providers/telephony/media-session.ts) |
| Turn-taking and silence | Deepgram endpointing (`endpointing=300`), Silero VAD in the browser, an energy-VAD fallback. Silent callers are re-prompted twice, then politely hung up on. When the caller is done ("that's all, bye"), Riley says goodbye and hangs up once it has played. | same |
| Low-latency TTS | Deepgram Aura-2 over a **pooled, pre-warmed WebSocket** (Speak / Flush / Clear) with rate budgets, a warm spare socket and an HTTP fallback. First audio dropped from ~910 ms to ~350 ms. | [deepgram-ws.ts](src/server/providers/tts/deepgram-ws.ts) |
| LLM failover | Groq gpt-oss-120b first. On a rate limit or an outage, the turn moves to Gemini 3.5 Flash-Lite before any word is spoken, and the failed provider cools down. Gemini thought signatures round-trip across providers. | [fallback.ts](src/server/providers/llm/fallback.ts) |
| Twilio | Inbound and outbound calls, bidirectional Media Streams (μ-law 8 kHz ↔ PCM, written by hand), webhook signature checks, SMS | [twilio.ts](src/server/providers/telephony/twilio.ts) |
| Telnyx | Call Control answer with bidirectional PCMU streaming, Ed25519 webhook signatures, transfer, SMS. Same call logic as Twilio. | [telnyx.ts](src/server/providers/telephony/telnyx.ts) |
| Warm and cold transfer | Warm: caller on hold, staff hear a briefing and press 1. If nobody accepts, the caller returns to Riley to leave a message. | [warm-transfer.ts](src/server/providers/telephony/warm-transfer.ts) |
| Voicemail detection | Async AMD on outbound calls. Greets a human immediately, stays quiet through a voicemail greeting, leaves a message after the beep, texts a follow-up. | [amd.ts](src/server/providers/telephony/amd.ts) |
| Tool calling | `check_availability`, `book_appointment`, `reschedule`, `lookup_customer`, `take_message`, `transfer_to_human`, `send_sms`, `end_call` (offered only when the caller sounds finished, and answered without a second LLM round). 5 s timeouts, two-step confirmation tokens, idempotency keys. | [tools/](src/server/tools/) |
| Guardrails | Dates and "the first one" are resolved in code, never by the model. The server owns the booked slot. Replies are capped at 2 sentences and 1 question. Booking claims the model invents are dropped. | [domain/](src/server/domain/) |
| Web app | React 19 + Vite 8. AudioWorklet mic capture with an anti-aliased 16 kHz resampler. Silero VAD (ONNX, lazy-loaded). Gapless streaming playback on one audio clock. Word-timed captions. | [src/client/](src/client/) |
| Monitoring | Per-turn STT / LLM / TTS / total latency stored in `turn_metrics`. Plain-English activity events. Structured JSON logs with masked phone numbers. | [activity.ts](src/server/agent/activity.ts) |

## Architecture

```
 Caller (PSTN)                         Web app (React)
     │                                        │ AudioWorklet → 16 kHz PCM frames
 Twilio Media Streams ── /ws/twilio ┐         │ + JSON control, /ws/phone
 Telnyx Media Streaming ─ /ws/telnyx┤         │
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
          ├─ LLM stream with tool calls: Groq → (on failure) Gemini
          ├─ ReplyBudget + booking-claim guard
          ├─ SentenceChunker → clause split → TTS (phrase cache → Deepgram WS pool → fallback)
          └─ ToolRegistry ── PostgreSQL (appointments, patients, calls, turn_metrics, sms_outbox)
                                    │
        DashboardHub ── /ws/dashboard (live clinic updates for the web app)
```

`CarrierMediaSession` does not know which carrier it is talking to. Adding Telnyx needed no changes to the call flow: only a wire adapter (envelope parsing, about 40 lines), a REST client and signature verification.

## Latency

Streaming run, 12 caller turns: Deepgram Nova-3 streaming STT, Groq gpt-oss-120b, Deepgram Aura-2 over WebSocket. Caller audio was sent in real-time 20 ms frames. Full method and raw data: [docs/latency](docs/latency/README.md).

| n = 12 turns, P50 / P95 | ms |
|---|---|
| End of speech → **first audio** (server) | **627** / 965 |
| End of speech → **first audio of the actual answer** (server) | 1504 / 1822 |
| TTS: text in → first audio out | 353 / 360 |
| Caller-side, **including endpointing**: last word → first audio heard | 1401 / 1706 |

On lookup turns, Riley says "One moment, let me check." from a phrase cache while the tool runs. That is why first audio is well ahead of the answer.

Measuring found real problems, which are now fixed:
- The answer was not pipelined into TTS after tool calls.
- Long sentences went to TTS whole.
- The TTS metric silently included LLM time.
- A booking confirmation was never spoken.
- Each TTS request paid a fresh TLS + HTTP setup, because idle connections drop after about 5 s. This led to the WebSocket pool.

The first run was 14.4 s P50. The write-up has the details, and also covers a fully local setup (Groq Whisper + Piper on a 2014 CPU).

## How a call works

**Inbound.** Twilio or Telnyx opens a media stream. Riley greets from cached audio and streams the caller's audio to STT. Each final transcript starts a turn. The agent may call tools and streams the answer back as 20 ms μ-law frames. A `mark` after each sentence tells the server what has actually been played.

**Barge-in.** When STT reports `speech_started` while Riley is talking, the server sends `clear` to the carrier, aborts the LLM and TTS, and trims the assistant's history to the words already played. The model then never believes it said something the caller didn't hear. In the browser, the same happens on Silero's speech start. The 300 ms of audio before it is replayed to STT, so the caller's first word isn't lost.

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
- **The server owns the booked slot.** The model's `startsAt` is trusted only if it matches a slot the server offered. It once sent a 2024 date on a 2026 call. "The first one" or "the last one" is counted through the times Riley actually read out, in the order she said them. A timestamp with no offset is read as clinic time.
- **"Yes" means the time that was read back.** Each confirmation token remembers the slot it was read back for. If the model's confirming call carries a garbled timestamp, the caller still gets the time they agreed to.
- **Confirmation does not depend on the LLM.** After a read-back, a clear "yes" completes the booking in code, which also covers a rate-limited LLM. `book_appointment` is then withheld so a second "yes" cannot double-book. A partial unique index enforces the same thing in the database.
- **"Heard" vs "sent".** Audio goes to the carrier faster than real time, so "sent" is not "heard". Carrier `mark` echoes drive barge-in truncation, the silence timer, and waiting for "connecting you now" or a goodbye to finish before a transfer or hang-up. The web app plays the same role: one audio clock tells it which word is playing, for captions and for barge-in.

## Run it

Requirements: Node 20.19+ (developed on 24) and Docker (for PostgreSQL). Python 3.10+ is needed only for the local TTS voice.

```bash
npm install
npm run db:up && npm run db:migrate
cp .env.example .env           # add DEEPGRAM_API_KEY and GROQ_API_KEY (both free, no card); GEMINI_API_KEY adds failover
npm run dev                    # server :8787, web app :5173
```

Open <http://localhost:5173> and press **Call Riley**.

- With no Deepgram key, Riley uses Groq Whisper and the local Piper voice. Run `npm run setup:tts` once to install it.
- `npm run db:reset` puts the demo clinic back to its starting schedule.
- `npm run build && npm start` serves the production build from the server alone, on <http://localhost:8787>. The server is bundled with esbuild, so production runs plain `node`.

### Deploy

`Dockerfile` builds one image with the web app and the bundled server. `compose.prod.yml` runs it with its own PostgreSQL behind an existing reverse proxy, which must pass WebSocket upgrades through. HTTPS is required because browsers only allow the microphone on secure pages.

```bash
echo POSTGRES_PASSWORD=$(openssl rand -hex 16) >> .env
PROXY_NETWORK=proxy docker compose -f compose.prod.yml up -d --build
docker exec riley-web node dist/server/db/reset.js     # e.g. nightly from cron, to restore the demo clinic
```

A public demo spends API credit on every call, so browser calls are capped: `MAX_WEB_CALLS` at once (default 4; the next caller is told the line is busy), `MAX_CALL_SECONDS` per call (default 600; Riley says goodbye), and a silent caller is re-prompted twice and then let go. The Twilio and Telnyx media sockets stay closed unless a carrier is configured.

### Real phone calls (Twilio)

1. Get a trial number (verify your own phone as a caller ID), and set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` and `TWILIO_TRANSFER_NUMBER` in `.env`.
2. Expose the server: `npx cloudflared tunnel --url http://127.0.0.1:8787`, then set `PUBLIC_BASE_URL` to the https URL and restart.
3. Set the number's voice webhook to `POST {PUBLIC_BASE_URL}/twilio/voice`.
4. To have Riley call a patient with a reminder:

   ```bash
   curl -X POST localhost:8787/api/calls/outbound -H 'content-type: application/json' \
     -d '{"to":"+15550100199","patientName":"Alex","appointmentLabel":"Thursday at 10:00 AM"}'
   ```

### Real phone calls (Telnyx)

Create a Call Control application with webhook `{PUBLIC_BASE_URL}/telnyx/webhook`, assign a number, and set `TELNYX_API_KEY`, `TELNYX_PHONE_NUMBER` and `TELNYX_PUBLIC_KEY` (enables signature checks).

### Tests and benchmarks

```bash
npm test                                   # 230 tests; integration tests need the Docker DB
npm run build                              # typecheck + production bundle
node scripts/ui-check.mjs --reset          # real Chrome: spoken + typed calls, screenshots (needs npm run dev)
npm run bench -- --stream                  # real-time streamed caller audio, P50/P95 per stage
```

On Windows, run tests from a path with an uppercase drive letter (`C:\...`). Vitest loads twice under `c:\...` and every suite fails with `Cannot read properties of undefined (reading 'config')`.

## Privacy and safety

- Raw audio is never stored. Logs mask phone numbers and never contain secrets.
- Twilio webhooks are checked with HMAC-SHA1 and Telnyx webhooks with Ed25519, including a replay window.
- Only fixed phrases are cached as audio. Generated replies, which may contain patient details, never are.
- Double-booking is prevented by a database constraint, not by prompt wording.
- The activity shown in the web app never includes phone numbers.
- Spend is bounded: a cap on simultaneous browser calls, a maximum call length, a hang-up after long silence, and no carrier sockets unless a carrier is configured.

## Limitations and next steps

- **Telnyx** has inbound calls, cold transfer and SMS. Warm transfer and outbound/AMD are Twilio-only so far. The carrier-neutral session makes both an adapter-level change.
- **No WebRTC or SIP endpoint.** Phone audio arrives through carrier media streams over WebSocket, and the web app sends PCM frames over WebSocket.
- **Not production-hardened.** The clinic and REST endpoints have no authentication (fine for a demo clinic that resets nightly, not for real patient data), and media-stream WebSocket upgrades are not signature-checked. No load testing has been done.
- **Latency.** Lookup answers still take two LLM rounds (about 1.5 s to the answer). The next wins are template answers for availability, which skip round 2, and speculative TTS on round 1. They are ranked in [docs/latency](docs/latency/README.md#remaining-budget-largest-first).
