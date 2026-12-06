import { int16ToFloat32, locatePlayback, type PlaybackSpan } from "./audio-math";

export interface SentenceInfo {
  utteranceId: string;
  sentenceId: number;
  text: string;
}

export interface PlayerEvents {
  /** The first audio of a sentence is now audible (performance.now() clock). */
  onSentenceStart?: (info: SentenceInfo, at: number) => void;
  /** All audio of a sentence has arrived; its exact length is now known. */
  onSentenceLength?: (info: SentenceInfo, ms: number) => void;
  onPlayingChange?: (playing: boolean) => void;
}

/** Cushion before the first chunk, so network jitter doesn't cause a gap. */
const LEAD_SECONDS = 0.06;

/**
 * Plays Riley's voice as it streams in. Each chunk is scheduled the moment it
 * arrives, back to back on the audio clock, instead of waiting for the whole
 * sentence (the old client did, which added the sentence's full synthesis time
 * to every reply). The schedule doubles as a timeline: captions start each
 * sentence exactly when it becomes audible, and barge-in reports the sentence
 * that was actually playing.
 */
export class StreamingPlayer {
  readonly analyser: AnalyserNode;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private readonly spans: Array<PlaybackSpan & { text: string }> = [];
  private readonly timers = new Set<number>();
  private current: { info: SentenceInfo; sampleRate: number; span: (PlaybackSpan & { text: string }) | null; carry: number | null } | null = null;
  private nextStart = 0;
  private playing = false;

  constructor(
    private readonly ctx: AudioContext,
    private readonly events: PlayerEvents = {},
  ) {
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.6;
    this.analyser.connect(ctx.destination);
  }

  beginSentence(info: SentenceInfo, sampleRate: number): void {
    this.finishSentence();
    this.current = { info, sampleRate, span: null, carry: null };
  }

  append(data: ArrayBuffer): void {
    const cur = this.current;
    if (!cur || data.byteLength === 0) return;
    let bytes = new Uint8Array(data);
    if (cur.carry !== null) {
      const joined = new Uint8Array(bytes.byteLength + 1);
      joined[0] = cur.carry;
      joined.set(bytes, 1);
      bytes = joined;
      cur.carry = null;
    }
    if (bytes.byteLength % 2 === 1) {
      cur.carry = bytes[bytes.byteLength - 1]!;
      bytes = bytes.subarray(0, bytes.byteLength - 1);
    }
    const samples = int16ToFloat32(bytes);
    if (samples.length === 0) return;

    const buffer = this.ctx.createBuffer(1, samples.length, cur.sampleRate);
    buffer.copyToChannel(samples, 0);
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.analyser);

    const now = this.ctx.currentTime;
    const startAt = this.nextStart > now + 0.005 ? this.nextStart : now + LEAD_SECONDS;
    source.start(startAt);
    this.nextStart = startAt + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      if (this.sources.size === 0) this.setPlaying(false);
    };
    this.setPlaying(true);

    if (!cur.span) {
      cur.span = { ...cur.info, startAt, endAt: this.nextStart };
      this.spans.push(cur.span);
      if (this.spans.length > 64) this.spans.splice(0, this.spans.length - 64);
      const info = cur.info;
      const timer = window.setTimeout(() => {
        this.timers.delete(timer);
        this.events.onSentenceStart?.(info, performance.now());
      }, Math.max(0, (startAt - now) * 1000));
      this.timers.add(timer);
    } else {
      cur.span.endAt = this.nextStart;
    }
  }

  endSentence(): void {
    this.finishSentence();
  }

  /** Audio queued but not yet heard. */
  remainingMs(): number {
    return Math.max(0, (this.nextStart - this.ctx.currentTime) * 1000);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  /**
   * Silence everything now (barge-in or hang-up). Returns where playback of
   * `utteranceId` stopped, for the server's heard-only history.
   */
  stopAll(utteranceId?: string): { sentenceId: number; playedMs: number } | null {
    const spans = utteranceId ? this.spans.filter((s) => s.utteranceId === utteranceId) : this.spans;
    const where = locatePlayback(spans, this.ctx.currentTime);
    for (const timer of this.timers) window.clearTimeout(timer);
    this.timers.clear();
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* already ended */
      }
    }
    this.sources.clear();
    this.current = null;
    this.nextStart = 0;
    this.setPlaying(false);
    return where ? { sentenceId: where.sentenceId, playedMs: where.playedMs } : null;
  }

  private finishSentence(): void {
    const cur = this.current;
    if (cur?.span) this.events.onSentenceLength?.(cur.info, Math.round((cur.span.endAt - cur.span.startAt) * 1000));
    this.current = null;
  }

  private setPlaying(playing: boolean): void {
    if (this.playing === playing) return;
    this.playing = playing;
    this.events.onPlayingChange?.(playing);
  }
}
