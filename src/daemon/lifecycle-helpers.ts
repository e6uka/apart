import type { EventEmitter } from "node:events";
import fs from "node:fs/promises";

export function singleFlight<A extends unknown[], T>(run: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  let inFlight: Promise<T> | null = null;
  return (...args) => {
    if (!inFlight) {
      const flight: Promise<T> = run(...args).finally(() => {
        if (inFlight === flight) inFlight = null;
      });
      inFlight = flight;
    }
    return inFlight;
  };
}

export class KeyedMemo<T> {
  private key: string | null = null;
  private value: Promise<T> | null = null;

  run(key: string, start: () => Promise<T>): Promise<T> {
    if (this.key === key && this.value) return this.value;
    const value = start();
    this.key = key;
    this.value = value;
    value.then(() => undefined, () => {
      if (this.value === value) this.clear();
    });
    return value;
  }

  clear(): void {
    this.key = null;
    this.value = null;
  }
}

export class PendingRequests<T = unknown> {
  private entries = new Map<number, { resolve: (value: T) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;

  get size(): number {
    return this.entries.size;
  }

  start(timeoutMs: number, timeoutError: () => Error, send: (id: number) => void): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.entries.delete(id);
        reject(timeoutError());
      }, timeoutMs);
      this.entries.set(id, { resolve, reject, timer });
      try {
        send(id);
      } catch (error) {
        this.reject(id, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  resolve(id: number, value: T): boolean {
    const entry = this.take(id);
    entry?.resolve(value);
    return entry !== undefined;
  }

  reject(id: number, error: Error): boolean {
    const entry = this.take(id);
    entry?.reject(error);
    return entry !== undefined;
  }

  rejectAll(error: Error): void {
    const entries = Array.from(this.entries.values());
    this.entries.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private take(id: number) {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    this.entries.delete(id);
    clearTimeout(entry.timer);
    return entry;
  }
}

export async function readTextIfExists(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readJsonIfExists(file: string): Promise<unknown | null> {
  const text = await readTextIfExists(file);
  return text === null ? null : JSON.parse(text);
}

export function safeEmit(emitter: EventEmitter, event: string, args: unknown[], onError?: (error: unknown) => void): void {
  for (const listener of emitter.rawListeners(event)) {
    try {
      (listener as (...values: unknown[]) => unknown).apply(emitter, args);
    } catch (error) {
      onError?.(error);
    }
  }
}
