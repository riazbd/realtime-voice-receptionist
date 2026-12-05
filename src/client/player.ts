/**
 * Minimal PCM sentence player.
 *
 * The server sends one sentence at a time as raw s16le frames with a sample
 * rate header. We buffer a sentence, schedule it on the AudioContext, and keep
 * scheduling back-to-back so there are no gaps between sentences. Phase 4 uses
 * stopAll() for barge-in.
 */
export class PcmPlayer {
  private readonly sources = new Set<AudioBufferSourceNode>();
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private sampleRate = 0;
  private nextStartTime = 0;
  private totalScheduledMs = 0;
  readonly analyser: AnalyserNode;
  /** AudioContext time (seconds) when the current sentence started playing. */
  private currentSentenceStart = 0;
  /** Duration of the current sentence in seconds. */
  private currentSentenceDuration = 0;

  constructor(private readonly ctx: AudioContext) {
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 128;
    this.analyser.smoothingTimeConstant = 0.78;
    this.analyser.connect(ctx.destination);
  }

  beginSentence(sampleRate: number): void {
    this.chunks = [];
    this.bytes = 0;
    this.sampleRate = sampleRate;
  }

  append(data: ArrayBuffer): void {
    if (data.byteLength === 0) return;
    this.chunks.push(new Uint8Array(data));
    this.bytes += data.byteLength;
  }

  /** Decode the buffered sentence and schedule it after the previous one. */
  endSentence(): void {
    if (this.bytes < 2 || this.sampleRate <= 0) {
      this.resetSentence();
      return;
    }

    const frames = Math.floor(this.bytes / 2);
    const pcm = new Uint8Array(frames * 2);
    let offset = 0;
    for (const chunk of this.chunks) {
      const take = Math.min(chunk.byteLength, pcm.byteLength - offset);
      pcm.set(chunk.subarray(0, take), offset);
      offset += take;
      if (offset >= pcm.byteLength) break;
    }

    const buffer = this.ctx.createBuffer(1, frames, this.sampleRate);
    const channel = buffer.getChannelData(0);
    const view = new DataView(pcm.buffer);
    for (let i = 0; i < frames; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }

    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.analyser);

    const startAt = Math.max(this.ctx.currentTime + 0.03, this.nextStartTime);
    source.start(startAt);
    this.currentSentenceStart = startAt;
    this.currentSentenceDuration = buffer.duration;
    this.nextStartTime = startAt + buffer.duration;
    this.sources.add(source);
    source.onended = () => this.sources.delete(source);
    this.totalScheduledMs += buffer.duration * 1000;
    this.resetSentence();
  }

  get scheduledMs(): number {
    return this.totalScheduledMs;
  }

  /** Milliseconds of audio already queued but not yet played. */  remainingMs(): number {
    return Math.max(0, (this.nextStartTime - this.ctx.currentTime) * 1000);
  }

  /** Stop all playback and return milliseconds played into the current sentence. */
  stopAll(): number {
    let playedMs = 0;
    if (this.currentSentenceDuration > 0 && this.ctx.currentTime > this.currentSentenceStart) {
      playedMs = Math.min(
        (this.ctx.currentTime - this.currentSentenceStart) * 1000,
        this.currentSentenceDuration * 1000,
      );
    }
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        /* already ended */
      }
    }
    this.sources.clear();
    this.resetSentence();
    this.nextStartTime = 0;
    this.currentSentenceStart = 0;
    this.currentSentenceDuration = 0;
    return playedMs;
  }

  private resetSentence(): void {
    this.chunks = [];
    this.bytes = 0;
  }
}
