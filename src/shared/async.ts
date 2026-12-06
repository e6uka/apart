interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  readonly settled: boolean;
}

export function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let settled = false;
  const promise = new Promise<T>((done) => {
    resolve = (value) => {
      settled = true;
      done(value);
    };
  });
  return { promise, resolve, get settled() { return settled; } };
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class SingleFlight<K, T> {
  private readonly flights = new Map<K, Promise<T>>();

  run(key: K, start: () => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing) return existing;
    const flight: Promise<T> = start().finally(() => {
      if (this.flights.get(key) === flight) this.flights.delete(key);
    });
    this.flights.set(key, flight);
    return flight;
  }

  get(key: K): Promise<T> | undefined {
    return this.flights.get(key);
  }

  forget(key: K): void {
    this.flights.delete(key);
  }
}

export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private waiting = 0;

  get pending(): number {
    return this.waiting;
  }

  run<T>(step: () => Promise<T>): Promise<T> {
    this.waiting += 1;
    const result = this.tail.then(step);
    const settled = result.then(() => undefined, () => undefined).then(() => {
      this.waiting -= 1;
    });
    this.tail = settled;
    return result;
  }
}

export class FailableWaiters<W extends { fail: (error: Error) => void }> {
  private readonly waiters = new Set<W>();

  add(waiter: W): W {
    this.waiters.add(waiter);
    return waiter;
  }

  delete(waiter: W): void {
    this.waiters.delete(waiter);
  }

  snapshot(): W[] {
    return Array.from(this.waiters);
  }

  failAll(error: Error): void {
    const all = this.snapshot();
    this.waiters.clear();
    for (const waiter of all) waiter.fail(error);
  }
}

export class TimedWaiters<K, R> {
  private waiters = new Set<{ key: K; settle: (result: R) => void }>();

  get size(): number {
    return this.waiters.size;
  }

  wait(key: K, timeoutMs: number, onTimeout: () => R): Promise<R> {
    return new Promise<R>((resolve) => {
      const waiter = {
        key,
        settle: (result: R) => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          resolve(result);
        },
      };
      const timer = setTimeout(() => waiter.settle(onTimeout()), timeoutMs);
      this.waiters.add(waiter);
    });
  }

  settleFirst(matches: (key: K) => boolean, result: R): boolean {
    for (const waiter of this.waiters) {
      if (!matches(waiter.key)) continue;
      waiter.settle(result);
      return true;
    }
    return false;
  }

  settleAll(result: R): void {
    for (const waiter of Array.from(this.waiters)) waiter.settle(result);
  }
}

interface StateMachineOptions<S extends string> {
  allowed?: Record<S, readonly S[]>;
  onEnter?: (next: S, previous: S, detail: string) => void;
}

export class StateMachine<S extends string> {
  private current: S;

  constructor(initial: S, private readonly options: StateMachineOptions<S> = {}) {
    this.current = initial;
  }

  get state(): S {
    return this.current;
  }

  is(...states: S[]): boolean {
    return states.includes(this.current);
  }

  go(next: S, detail = ""): boolean {
    if (next === this.current) return false;
    if (this.options.allowed && !this.options.allowed[this.current].includes(next)) return false;
    this.enter(next, detail);
    return true;
  }

  enter(next: S, detail = ""): void {
    const previous = this.current;
    this.current = next;
    this.options.onEnter?.(next, previous, detail);
  }

  restore(state: S): void {
    this.current = state;
  }
}

export class BoundedSet<T> {
  private readonly values = new Set<T>();

  constructor(private readonly limit: number) {}

  has(value: T): boolean {
    return this.values.has(value);
  }

  add(value: T): void {
    this.values.delete(value);
    this.values.add(value);
    while (this.values.size > this.limit) this.values.delete(this.values.values().next().value as T);
  }
}

export class BoundedMap<K, V> extends Map<K, V> {
  constructor(private readonly max: number, private readonly onEvict?: (key: K, value: V) => void) {
    super();
  }

  override set(key: K, value: V): this {
    super.delete(key);
    super.set(key, value);
    while (this.size > this.max) {
      const oldest = this.keys().next().value as K;
      const evicted = this.get(oldest) as V;
      super.delete(oldest);
      this.onEvict?.(oldest, evicted);
    }
    return this;
  }
}

export function pushBounded<T>(list: T[], item: T, max: number): void {
  list.push(item);
  while (list.length > max) list.shift();
}

export class Epochs {
  private readonly keyed = new Map<string, number>();
  private all = 0;

  current(key: string): number {
    return this.all + (this.keyed.get(key) ?? 0);
  }

  bump(key: string): void {
    this.keyed.set(key, (this.keyed.get(key) ?? 0) + 1);
  }

  bumpAll(): void {
    this.all += 1;
  }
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
  private entries = new Map<number, { resolve: (value: T) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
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

export async function saveThenAssign<T>(save: (next: T) => Promise<void>, assign: (next: T) => void, next: T): Promise<void> {
  await save(next);
  assign(next);
}
