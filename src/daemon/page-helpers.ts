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

export class WaiterSet<W extends { fail: (error: Error) => void }> {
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
