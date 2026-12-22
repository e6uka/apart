import net from "node:net";
import type { Readable, Writable } from "node:stream";
import { FrameJoiner, frames, HOST_CHUNK_CHARS, LineSplitter, type NativeFrame } from "../shared/native";

const RETRY_MS = 1000;
const MAX_FRAME_BYTES = 128 * 1024 * 1024;

export interface NativeHostOptions {
  origin: string;
  browserPid: number;
  endpoint: () => Promise<string | null>;
  input: Readable;
  output: Writable;
}

export function encodeFrame(frame: NativeFrame): Buffer {
  const body = Buffer.from(JSON.stringify(frame), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

export class FrameReader {
  private chunks: Buffer[] = [];
  private size = 0;

  push(chunk: Buffer): NativeFrame[] {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const found: NativeFrame[] = [];
    while (this.size >= 4) {
      if (this.chunks[0].length < 4) this.chunks = [Buffer.concat(this.chunks)];
      const length = this.chunks[0].readUInt32LE(0);
      if (length > MAX_FRAME_BYTES) throw new Error("message too large");
      if (this.size < 4 + length) break;
      const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
      found.push(JSON.parse(all.toString("utf8", 4, 4 + length)) as NativeFrame);
      const rest = all.subarray(4 + length);
      this.chunks = rest.length ? [rest] : [];
      this.size = rest.length;
    }
    return found;
  }
}

function tryConnect(endpoint: string | null): Promise<net.Socket | null> {
  if (!endpoint) return Promise.resolve(null);
  return new Promise((resolve) => {
    const socket = net.connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => resolve(null));
  });
}

export async function runNativeHost(options: NativeHostOptions): Promise<void> {
  const { input, output } = options;
  let ended = false;
  let daemon: net.Socket | null = null;
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const send = (frame: NativeFrame) => output.write(encodeFrame(frame));
  const stop = () => {
    ended = true;
    daemon?.destroy();
    finish();
  };
  const reader = new FrameReader();
  const joiner = new FrameJoiner();
  input.on("data", (chunk: Buffer) => {
    try {
      for (const frame of reader.push(chunk)) {
        const text = "d" in frame ? joiner.push(frame) : null;
        if (text !== null) daemon?.write(`${text}\n`);
      }
    } catch {
      stop();
    }
  });
  input.on("end", stop);
  input.on("error", stop);
  output.on("error", stop);

  let told = false;
  while (!ended) {
    const socket = await tryConnect(await options.endpoint().catch(() => null));
    if (socket) {
      daemon = socket;
      break;
    }
    if (!told) send({ s: "waiting" });
    told = true;
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, RETRY_MS))]);
  }
  if (!daemon) return;
  if (ended) {
    daemon.destroy();
    return;
  }
  const socket = daemon;
  const splitter = new LineSplitter();
  let closing: { code?: number; reason?: string } = {};
  socket.setEncoding("utf8");
  socket.write(`${JSON.stringify({ type: "extension", origin: options.origin, pid: options.browserPid })}\n`);
  send({ s: "up" });
  socket.on("data", (chunk: string) => {
    for (const line of splitter.push(chunk)) {
      if (line.startsWith('{"closed":')) closing = (JSON.parse(line) as { closed: typeof closing }).closed;
      else for (const frame of frames(line, HOST_CHUNK_CHARS)) if (!send(frame)) {
        socket.pause();
        output.once("drain", () => socket.resume());
      }
    }
  });
  socket.on("error", () => undefined);
  socket.on("close", () => {
    if (ended) return;
    output.write(encodeFrame({ s: "down", ...closing }), () => stop());
  });
  await done;
}
