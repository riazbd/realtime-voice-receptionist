# Latency measurements

Measured with [`scripts/bench-latency.mjs`](../../scripts/bench-latency.mjs) against the running server on 2026-12-06. The raw per-turn data is in the JSON files in this folder.

**Hardware:** Intel Core i5-4590T (4 cores, 2.0 GHz, 2014), 8 GB RAM, Windows 11, home internet. That CPU matters most for the local TTS numbers.

Two setups were measured:
- **Streaming (the default with a Deepgram key):** Deepgram Nova-3 streaming STT, Groq `openai/gpt-oss-120b` (with Gemini 3.5 Flash-Lite as failover), and Deepgram Aura-2 TTS over a pooled WebSocket.
- **Local voice (no Deepgram key):** Groq `whisper-large-v3` batch STT, the same LLM, and local TTS (Piper `en_US-lessac-medium` or Kokoro-82M `af_sky`).

## What each number means

All timings come from the server's own clock, per caller turn:

| Column | From | To |
|---|---|---|
| STT | caller audio received | transcript back (upload + transcription) |
| LLM first token | LLM request | first token of the spoken answer. On tool turns this includes round 1 (the tool call), the database lookup, and round 2's first token. |
| TTS first audio | first text of the answer reaches TTS | first audio chunk back |
| **First audio** | end of caller speech | first reply audio sent to the caller. A "let me check" filler counts. |
| **Answer audio** | end of caller speech | first audio of the actual answer (filler excluded) |
| Heard first / heard answer (`--stream` only) | the caller's last voiced audio, on the benchmark's own clock | the first reply audio arriving at the client. This **includes endpointing** and the network both ways. |

**Not included in the server columns:**
- Endpointing, meaning how long we wait to decide the caller stopped talking. It is configured, not measured: 650 ms redemption in the browser VAD, and `endpointing=300` for Deepgram streaming.
- Carrier and network transit.
- The phone's jitter buffer.

With `n` between 8 and 16 turns per run, P95 is close to the worst observed turn. Read it that way.

## Results

### Streaming: Deepgram STT + Groq + Deepgram TTS over WebSocket (`--stream`, n = 12)

Caller audio (12 recorded turns, a male Aura-2 voice) is sent in real-time 20 ms frames, as on a live call. Raw data: [deepgram-stream.json](deepgram-stream.json).

| Turns | n | STT | LLM first token | TTS first audio | **First audio** | **Answer audio** | Heard first | Heard answer |
|---|---|---|---|---|---|---|---|---|
| all | 12 | 20 / 30 | 1018 / 1328 | 353 / 360 | **627 / 965** | **1504 / 1822** | 1401 / 1706 | 2221 / 2596 |
| no tool call | 3 | 20 / 28 | 498 / 555 | 355 / 360 | 922 / 965 | 922 / 965 | 1657 / 1706 | 1657 / 1706 |
| with tool call | 9 | 20 / 30 | 1107 / 1328 | 353 / 356 | 607 / 796 | 1582 / 1822 | 1363 / 1575 | 2387 / 2596 |

All values are P50 / P95 in ms. With streaming STT, the transcript is ready about 20 ms after the final word, because the words were transcribed while the caller spoke. The gap between "first audio" and "heard first" (about 0.8 s) is mostly endpointing: Deepgram's 300 ms silence window plus its finalization, then the network both ways.

#### The WebSocket TTS finding

Deepgram's HTTP TTS took about **910 ms** to first audio per sentence, though the service's network round trip from here is about 290 ms. Tracing it showed two costs per request:
- a fresh TLS + HTTP setup, because idle keep-alive connections are dropped after about 5 s, which is shorter than the gap between turns;
- a cold start on each new stream.

The fix is [`DeepgramWsTts`](../../src/server/providers/tts/deepgram-ws.ts):
- It keeps a pool of open `wss://api.deepgram.com/v1/speak` sockets, with one warm spare opened ahead of need.
- Each sentence is sent as `Speak` + `Flush`, and audio is read until `Flushed`.
- Barge-in sends `Clear` and waits for `Cleared` before the socket is reused, so no stale audio leaks into the next reply.
- A socket is retired before it hits the service limits (20 flushes a minute, 2400 characters a minute, a 1-hour session).
- A socket that dies before any audio falls back to HTTP, so the caller never hears a gap.

