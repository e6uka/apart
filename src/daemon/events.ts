import type { EventEmitter } from "node:events";

export function safeEmit(emitter: EventEmitter, event: string, args: unknown[], onError?: (error: unknown) => void): void {
  for (const listener of emitter.rawListeners(event)) {
    try {
      (listener as (...values: unknown[]) => unknown).apply(emitter, args);
    } catch (error) {
      onError?.(error);
    }
  }
}
