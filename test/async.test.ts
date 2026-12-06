import { describe, expect, it } from "vitest";
import { BoundedMap, BoundedSet, deferred, Epochs, FailableWaiters, KeyedMemo, PendingRequests, pushBounded, SerialQueue, SingleFlight, StateMachine, TimedWaiters } from "../src/shared/async";

describe("async helpers", () => {
  it("forgets the oldest entries of a bounded set", () => {
    const set = new BoundedSet<string>(2);
    set.add("a");
    set.add("b");
    set.add("c");
    expect([set.has("a"), set.has("b"), set.has("c")]).toEqual([false, true, true]);
  });

  it("fails every waiter once", () => {
    const waiters = new FailableWaiters<{ fail: (error: Error) => void }>();
    const seen: string[] = [];
    waiters.add({ fail: (error) => seen.push(error.message) });
    waiters.add({ fail: (error) => seen.push(error.message) });
    waiters.failAll(new Error("gone"));
    waiters.failAll(new Error("again"));
    expect(seen).toEqual(["gone", "gone"]);
  });

  it("settles timed waiters by match, all at once, or on timeout", async () => {
    const waiters = new TimedWaiters<string, string>();
    const first = waiters.wait("a", 1000, () => "timeout");
    const second = waiters.wait("b", 1000, () => "timeout");
    expect(waiters.settleFirst((key) => key === "b", "hit")).toBe(true);
    expect(waiters.settleFirst((key) => key === "zzz", "hit")).toBe(false);
    expect(await second).toBe("hit");
    expect(waiters.size).toBe(1);
    waiters.settleAll("all");
    expect(await first).toBe("all");
    expect(await waiters.wait("c", 5, () => "timeout")).toBe("timeout");
    expect(waiters.size).toBe(0);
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
    expect(flights.get("k")).toBe(first);
    flights.forget("k");
    expect(flights.get("k")).toBeUndefined();
    flights.run("k", start);
    expect(starts).toBe(2);
    for (const release of releases) release(1);
    await first;
    await second;
  });

  it("shares one in-flight call per key and runs again afterwards", async () => {
    const flight = new SingleFlight<string, number>();
    let runs = 0;
    const start = async () => { runs += 1; await Promise.resolve(); return runs; };
    const [a, b] = await Promise.all([flight.run("k", start), flight.run("k", start)]);
    expect(a).toBe(b);
    expect(runs).toBe(1);
    expect(await flight.run("k", start)).toBe(2);
  });

  it("does not remember a failed flight", async () => {
    const flight = new SingleFlight<string, number>();
    await expect(flight.run("k", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await flight.run("k", async () => 1)).toBe(1);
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

  it("evicts the oldest entry and reports it", () => {
    const evicted: string[] = [];
    const map = new BoundedMap<string, number>(2, (key) => evicted.push(key));
    map.set("a", 1).set("b", 2).set("a", 3).set("c", 4);
    expect([...map.keys()]).toEqual(["a", "c"]);
    expect(evicted).toEqual(["b"]);
  });

  it("keeps only the newest items of a list", () => {
    const list = [1, 2];
    pushBounded(list, 3, 2);
    expect(list).toEqual([2, 3]);
  });

  it("only follows allowed transitions", () => {
    const machine = new StateMachine<"a" | "b" | "c">("a", { allowed: { a: ["b"], b: ["c"], c: [] } });
    expect(machine.go("c")).toBe(false);
    expect(machine.go("b")).toBe(true);
    expect(machine.go("b")).toBe(false);
    expect(machine.is("b")).toBe(true);
    expect(machine.state).toBe("b");
  });

  it("reports entries to the observer and restores silently", () => {
    const seen: string[] = [];
    const machine = new StateMachine<"a" | "b" | "c">("a", { onEnter: (next, previous, detail) => seen.push(`${previous}>${next}:${detail}`) });
    machine.enter("b", "why");
    machine.enter("b");
    expect(machine.go("c", "x")).toBe(true);
    machine.restore("a");
    expect(machine.state).toBe("a");
    expect(seen).toEqual(["a>b:why", "b>b:", "b>c:x"]);
  });

  it("reports whether a deferred has settled", () => {
    const item = deferred<number>();
    expect(item.settled).toBe(false);
    item.resolve(1);
    expect(item.settled).toBe(true);
  });

  it("reuses a memo for the same key and drops it after a failure", async () => {
    const memo = new KeyedMemo<number>();
    let runs = 0;
    expect(await memo.run("a", async () => ++runs)).toBe(1);
    expect(await memo.run("a", async () => ++runs)).toBe(1);
    expect(await memo.run("b", async () => ++runs)).toBe(2);
    await expect(memo.run("c", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await memo.run("c", async () => ++runs)).toBe(3);
  });

  it("matches replies to requests and rejects the rest", async () => {
    const pending = new PendingRequests<string>();
    let sent = 0;
    const answered = pending.start(1000, () => new Error("late"), (id) => { sent = id; });
    expect(pending.resolve(sent, "ok")).toBe(true);
    expect(pending.resolve(sent, "again")).toBe(false);
    expect(await answered).toBe("ok");
    const timedOut = pending.start(5, () => new Error("late"), () => undefined);
    await expect(timedOut).rejects.toThrow("late");
    const failedSend = pending.start(1000, () => new Error("late"), () => { throw new Error("closed"); });
    await expect(failedSend).rejects.toThrow("closed");
    const open = pending.start(1000, () => new Error("late"), () => undefined);
    expect(pending.size).toBe(1);
    pending.rejectAll(new Error("gone"));
    await expect(open).rejects.toThrow("gone");
    expect(pending.size).toBe(0);
  });
});
