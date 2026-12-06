import fs from "node:fs/promises";

export interface Deferred<T> {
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

export function singleFlight<K, T>(): (key: K, start: () => Promise<T>) => Promise<T> {
  const flights = new Map<K, Promise<T>>();
  return (key, start) => {
    const existing = flights.get(key);
    if (existing) return existing;
    const flight = start().finally(() => {
      if (flights.get(key) === flight) flights.delete(key);
    });
    flights.set(key, flight);
    return flight;
  };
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

export class StateMachine<S extends string> {
  constructor(private state: S, private readonly allowed: Record<S, readonly S[]>) {}

  get current(): S {
    return this.state;
  }

  is(...states: S[]): boolean {
    return states.includes(this.state);
  }

  go(next: S): boolean {
    if (next === this.state || !this.allowed[this.state].includes(next)) return false;
    this.state = next;
    return true;
  }
}

export async function readJsonIfExists(file: string): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function saveThenAssign<T>(save: (next: T) => Promise<void>, assign: (next: T) => void, next: T): Promise<void> {
  await save(next);
  assign(next);
}
