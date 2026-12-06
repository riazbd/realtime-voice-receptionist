/**
 * Pure audio helpers shared by the mic worklet, the player and the tests.
 * No DOM or Web Audio types here, so everything runs under Node too.
 */

/** Little-endian signed 16-bit PCM bytes to Float32 samples in [-1, 1). */
export function int16ToFloat32(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  const samples = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(samples);
  const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 2);
  for (let i = 0; i < samples; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

export function floatToInt16(sample: number): number {
  const s = Math.max(-1, Math.min(1, sample));
  return s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
}

/**
 * Streaming sample-rate converter for the microphone: 44.1/48 kHz in, 16 kHz out.
 *
 * Three cascaded biquad low-pass sections (6th order, cutoff 0.42 x the target rate)
 * remove what would alias, then linear interpolation picks the output
 * samples. State carries across blocks, so 128-sample worklet quanta join seamlessly.
 * Plain decimation (the old client) folded everything above 8 kHz back into the
 * speech band.
 */
export class Downsampler {
  private readonly ratio: number;
  private readonly stages: Biquad[];
  private t = 0;
  private prev = 0;

  constructor(
    readonly fromRate: number,
    readonly toRate: number,
  ) {
    if (toRate > fromRate) throw new Error("Downsampler only reduces the sample rate");
    this.ratio = fromRate / toRate;
    const cutoff = toRate * 0.42;
    this.stages = fromRate === toRate ? [] : [0, 1, 2].map(() => new Biquad(fromRate, cutoff));
  }

  process(input: Float32Array): Int16Array {
    let filtered = input;
    for (const stage of this.stages) filtered = stage.run(filtered);
    if (this.ratio === 1) return Int16Array.from(filtered, floatToInt16);

    const out: number[] = [];
    const n = filtered.length;
    while (true) {
      const i = Math.floor(this.t);
      if (i + 1 >= n) break;
      const frac = this.t - i;
      const a = i < 0 ? this.prev : filtered[i]!;
      const b = filtered[i + 1]!;
      out.push(floatToInt16(a + (b - a) * frac));
      this.t += this.ratio;
    }
    this.t -= n;
    if (n > 0) this.prev = filtered[n - 1]!;
    return Int16Array.from(out);
  }
}

/** RBJ cookbook low-pass, Q = 1/sqrt(2). */
class Biquad {
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(sampleRate: number, cutoff: number) {
    const w0 = (2 * Math.PI * cutoff) / sampleRate;
    const cos = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    this.b0 = (1 - cos) / 2 / a0;
    this.b1 = (1 - cos) / a0;
    this.b2 = (1 - cos) / 2 / a0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  run(input: Float32Array): Float32Array {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const x = input[i]!;
      const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
      this.x2 = this.x1;
      this.x1 = x;
      this.y2 = this.y1;
      this.y1 = y;
      out[i] = y;
    }
    return out;
  }
}

/** One sentence of Riley's reply as scheduled on the audio clock (seconds). */
export interface PlaybackSpan {
  utteranceId: string;
  sentenceId: number;
  startAt: number;
  endAt: number;
}

/**
 * Which sentence is audible at `now`, and how far into it. Barge-in reports this so
 * the server keeps only what the caller actually heard. The sentence that most
 * recently *arrived* is the wrong answer: with streaming playback the next sentence
 * is usually queued while the current one is still playing.
 */
export function locatePlayback(
  spans: readonly PlaybackSpan[],
  now: number,
): { utteranceId: string; sentenceId: number; playedMs: number } | null {
  let current: PlaybackSpan | null = null;
  for (const span of spans) {
    if (span.startAt <= now) current = span;
    else break;
  }
  if (!current) {
    const first = spans[0];
    return first ? { utteranceId: first.utteranceId, sentenceId: first.sentenceId, playedMs: 0 } : null;
  }
  const playedMs = Math.max(0, Math.min(now, current.endAt) - current.startAt) * 1000;
  return { utteranceId: current.utteranceId, sentenceId: current.sentenceId, playedMs: Math.round(playedMs) };
}
