/**
 * ITU-T G.711 mu-law codec and linear PCM resampler for telephony <-> voice pipeline bridging.
 *
 * Twilio Media Streams speak 8 kHz mono G.711 mu-law (PCMU).
 * Browser audio and modern neural TTS speak 16 kHz / 24 kHz signed 16-bit PCM (s16le).
 */

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

const EXP_TABLE = [
  0, 0, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3,
  4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
  5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5,
  5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5,
  6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
  6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
  6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
  6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
];

const DECODE_TABLE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const mu = ~i & 0xff;
  const sign = mu & 0x80;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  DECODE_TABLE[i] = sign ? -sample : sample;
}

/** Encode a single 16-bit signed linear PCM sample to 8-bit G.711 mu-law. */
export function linearToMuLawSample(sample: number): number {
  let sign = (sample >> 8) & 0x80;
  if (sign !== 0) sample = -sample;
  if (sample > MULAW_CLIP) sample = MULAW_CLIP;
  sample += MULAW_BIAS;
  const exponent = EXP_TABLE[(sample >> 7) & 0xff] ?? 7;
  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/** Decode a single 8-bit G.711 mu-law byte to 16-bit signed linear PCM. */
export function muLawToLinearSample(muLawByte: number): number {
  return DECODE_TABLE[muLawByte & 0xff] ?? 0;
}

/** Decode G.711 mu-law bytes into little-endian s16le PCM. */
export function muLawToPcm16(muLaw: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(muLaw.length * 2);
  for (let i = 0; i < muLaw.length; i++) {
    out.writeInt16LE(DECODE_TABLE[muLaw[i]! & 0xff] ?? 0, i * 2);
  }
  return out;
}

/** Encode little-endian s16le PCM into G.711 mu-law bytes. */
export function pcm16ToMuLaw(pcm: Uint8Array): Buffer {
  const samples = Math.floor(pcm.byteLength / 2);
  const out = Buffer.allocUnsafe(samples);
  for (let i = 0; i < samples; i++) {
    const low = pcm[i * 2] ?? 0;
    const high = pcm[i * 2 + 1] ?? 0;
    let sample = (high << 8) | low;
    if (sample & 0x8000) sample -= 0x10000;
    out[i] = linearToMuLawSample(sample);
  }
  return out;
}

/**
 * Linear-interpolation resampler for mono s16le PCM.
 * Good enough for speech (8 kHz <-> 16 kHz <-> 24 kHz) with zero allocations overhead.
 */
export function resamplePcm16(pcm: Uint8Array, fromRate: number, toRate: number): Buffer {
  const inSamples = Math.floor(pcm.byteLength / 2);
  if (inSamples === 0 || fromRate === toRate) {
    return Buffer.from(pcm.buffer, pcm.byteOffset, inSamples * 2);
  }
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.allocUnsafe(outSamples * 2);
  const ratio = fromRate / toRate;

  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = readInt16LE(pcm, Math.min(idx, inSamples - 1));
    const s1 = readInt16LE(pcm, Math.min(idx + 1, inSamples - 1));
    const interpolated = Math.round(s0 + (s1 - s0) * frac);
    const clamped = Math.max(-32768, Math.min(32767, interpolated));
    out.writeInt16LE(clamped, i * 2);
  }
  return out;
}

/** Convert arbitrary s16le PCM at `fromRate` directly to 8 kHz G.711 mu-law for Twilio. */
export function pcm16ToTwilioMuLaw(pcm: Uint8Array, fromRate: number): Buffer {
  const at8k = fromRate === 8000 ? pcm : resamplePcm16(pcm, fromRate, 8000);
  return pcm16ToMuLaw(at8k);
}

function readInt16LE(buf: Uint8Array, sampleIndex: number): number {
  const offset = sampleIndex * 2;
  const low = buf[offset] ?? 0;
  const high = buf[offset + 1] ?? 0;
  const val = (high << 8) | low;
  return val & 0x8000 ? val - 0x10000 : val;
}
