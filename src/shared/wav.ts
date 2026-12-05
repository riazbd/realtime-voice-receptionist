/**
 * Minimal, dependency-free WAV (PCM s16le) helpers shared by browser and server.
 * The browser records Float32 mono at 16 kHz; the server re-validates the header
 * before forwarding audio to a paid-per-second STT provider.
 */

export const TARGET_SAMPLE_RATE = 16_000;

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
  dataBytes: number;
  durationMs: number;
}

export class WavError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WavError";
  }
}

/** Encode mono Float32 samples ([-1, 1]) as a 16-bit PCM WAV file. */
export function encodeWav(
  samples: Float32Array,
  sampleRate = TARGET_SAMPLE_RATE,
): Uint8Array {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new WavError("sampleRate must be a positive number");
  }
  const channels = 1;
  const bytesPerSample = 2;
  const dataBytes = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * bytesPerSample, true); // byte rate
  view.setUint16(32, channels * bytesPerSample, true); // block align
  view.setUint16(34, 8 * bytesPerSample, true); // bits per sample
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    // Asymmetric scaling is the standard int16 conversion: -1 -> -32768, 1 -> 32767.
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Validate and describe a WAV file. Walks chunks instead of assuming a 44-byte
 * header, because browser encoders are not all identical.
 */
export function parseWav(bytes: Uint8Array): WavInfo {
  if (bytes.byteLength < 44) throw new WavError("audio too short to be a WAV file");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readAscii(view, 0, 4) !== "RIFF") throw new WavError("missing RIFF header");
  if (readAscii(view, 8, 4) !== "WAVE") throw new WavError("not a WAVE file");

  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataBytes = 0;

  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (body + size > bytes.byteLength) throw new WavError(`truncated ${id} chunk`);

    if (id === "fmt ") {
      if (size < 16) throw new WavError("invalid fmt chunk");
      const audioFormat = view.getUint16(body, true);
      if (audioFormat !== 1) throw new WavError("only PCM WAV is supported");
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === "data") {
      dataOffset = body;
      dataBytes = size;
    }
    // Chunks are word-aligned.
    offset = body + size + (size % 2);
  }

  if (!sampleRate || !channels) throw new WavError("missing fmt chunk");
  if (dataOffset < 0) throw new WavError("missing data chunk");
  if (channels !== 1) throw new WavError(`expected mono audio, got ${channels} channels`);
  if (bitsPerSample !== 16) throw new WavError(`expected 16-bit audio, got ${bitsPerSample}-bit`);

  const blockAlign = channels * (bitsPerSample / 8);
  const frames = Math.floor(dataBytes / blockAlign);
  const durationMs = Math.round((frames / sampleRate) * 1000);

  return { sampleRate, channels, bitsPerSample, dataOffset, dataBytes, durationMs };
}

function readAscii(view: DataView, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}
