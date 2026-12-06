/**
 * AudioWorklet that turns the microphone into 20 ms frames of 16 kHz s16le PCM on
 * the audio thread (replaces the deprecated ScriptProcessorNode). Frames go to the
 * main thread as transferable buffers, which forwards them to the server.
 */
import { Downsampler } from "./audio-math";

declare const sampleRate: number;
declare function registerProcessor(name: string, processor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

const TARGET_RATE = 16_000;
const FRAME_SAMPLES = 320; // 20 ms

class MicCaptureProcessor extends AudioWorkletProcessor {
  private readonly downsampler = new Downsampler(sampleRate, TARGET_RATE);
  private frame = new Int16Array(FRAME_SAMPLES);
  private filled = 0;

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    const samples = this.downsampler.process(channel);
    for (let i = 0; i < samples.length; i++) {
      this.frame[this.filled++] = samples[i]!;
      if (this.filled === FRAME_SAMPLES) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(FRAME_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("mic-capture", MicCaptureProcessor);
