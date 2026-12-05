import type { WebSocket } from "ws";
import type { ServerMessage } from "../../../shared/protocol.js";
import type { PhoneChannel } from "./types.js";
import type { Logger } from "../../logger.js";

export class BrowserWsChannel implements PhoneChannel {
  constructor(
    private readonly socket: WebSocket,
    private readonly logger: Logger,
  ) {}

  send(message: ServerMessage): void {
    if (this.socket.readyState !== 1) return;
    try {
      this.socket.send(JSON.stringify(message));
    } catch (error) {
      this.logger.warn("failed to send ws message", { error: String(error) });
    }
  }

  sendAudio(pcm: Buffer): void {
    if (this.socket.readyState !== 1) return;
    try {
      this.socket.send(pcm, { binary: true });
    } catch (error) {
      this.logger.warn("failed to send audio", { error: String(error) });
    }
  }

  close(code: number, reason: string): void {
    try {
      this.socket.close(code, reason);
    } catch {
      /* already closed */
    }
  }
}
