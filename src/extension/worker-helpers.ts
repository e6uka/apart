export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

export class SerialStore<T> {
  private queue = new SerialQueue();
  private queued = false;

  constructor(
    private readonly area: chrome.storage.StorageArea,
    private readonly key: string,
    private readonly snapshot: () => T,
  ) {}

  schedule(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => void this.flush());
  }

  flush(): Promise<void> {
    this.queued = false;
    return this.queue.run(async () => {
      await this.area.set({ [this.key]: this.snapshot() }).catch(() => undefined);
    });
  }

  async load(): Promise<unknown> {
    const stored = await this.area.get(this.key).catch(() => ({}) as Record<string, unknown>);
    return stored[this.key];
  }
}

export class SingleFlight<K, T> {
  private flights = new Map<K, Promise<T>>();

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
}

export class WaiterSet<K, R> {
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

export class StateMachine<S extends string> {
  constructor(
    private current: S,
    private readonly onEnter: (next: S, previous: S, detail: string) => void,
  ) {}

  get state(): S {
    return this.current;
  }

  is(...states: S[]): boolean {
    return states.includes(this.current);
  }

  enter(next: S, detail = ""): void {
    const previous = this.current;
    this.current = next;
    this.onEnter(next, previous, detail);
  }

  restore(state: S): void {
    this.current = state;
  }
}
