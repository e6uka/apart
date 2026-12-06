import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { acquireLock } from "../src/cli/lock";
import { pollUntil } from "../src/cli/poll";

function clock() {
  let time = 0;
  return { now: () => time, wait: async (ms: number) => { time += ms; } };
}

describe("pollUntil", () => {
  it("returns the first truthy value", async () => {
    let calls = 0;
    const result = await pollUntil(async () => (++calls === 3 ? "ready" : null), { timeoutMs: 1000, intervalMs: 100, ...clock() });
    expect(result).toEqual({ done: true, value: "ready" });
    expect(calls).toBe(3);
  });

  it("times out and keeps the last error", async () => {
    const result = await pollUntil(async () => { throw new Error("refused"); }, { timeoutMs: 500, intervalMs: 100, ...clock() });
    expect(result.done).toBe(false);
    if (!result.done) {
      expect(result.stopped).toBe(false);
      expect((result.lastError as Error).message).toBe("refused");
    }
  });

  it("stops when asked", async () => {
    let stop = false;
    const result = await pollUntil(async () => { stop = true; return null; }, { timeoutMs: 1000, intervalMs: 100, stop: () => stop, ...clock() });
    expect(result).toMatchObject({ done: false, stopped: true });
  });
});

describe("acquireLock", () => {
  it("lets only one holder in until it releases", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "apart-lock-")), "start.lock");
    const first = await acquireLock(file);
    expect(first).not.toBeNull();
    expect(await acquireLock(file, { pid: process.pid + 1 })).toBeNull();
    await first!.release();
    expect(await acquireLock(file)).not.toBeNull();
  });

  it("takes over a lock whose owner is gone", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "apart-lock-")), "start.lock");
    writeFileSync(file, "999999");
    expect(await acquireLock(file, { isAlive: () => false })).not.toBeNull();
  });

  it("keeps a lock held by a live owner", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "apart-lock-")), "start.lock");
    writeFileSync(file, "999999");
    expect(await acquireLock(file, { isAlive: () => true })).toBeNull();
  });
});
