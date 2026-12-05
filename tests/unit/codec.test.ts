import { describe, expect, it } from "vitest";
import {
  linearToMuLawSample,
  muLawToLinearSample,
  muLawToPcm16,
  pcm16ToMuLaw,
  pcm16ToTwilioMuLaw,
  resamplePcm16,
} from "../../src/server/audio/codec";

describe("G.711 mu-law codec and resampler", () => {
  it("round-trips 16-bit PCM samples through mu-law with bounded quantization error", () => {
    const samples = [0, 500, -500, 4000, -4000, 16000, -16000];
    for (const s of samples) {
      const encoded = linearToMuLawSample(s);
      const decoded = muLawToLinearSample(encoded);
      expect(Math.abs(decoded - s)).toBeLessThan(Math.max(150, Math.abs(s) * 0.06));
    }
  });

  it("converts PCM16 buffers to mu-law and back preserving length ratio", () => {
    const pcm = Buffer.alloc(320); // 160 samples (20 ms at 8 kHz)
    for (let i = 0; i < 160; i++) {
      pcm.writeInt16LE(Math.round(Math.sin(i / 8) * 12000), i * 2);
    }
    const muLaw = pcm16ToMuLaw(pcm);
    expect(muLaw.length).toBe(160);
    const back = muLawToPcm16(muLaw);
    expect(back.length).toBe(320);
  });

  it("resamples 24 kHz TTS PCM down to 8 kHz Twilio mu-law (1/3 sample count)", () => {
    const samples24k = 480; // 20 ms at 24 kHz
    const pcm24k = Buffer.alloc(samples24k * 2);
    for (let i = 0; i < samples24k; i++) {
      pcm24k.writeInt16LE(Math.round(Math.sin(i / 20) * 10000), i * 2);
    }
    const muLaw = pcm16ToTwilioMuLaw(pcm24k, 24_000);
    expect(muLaw.length).toBe(160); // 20 ms at 8 kHz
  });

  it("upsamples 8 kHz PCM to 16 kHz PCM", () => {
    const pcm8k = Buffer.alloc(160 * 2);
    pcm8k.writeInt16LE(1000, 0);
    pcm8k.writeInt16LE(2000, 2);
    const pcm16k = resamplePcm16(pcm8k, 8000, 16000);
    expect(pcm16k.length).toBe(320 * 2);
  });
});
