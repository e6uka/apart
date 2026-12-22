import { EXTENSION_CHUNK_CHARS, FrameJoiner, frames, NATIVE_HOST, type NativeFrame } from "../shared/native";

export const NATIVE_KEY = "nativeLink";
export const OPEN = 1;

export interface Link {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

const HOST_MISSING = /host not found|forbidden|not (?:have )?permission/i;

export class NativeLink implements Link {
  readyState = 0;
  onopen: Link["onopen"] = null;
  onmessage: Link["onmessage"] = null;
  onclose: Link["onclose"] = null;
  onerror: Link["onerror"] = null;
  onwaiting: (() => void) | null = null;
  private port: chrome.runtime.Port | null = null;
  private readonly joiner = new FrameJoiner();

  constructor() {
    queueMicrotask(() => this.start());
  }

  private start(): void {
    if (this.readyState === 3) return;
    try {
      this.port = chrome.runtime.connectNative(NATIVE_HOST);
    } catch {
      this.end(1006, "The browser no longer lets apart use the private connection. Turn it off and on again in Settings.");
      return;
    }
    this.port.onMessage.addListener((frame: NativeFrame) => this.receive(frame));
    this.port.onDisconnect.addListener(() => {
      const problem = chrome.runtime.lastError?.message ?? "";
      this.end(1006, HOST_MISSING.test(problem) ? "Its helper is not installed. Run apart setup in your terminal." : problem || "Its helper stopped.");
    });
  }

  private receive(frame: NativeFrame): void {
    if ("d" in frame) {
      const text = this.joiner.push(frame);
      if (text !== null) this.onmessage?.({ data: text });
    } else if (frame.s === "waiting") this.onwaiting?.();
    else if (frame.s === "up") {
      this.readyState = OPEN;
      this.onopen?.();
    } else if (frame.s === "down") this.end(frame.code ?? 1006, frame.reason ?? "apart is not running.");
  }

  private end(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.port?.disconnect();
    this.onclose?.({ code, reason });
  }

  send(text: string): void {
    for (const frame of frames(text, EXTENSION_CHUNK_CHARS)) this.port?.postMessage(frame);
  }

  close(): void {
    this.readyState = 3;
    this.port?.disconnect();
  }
}

export function checkNativeHost(): Promise<string | null> {
  return new Promise((resolve) => {
    const link = new NativeLink();
    const finish = (problem: string | null) => {
      clearTimeout(timer);
      link.close();
      resolve(problem);
    };
    const timer = setTimeout(() => finish("Its helper did not answer."), 8000);
    link.onopen = () => finish(null);
    link.onwaiting = () => finish(null);
    link.onclose = ({ reason }) => finish(reason);
  });
}
