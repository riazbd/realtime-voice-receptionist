export interface TtsChunk {
  /** Raw PCM, little-endian signed 16-bit. */
  pcm: Buffer;
  sampleRate: number;
  channels: 1;
}

export interface TtsHealth {
  ok: boolean;
  voice?: string;
  sampleRate?: number;
  loadMs?: number;
  warmupMs?: number;
}

export interface TtsProvider {
  readonly name: string;
  synthesize(text: string, options: { signal: AbortSignal }): AsyncIterable<TtsChunk>;
  health?(): Promise<TtsHealth>;
}

export type TtsErrorCode = "unreachable" | "bad_response" | "upstream" | "text_too_long";

export class TtsError extends Error {
  constructor(
    message: string,
    readonly code: TtsErrorCode,
    readonly status?: number,
  ) {
    super(message);
    this.name = "TtsError";
  }
}
