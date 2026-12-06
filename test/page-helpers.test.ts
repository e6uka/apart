import { describe, expect, it } from "vitest";
import { BoundedSet, Epochs, SerialQueue, SingleFlight, WaiterSet } from "../src/daemon/page-helpers";

describe("page helpers", () => {
  it("forgets the oldest entries of a bounded set", () => {
    const set = new BoundedSet<string>(2);
    set.add("a");
    set.add("b");
    set.add("c");
    expect([set.has("a"), set.has("b"), set.has("c")]).toEqual([false, true, true]);
  });

  it("fails every waiter once", () => {
    const waiters = new WaiterSet<{ fail: (error: Error) => void }>();
    const seen: string[] = [];
    waiters.add({ fail: (error) => seen.push(error.message) });
    waiters.add({ fail: (error) => seen.push(error.message) });
    waiters.failAll(new Error("gone"));
    waiters.failAll(new Error("again"));
    expect(seen).toEqual(["gone", "gone"]);
  });

  it("counts epochs per key and for everything", () => {
    const epochs = new Epochs();
    const before = epochs.current("a");
    epochs.bump("b");
    expect(epochs.current("a")).toBe(before);
    epochs.bump("a");
    expect(epochs.current("a")).toBe(before + 1);
    epochs.bumpAll();
    expect(epochs.current("b")).toBe(2);
  });

  it("shares one flight per key until it lands or is forgotten", async () => {
    const flights = new SingleFlight<string, number>();
    let starts = 0;
    const releases: ((value: number) => void)[] = [];
    const start = () => {
      starts += 1;
      return new Promise<number>((resolve) => releases.push(resolve));
    };
    const first = flights.run("k", start);
    const second = flights.run("k", start);
    expect(starts).toBe(1);
    flights.forget("k");
    flights.run("k", start);
    expect(starts).toBe(2);
    for (const release of releases) release(1);
    await first;
    await second;
  });

  it("runs queue steps one at a time even after a failure", async () => {
    const queue = new SerialQueue();
    const order: string[] = [];
    const failing = queue.run(async () => {
      order.push("a");
      throw new Error("x");
    });
    const next = queue.run(async () => {
      order.push("b");
    });
    await expect(failing).rejects.toThrow("x");
    await next;
    expect(order).toEqual(["a", "b"]);
    expect(queue.pending).toBe(0);
  });
});
