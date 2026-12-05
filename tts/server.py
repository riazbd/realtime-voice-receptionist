#!/usr/bin/env python3
"""
Local neural TTS sidecar (Kokoro-82M ONNX primary, Piper fallback).

Loads the model once, warms it up, then exposes a streaming HTTP API:

  POST /synthesize  {"text": "..."}  -> raw PCM s16le, chunked
  GET  /health                       -> JSON status
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np

MAX_TEXT_CHARS = 1200
MAX_BODY_BYTES = 16 * 1024
CHUNK_SAMPLES = 4800  # ~200 ms at 24 kHz

BACKEND = "none"
ENGINE = None
VOICE_NAME = ""
SAMPLE_RATE = 24000
LOAD_MS = 0
WARMUP_MS = 0
SYNTH_LOCK = threading.Lock()


def log(event: str, **fields) -> None:
    payload = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "event": event, **fields}
    print(json.dumps(payload, ensure_ascii=True), file=sys.stderr, flush=True)


def synthesize_chunks(text: str):
    """Yield raw little-endian s16le PCM byte chunks from the active backend."""
    if BACKEND == "kokoro":
        samples, _sr = ENGINE.create(text, voice=VOICE_NAME, speed=1.02, lang="en-us")
        pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2")
        for offset in range(0, len(pcm), CHUNK_SAMPLES):
            yield pcm[offset : offset + CHUNK_SAMPLES].tobytes()
        return

    for chunk in ENGINE.synthesize(text):
        data = chunk.audio_int16_bytes
        if data:
            yield data


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        return

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?")[0] != "/health":
            self._json(404, {"error": "not_found"})
            return
        self._json(
            200,
            {
                "ok": ENGINE is not None,
                "backend": BACKEND,
                "voice": VOICE_NAME,
                "sampleRate": SAMPLE_RATE,
                "channels": 1,
                "format": "s16le",
                "loadMs": LOAD_MS,
                "warmupMs": WARMUP_MS,
                "pid": os.getpid(),
            },
        )

    def _chunk(self, data: bytes) -> None:
        if not data:
            self.wfile.write(b"0\r\n\r\n")
        else:
            self.wfile.write(f"{len(data):X}\r\n".encode("ascii"))
            self.wfile.write(data)
            self.wfile.write(b"\r\n")
        self.wfile.flush()

    def do_POST(self) -> None:  # noqa: N802
        if self.path.split("?")[0] != "/synthesize":
            self._json(404, {"error": "not_found"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY_BYTES:
            self._json(400, {"error": "bad_content_length"})
            return
        try:
            payload = json.loads(self.rfile.read(length))
            text = str(payload.get("text", "")).strip()
        except (json.JSONDecodeError, UnicodeDecodeError):
            self._json(400, {"error": "bad_json"})
            return
        if not text:
            self._json(400, {"error": "empty_text"})
            return
        if len(text) > MAX_TEXT_CHARS:
            self._json(400, {"error": "text_too_long", "max": MAX_TEXT_CHARS})
            return

        self.send_response(200)
        self.send_header("Content-Type", "audio/L16")
        self.send_header("X-Sample-Rate", str(SAMPLE_RATE))
        self.send_header("X-Channels", "1")
        self.send_header("X-Format", "s16le")
        self.send_header("X-Backend", BACKEND)
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

        started = time.perf_counter()
        total_bytes = 0
        first_ms = None
        try:
            with SYNTH_LOCK:
                for data in synthesize_chunks(text):
                    if not data:
                        continue
                    if first_ms is None:
                        first_ms = round((time.perf_counter() - started) * 1000)
                    total_bytes += len(data)
                    self._chunk(data)
            self._chunk(b"")
            log(
                "synthesized",
                backend=BACKEND,
                chars=len(text),
                bytes=total_bytes,
                firstMs=first_ms,
                totalMs=round((time.perf_counter() - started) * 1000),
            )
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
            log("client_disconnected", chars=len(text))
        except Exception as exc:  # noqa: BLE001
            self.close_connection = True
            log("synth_failed", chars=len(text), error=repr(exc))


def load_kokoro(model_dir: str, voice: str) -> bool:
    global BACKEND, ENGINE, VOICE_NAME, SAMPLE_RATE
    model_path = os.path.join(model_dir, "kokoro-v1.0.onnx")
    voices_path = os.path.join(model_dir, "voices-v1.0.bin")
    if not (os.path.exists(model_path) and os.path.exists(voices_path)):
        return False
    try:
        from kokoro_onnx import Kokoro
    except ImportError:
        return False

    ENGINE = Kokoro(model_path, voices_path)
    BACKEND = "kokoro"
    VOICE_NAME = voice
    SAMPLE_RATE = 24000
    return True


def load_piper(voice_dir: str, model: str) -> bool:
    global BACKEND, ENGINE, VOICE_NAME, SAMPLE_RATE
    voice_path = os.path.join(voice_dir, f"{model}.onnx")
    if not os.path.exists(voice_path):
        return False
    try:
        from piper import PiperVoice
    except ImportError:
        return False

    ENGINE = PiperVoice.load(voice_path)
    BACKEND = "piper"
    VOICE_NAME = model
    SAMPLE_RATE = ENGINE.config.sample_rate
    return True


def main() -> int:
    global LOAD_MS, WARMUP_MS

    parser = argparse.ArgumentParser(description="Local neural streaming TTS sidecar")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PIPER_PORT", "5001")))
    parser.add_argument("--host", default=os.environ.get("PIPER_HOST", "127.0.0.1"))
    parser.add_argument("--backend", default=os.environ.get("LOCAL_TTS_BACKEND", "kokoro"))
    parser.add_argument("--kokoro-dir", default=os.environ.get("KOKORO_MODEL_DIR", ".voices/kokoro"))
    parser.add_argument("--kokoro-voice", default=os.environ.get("KOKORO_VOICE", "af_heart"))
    parser.add_argument("--model", default=os.environ.get("PIPER_MODEL", "en_US-lessac-medium"))
    parser.add_argument("--voice-dir", default=os.environ.get("PIPER_VOICE_DIR", ".voices"))
    args = parser.parse_args()

    started = time.perf_counter()
    loaded = False
    if args.backend == "kokoro":
        loaded = load_kokoro(args.kokoro_dir, args.kokoro_voice)
    if not loaded:
        loaded = load_piper(args.voice_dir, args.model)
    if not loaded:
        print(
            "No local TTS model found. Run `npm run setup:tts` or configure TTS_PROVIDER=deepgram.",
            file=sys.stderr,
        )
        return 2

    LOAD_MS = round((time.perf_counter() - started) * 1000)

    warm_started = time.perf_counter()
    for _ in synthesize_chunks("All set."):
        pass
    WARMUP_MS = round((time.perf_counter() - warm_started) * 1000)

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    print(
        json.dumps(
            {
                "event": "tts_ready",
                "backend": BACKEND,
                "voice": VOICE_NAME,
                "sampleRate": SAMPLE_RATE,
                "loadMs": LOAD_MS,
                "warmupMs": WARMUP_MS,
                "url": f"http://{args.host}:{args.port}",
            }
        ),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
