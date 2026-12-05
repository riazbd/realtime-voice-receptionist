# Latency measurements

Measured with [`scripts/bench-latency.mjs`](../../scripts/bench-latency.mjs) against the running server on 2026-12-06. The raw per-turn data is in the JSON files in this folder.

**Hardware:** Intel Core i5-4590T (4 cores, 2.0 GHz, 2014), 8 GB RAM, Windows 11, home internet. That CPU matters most for the local TTS numbers.

**Providers:** Groq `whisper-large-v3` (batch STT), Groq `openai/gpt-oss-120b` (LLM, reasoning effort low), and local TTS (Piper `en_US-lessac-medium` or Kokoro-82M `af_sky`). All free tier. No Deepgram key was available for this run (see [Streaming STT and TTS](#streaming-stt-and-tts)).

## What each number means

All timings come from the server's own clock, per caller turn:

| Column | From | To |
|---|---|---|
| STT | caller audio received | transcript back (upload + transcription) |
| LLM first token | LLM request | first token of the spoken answer. On tool turns this includes round 1 (the tool call), the database lookup, and round 2's first token. |
| TTS first audio | first text of the answer reaches TTS | first audio chunk back |
| **First audio** | end of caller speech | first reply audio sent to the caller. A "let me check" filler counts. |
| **Answer audio** | end of caller speech | first audio of the actual answer (filler excluded) |

**Not included:**
- Endpointing, meaning how long we wait to decide the caller stopped talking. It is configured, not measured: 650 ms redemption in the browser VAD, and `endpointing=300` for Deepgram streaming.
- Carrier and network transit.
- The phone's jitter buffer.

With `n` between 8 and 16 turns per run, P95 is close to the worst observed turn. Read it that way.

## Results

### Piper TTS, real STT (`--audio`, n = 8): the recommended local setup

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

## Streaming STT and TTS

This run uses **batch** STT: the caller's whole utterance is uploaded when they stop talking, which costs about 300 ms P50 in the table above. The code also supports Deepgram Nova-3 **streaming** STT, which transcribes while the caller talks so only the final word is left after endpointing. It also supports Deepgram Aura-2 streaming TTS. Both need a `DEEPGRAM_API_KEY` (a free $200 credit, no card needed). To measure them:

```bash
# .env: DEEPGRAM_API_KEY=..., STT_PROVIDER=deepgram, TTS_PROVIDER=deepgram
npm run dev
node scripts/bench-latency.mjs --audio --calls 3 --out docs/latency/deepgram-audio.json
```

Vendor-published figures for those services are not reproduced here, because they were not measured on this setup.

## Remaining budget, largest first

1. **Answer audio on tool turns (1.5 s P50).** Two LLM rounds plus a database call. Next step: answer common lookups (availability) from a server template and skip round 2 entirely, at the cost of some phrasing flexibility.
2. **Round 1 is buffered.** The model sometimes writes prose before deciding to call a tool, and that prose was hallucinated dialogue, so round-1 text is held until the round ends. Next step: speak round-1 text speculatively and cancel it if a tool call arrives.
3. **Batch STT (about 300 ms).** Switch to streaming STT (Deepgram), which is already implemented.
4. **Local TTS on an old CPU.** Use a streaming TTS service in production. The `FallbackTts` wrapper keeps the local sidecar as a failover.
