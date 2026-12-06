export interface PollOptions {
  timeoutMs: number;
  intervalMs: number;
  stop?: () => boolean;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
}

export type PollResult<T> = { done: true; value: T } | { done: false; stopped: boolean; lastError: unknown };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function pollUntil<T>(attempt: () => Promise<T | null | undefined | false>, options: PollOptions): Promise<PollResult<T>> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? pause;
  const deadline = now() + options.timeoutMs;
  let lastError: unknown;
  for (;;) {
    if (options.stop?.()) return { done: false, stopped: true, lastError };
    try {
      const value = await attempt();
      if (value !== null && value !== undefined && value !== false) return { done: true, value };
    } catch (error) {
      lastError = error;
    }
    if (options.stop?.()) return { done: false, stopped: true, lastError };
    if (now() >= deadline) return { done: false, stopped: false, lastError };
    await wait(options.intervalMs);
  }
}
