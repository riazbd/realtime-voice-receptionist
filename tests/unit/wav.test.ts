import { describe, expect, it } from "vitest";
import { encodeWav, parseWav, TARGET_SAMPLE_RATE, WavError } from "../../src/shared/wav";

function headerText(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...Array.from(bytes.slice(offset, offset + length)));
}

describe("encodeWav", () => {
  it("writes a valid 16 kHz mono PCM header and payload", () => {
    const samples = new Float32Array(1600); // 100 ms
    const wav = encodeWav(samples, TARGET_SAMPLE_RATE);

    expect(headerText(wav, 0, 4)).toBe("RIFF");
    expect(headerText(wav, 8, 4)).toBe("WAVE");
    expect(headerText(wav, 12, 4)).toBe("fmt ");
    expect(headerText(wav, 36, 4)).toBe("data");
    expect(wav.byteLength).toBe(44 + samples.length * 2);

    const view = new DataView(wav.buffer);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(samples.length * 2);

    const info = parseWav(wav);
    expect(info.durationMs).toBe(100);
    expect(info.sampleRate).toBe(16000);
  });

  it("clips out-of-range samples instead of wrapping", () => {
    const wav = encodeWav(new Float32Array([2, -2, 0.5]));
    const view = new DataView(wav.buffer);
    expect(view.getInt16(44, true)).toBe(32767);
    expect(view.getInt16(46, true)).toBe(-32768);
    expect(view.getInt16(48, true)).toBe(16383);
  });

  it("rejects an invalid sample rate", () => {
    expect(() => encodeWav(new Float32Array(10), 0)).toThrow(WavError);
  });
});

describe("parseWav", () => {
  it("walks extra chunks and still finds fmt/data", () => {
    const samples = new Float32Array(800);
    const base = encodeWav(samples, TARGET_SAMPLE_RATE);
    // Splice a LIST chunk between fmt and data to prove we don't assume 44 bytes.
    const listBody = new Uint8Array([1, 2, 3, 4]); // even size
    const listChunk = new Uint8Array(8 + listBody.length);
    listChunk.set(new TextEncoder().encode("LIST"), 0);
    new DataView(listChunk.buffer).setUint32(4, listBody.length, true);
    listChunk.set(listBody, 8);

    const out = new Uint8Array(base.byteLength + listChunk.byteLength);
    out.set(base.slice(0, 36), 0); // RIFF..fmt chunk
    out.set(listChunk, 36);
    out.set(base.slice(36), 36 + listChunk.byteLength);
    new DataView(out.buffer).setUint32(4, out.byteLength - 8, true);

    const info = parseWav(out);
    expect(info.durationMs).toBe(50);
    expect(info.dataBytes).toBe(800 * 2);
  });

  it("rejects non-RIFF and stereo input", () => {
    const bad = new Uint8Array(100);
    expect(() => parseWav(bad)).toThrow(/RIFF/);

    const wav = encodeWav(new Float32Array(100));
    const view = new DataView(wav.buffer);
    view.setUint16(22, 2, true); // pretend stereo
    expect(() => parseWav(wav)).toThrow(/mono/);
  });

  it("rejects truncated files", () => {
    const wav = encodeWav(new Float32Array(100));
    expect(() => parseWav(wav.slice(0, 60))).toThrow(/truncated|missing/);
  });
});