| Same 12 turns, P50 | HTTP TTS | WebSocket TTS |
|---|---|---|
| TTS first audio | 913 | **353** |
| Answer audio (server) | 2011 | **1504** |
| Heard answer (client, with endpointing) | 2772 | **2221** |

### Local voice: Piper TTS, real STT (`--audio`, n = 8)

| Turns | n | STT | LLM first token | TTS first audio | **First audio** | **Answer audio** |
|---|---|---|---|---|---|---|
| all | 8 | 305 / 879 | 333 / 1017 | 306 / 548 | **980 / 1464** | **1387 / 1998** |
| no tool call | 4 | 303 / 879 | 325 / 513 | 216 / 306 | 1335 / 1464 | 1335 / 1464 |
| with tool call | 4 | 305 / 431 | 948 / 1017 | 399 / 548 | 829 / 980 | 1510 / 1998 |

All values are P50 / P95 in ms.

### Piper TTS, text turns (STT skipped, n = 16)

| Turns | n | LLM first token | TTS first audio | **First audio** | **Answer audio** |
|---|---|---|---|---|---|
| all | 16 | 685 / 1387 | 510 / 1223 | **546 / 700** | **1525 / 2702** |
| no tool call | 4 | 233 / 335 | 205 / 406 | 556 / 700 | 556 / 700 |
| with tool call | 12 | 800 / 1387 | 519 / 1223 | 481 / 665 | 1681 / 2702 |

### Kokoro TTS, text turns (n = 8): why Kokoro is not the default

| Turns | n | LLM first token | TTS first audio | First audio | **Answer audio** |
|---|---|---|---|---|---|
| all | 8 | 597 / 1325 | 7060 / 11994 | 382 / 5553 | **8087 / 12919** |

Kokoro sounds better than Piper, but on this CPU it synthesizes at about 2× slower than real time and returns audio only after a whole chunk is done. The phrase cache hides that for the greeting and fillers. Every generated answer still waits 3 to 12 s. Kokoro needs a GPU or a modern CPU to work for live calls.

## What changed because of these measurements

The first benchmark run (Kokoro, before any fixes) showed **14.4 s P50** to first audio across all turns, and 15.6 s on tool turns. Four problems were behind it, and each one is fixed:

1. **No LLM→TTS pipelining after tool calls.** The answer was buffered until the LLM finished, then sent to TTS. The round after a tool result cannot call tools, so it now streams sentence by sentence.
2. **Long single sentences.** "We have 12:00, 12:30 or 1:00 on Friday; which works for you?" went to TTS as one 100+ character chunk. Clause splitting (at `;` and `—`) now sends the first clause sooner.
3. **About 2 s of silence during lookups.** A filler ("One moment, let me check.") now plays the moment the model asks for a lookup. It comes from a startup phrase cache, so it costs about 0 ms of TTS time.
4. **A measurement bug.** `ttsFirstAudioMs` started its clock at turn start, so it silently included LLM time. The TTS column therefore looked like TTS was the whole problem.

While tracing this, the benchmark also exposed a correctness bug. After the caller said "yes", the code-driven booking confirmation was sent to the UI as text but never queued for TTS. Phone callers heard silence at the most important moment of the call. That is fixed and covered by a test.

## Remaining budget, largest first

1. **Answer audio on tool turns (1.6 s P50).** Two LLM rounds plus a database call. Next step: answer common lookups (availability) from a server template and skip round 2 entirely, at the cost of some phrasing flexibility.
2. **Endpointing (about 0.8 s from the last word to "heard first").** Next step: a semantic end-of-turn model, so a finished question doesn't wait out the full silence window, while "my number is 555… 010…" still does.
3. **Round 1 is buffered.** The model sometimes writes prose before deciding to call a tool, and that prose was hallucinated dialogue, so round-1 text is held until the round ends. Next step: speak round-1 text speculatively and cancel it if a tool call arrives.
4. **Local TTS on an old CPU.** For a setup without a Deepgram key, use Piper. Kokoro needs a GPU. The `FallbackTts` wrapper keeps the local voice as a failover behind Deepgram.

Done since the first version of this list: streaming STT (Deepgram, about 300 ms saved over batch) and streaming TTS over a warm WebSocket (about 560 ms saved per sentence).
