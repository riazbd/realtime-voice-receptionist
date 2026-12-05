export interface SttRequest {
  /** Complete WAV file (16 kHz mono s16le). */
  wav: Uint8Array;
  signal: AbortSignal;
  language?: string;
}

export interface SttResult {
  text: string;
  /** Wall-clock time spent in the provider, including network. */
  ms: number;
}

export interface StreamingSttCallbacks {
  onSpeechStarted?: () => void;
  onInterim?: (text: string) => void;
  onFinal?: (event: { text: string; sttMs: number; audioMs: number }) => void;
  onError?: (error: SttError) => void;
  onClose?: () => void;
}

export interface StreamingSttOptions {
  encoding: "linear16" | "mulaw";
  sampleRate: number;
  language?: string;
  callbacks: StreamingSttCallbacks;
}

export interface StreamingSttSession {
  sendAudio(audio: Uint8Array): void;
  finalize(): void;
  close(): void;
}

export interface SttProvider {
  readonly name: string;
  readonly model: string;
  readonly supportsStreaming?: boolean;
  transcribe(request: SttRequest): Promise<SttResult>;
  openStream?(options: StreamingSttOptions): StreamingSttSession;
}

export class SttError extends Error {
  constructor(
    message: string,
    readonly code:
      | "auth"
      | "rate_limited"
      | "timeout"
      | "bad_request"
      | "upstream"
      | "audio_too_large",
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "SttError";
  }
}
