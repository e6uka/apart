import { SerialQueue } from "../shared/async";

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
