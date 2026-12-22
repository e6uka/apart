import { EventEmitter } from "node:events";
import type net from "node:net";
import { LineSplitter } from "../shared/native";

const OPEN = 1;
const CLOSED = 3;

export class NativeLink extends EventEmitter {
  readyState = OPEN;
  private readonly splitter = new LineSplitter();

  constructor(private readonly socket: net.Socket) {
    super();
    socket.on("close", () => {
      this.readyState = CLOSED;
      this.emit("close");
    });
    socket.on("error", () => undefined);
  }

  receive(chunk: string): void {
    for (const line of this.splitter.push(chunk)) this.emit("message", line);
  }

  send(text: string): void {
    if (this.readyState === OPEN) this.socket.write(`${text}\n`);
  }

  close(code: number, reason: string): void {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSED;
    this.socket.end(`${JSON.stringify({ closed: { code, reason } })}\n`);
  }

  terminate(): void {
    this.socket.destroy();
  }
}
