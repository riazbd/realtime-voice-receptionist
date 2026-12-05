#!/usr/bin/env python3
"""
Kokoro TTS sidecar.

Loads the Kokoro-82M ONNX model once, warms it up, then exposes a tiny
streaming HTTP API:

  POST /synthesize  {"text": "..."}  -> raw PCM s16le, chunked
  GET  /health                       -> JSON status

Kokoro runs entirely on-device (no API key, no network after model download),
so this keeps the prototype at $0.

Why a sidecar: loading the Kokoro model takes ~1-2 s, so it stays resident.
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
from kokoro_onnx import Kokoro

MAX_TEXT_CHARS = 600
SAMPLE_RATE = 24000  # Kokoro outputs 24 kHz

KOKORO = None
MODEL_NAME = ""
MODEL_DIR = ""
LOAD_MS = 0
WARMUP_MS = 0
SYNTH_LOCK = threading.Lock()


def log(event: str, **fields) -> None:
    payload = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), "event": event, **fields}
    print(json.dumps(payload, ensure_ascii=True), file=sys.stderr, flush=True)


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

    def _chunk(self, data: bytes) -> None:
        if not data:
            self.wfile.write(b"0\r\n\r\n")
        else:
            self.wfile.write(f"{len(data):X}\r\n".encode("ascii"))
            self.wfile.write(data)
            self.wfile.write(b"\r\n")
        self.wfile.flush()

    def do_GET(self) -> None:  # noqa: N802
        if self.path.split("?")[0] != "/health":
            self._json(404, {"error": "not_found"})
            return
        self._json(
            200,
            {
                "ok": KOKORO is not None,
                "voice": MODEL_NAME,
                "sampleRate": SAMPLE_RATE,
                "channels": 1,
                "format": "s16le",
                "loadMs": LOAD_MS,
                "warmupMs": WARMUP_MS,
                "pid": os.getpid(),
            },
        )

    def do_POST(self) -> None:  # noqa: N802
        if self.path.split("?")[0] != "/synthesize":
            self._json(404, {"error": "not_found"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0 or length > 16 * 1024:
            self._json(400, {"error": "bad_content_length"})
            return
        try:
            payload = json.loads(self.rfile.read(length))
            text = str(payload.get("text", "")).strip()
            voice = str(payload.get("voice", "") or MODEL_NAME or "af_sky")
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
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

        started = time.perf_counter()
        total_bytes = 0
        first_ms = None
        try:
            with SYNTH_LOCK:
                audio, _ = KOKORO.create(
                    text, voice=voice, speed=1.0, lang="en-us"
                )
                # Kokoro returns float32 in [-1, 1]; convert to s16le
                pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype(np.int16).tobytes()
                if first_ms is None:
                    first_ms = round((time.perf_counter() - started) * 1000)
                total_bytes += len(pcm)
                self._chunk(pcm)
            self._chunk(b"")
            log(
                "synthesized",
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


def main() -> int:
    global KOKORO, MODEL_NAME, MODEL_DIR, LOAD_MS, WARMUP_MS

    parser = argparse.ArgumentParser(description="Kokoro streaming TTS sidecar")
    parser.add_argument("--port", type=int, default=int(os.environ.get("KOKORO_PORT", "5001")))
    parser.add_argument("--host", default=os.environ.get("KOKORO_HOST", "127.0.0.1"))
    parser.add_argument("--model-dir", default=os.environ.get("KOKORO_MODEL_DIR", ".voices/kokoro"))
    parser.add_argument("--voice", default=os.environ.get("KOKORO_VOICE", "af_sky"))
    args = parser.parse_args()

    model_path = os.path.join(args.model_dir, "model.onnx")
    voices_path = os.path.join(args.model_dir, "voices.npz")
    if not os.path.exists(model_path):
        print(
            f"Model not found: {model_path}\n"
            f"Download from https://huggingface.co/onnx-community/Kokoro-82M-ONNX\n"
            f"or run `npm run setup:tts`",
            file=sys.stderr,
        )
        return 2
    if not os.path.exists(voices_path):
        print(
            f"Voices not found: {voices_path}\n"
            f"Run `npm run setup:tts` to generate voices.npz",
            file=sys.stderr,
        )
        return 2

    started = time.perf_counter()
    KOKORO = Kokoro(model_path, voices_path)
    MODEL_NAME = args.voice
    MODEL_DIR = args.model_dir
    LOAD_MS = round((time.perf_counter() - started) * 1000)

    # Warm up so the first caller doesn't pay graph allocation
    warm_started = time.perf_counter()
    for _ in KOKORO.create("All set.", voice=MODEL_NAME, speed=1.0, lang="en-us"):
        pass
    WARMUP_MS = round((time.perf_counter() - warm_started) * 1000)

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    print(
        json.dumps(
            {
                "event": "tts_ready",
                "voice": MODEL_NAME,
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
