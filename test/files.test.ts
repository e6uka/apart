import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { safeEmit } from "../src/daemon/events";
import { readJsonIfExists, readTextIfExists } from "../src/shared/files";

describe("file helpers", () => {
  it("reads json, treats a missing file as nothing and a broken one as nothing", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "apart-helpers-"));
    writeFileSync(path.join(dir, "ok.json"), "[1]");
    writeFileSync(path.join(dir, "bad.json"), "{");
    expect(await readJsonIfExists(path.join(dir, "ok.json"))).toEqual([1]);
    expect(await readJsonIfExists(path.join(dir, "bad.json"))).toBeUndefined();
    expect(await readJsonIfExists(path.join(dir, "none.json"))).toBeUndefined();
    await expect(readJsonIfExists(dir)).rejects.toThrow();
  });

  it("reads text and treats a missing file as null", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "apart-helpers-"));
    writeFileSync(path.join(dir, "a.txt"), "hi");
    expect(await readTextIfExists(path.join(dir, "a.txt"))).toBe("hi");
    expect(await readTextIfExists(path.join(dir, "none.txt"))).toBeNull();
    await expect(readTextIfExists(dir)).rejects.toThrow();
  });
});

describe("safeEmit", () => {
  it("calls every listener even when one throws and reports the error", async () => {
    const { EventEmitter } = await import("node:events");
    const emitter = new EventEmitter();
    const seen: unknown[] = [];
    emitter.on("x", () => { throw new Error("boom"); });
    emitter.on("x", (value) => seen.push(value));
    const errors: string[] = [];
    safeEmit(emitter, "x", [1], (error) => errors.push((error as Error).message));
    expect(seen).toEqual([1]);
    expect(errors).toEqual(["boom"]);
  });
});
