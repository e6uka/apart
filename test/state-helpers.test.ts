import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BoundedMap, deferred, pushBounded, readJsonIfExists, singleFlight, StateMachine } from "../src/daemon/state-helpers";

describe("state helpers", () => {
  it("shares one in-flight call per key and runs again afterwards", async () => {
    const flight = singleFlight<string, number>();
    let runs = 0;
    const start = async () => { runs += 1; await Promise.resolve(); return runs; };
    const [a, b] = await Promise.all([flight("k", start), flight("k", start)]);
    expect(a).toBe(b);
    expect(runs).toBe(1);
    expect(await flight("k", start)).toBe(2);
  });

  it("does not remember a failed flight", async () => {
    const flight = singleFlight<string, number>();
    await expect(flight("k", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await flight("k", async () => 1)).toBe(1);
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
    const machine = new StateMachine<"a" | "b" | "c">("a", { a: ["b"], b: ["c"], c: [] });
    expect(machine.go("c")).toBe(false);
    expect(machine.go("b")).toBe(true);
    expect(machine.go("b")).toBe(false);
    expect(machine.is("b")).toBe(true);
  });

  it("reports whether a deferred has settled", () => {
    const item = deferred<number>();
    expect(item.settled).toBe(false);
    item.resolve(1);
    expect(item.settled).toBe(true);
  });

  it("reads json, treats a missing file as nothing and a broken one as nothing", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "apart-helpers-"));
    writeFileSync(path.join(dir, "ok.json"), "[1]");
    writeFileSync(path.join(dir, "bad.json"), "{");
    expect(await readJsonIfExists(path.join(dir, "ok.json"))).toEqual([1]);
    expect(await readJsonIfExists(path.join(dir, "bad.json"))).toBeUndefined();
    expect(await readJsonIfExists(path.join(dir, "none.json"))).toBeUndefined();
    await expect(readJsonIfExists(dir)).rejects.toThrow();
  });
});
