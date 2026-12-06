import { describe, expect, it } from "vitest";
import { Downsampler, int16ToFloat32, locatePlayback } from "../../src/client/call/audio-math";

function tone(freq: number, rate: number, seconds: number): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  for (let i = 0; i < out.length; i++) out[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

function rms(samples: Int16Array, skip = 0): number {
  let sum = 0;
  for (let i = skip; i < samples.length; i++) sum += (samples[i]! / 32768) ** 2;
  return Math.sqrt(sum / Math.max(1, samples.length - skip));
}

function inQuanta(ds: Downsampler, input: Float32Array, size = 128): Int16Array {
  const parts: number[] = [];
  for (let i = 0; i < input.length; i += size) parts.push(...ds.process(input.subarray(i, i + size)));
  return Int16Array.from(parts);
}

describe("Downsampler", () => {
  it("produces 16 kHz output of the right length across 128-sample quanta", () => {
    const out = inQuanta(new Downsampler(48_000, 16_000), tone(440, 48_000, 1));
    expect(Math.abs(out.length - 16_000)).toBeLessThanOrEqual(2);
    const odd = inQuanta(new Downsampler(44_100, 16_000), tone(440, 44_100, 1));
    expect(Math.abs(odd.length - 16_000)).toBeLessThanOrEqual(2);
  });

  it("keeps speech frequencies and removes what would alias", () => {
    const speech = rms(inQuanta(new Downsampler(48_000, 16_000), tone(1_000, 48_000, 0.5)), 200);
    // 12 kHz cannot be represented at 16 kHz; plain decimation would fold it to 4 kHz.
    const alias = rms(inQuanta(new Downsampler(48_000, 16_000), tone(12_000, 48_000, 0.5)), 200);
    expect(speech).toBeGreaterThan(0.3);
    expect(alias).toBeLessThan(0.02);
  });
});

describe("int16ToFloat32", () => {
  it("decodes little-endian PCM", () => {
    const bytes = new Uint8Array([0x00, 0x80, 0xff, 0x7f, 0x00, 0x00]);
    expect(Array.from(int16ToFloat32(bytes))).toEqual([-1, 32767 / 32768, 0]);
  });
});

describe("locatePlayback", () => {
  const spans = [
    { utteranceId: "u", sentenceId: 0, startAt: 10, endAt: 12 },
    { utteranceId: "u", sentenceId: 1, startAt: 12, endAt: 15 },
  ];

  it("reports the sentence that is audible, not the one that arrived last", () => {
    expect(locatePlayback(spans, 11.25)).toEqual({ utteranceId: "u", sentenceId: 0, playedMs: 1250 });
    expect(locatePlayback(spans, 13)).toEqual({ utteranceId: "u", sentenceId: 1, playedMs: 1000 });
  });

  it("handles before-start and after-end", () => {
    expect(locatePlayback(spans, 9)).toEqual({ utteranceId: "u", sentenceId: 0, playedMs: 0 });
    expect(locatePlayback(spans, 20)).toEqual({ utteranceId: "u", sentenceId: 1, playedMs: 3000 });
    expect(locatePlayback([], 5)).toBeNull();
  });
});
