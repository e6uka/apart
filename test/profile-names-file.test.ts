import { chmodSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ProfileNames } from "../src/daemon/profiles";

const WORK = "a".repeat(32);
const HOME = "b".repeat(32);

function stored(file: string, entries: Record<string, { browser: string; name: string }>): void {
  writeFileSync(file, JSON.stringify(entries));
}

describe("ProfileNames file handling", () => {
  it("does not cache a failed read", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const dir = mkdtempSync(path.join(os.tmpdir(), "apart-names-"));
    const file = path.join(dir, "profiles.json");
    stored(file, { [WORK]: { browser: "chrome", name: "chrome-work" } });
    const names = new ProfileNames(file, { retryMs: 0 });
    chmodSync(file, 0o000);
    await expect(names.match(HOME, { browser: "chrome" })).rejects.toThrow();
    chmodSync(file, 0o600);
    await names.match(HOME, { browser: "chrome" });
    expect(JSON.parse(readFileSync(file, "utf8"))[WORK].name).toBe("chrome-work");
  });

  it("starts empty when the file does not exist", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "apart-names-"));
    const file = path.join(dir, "profiles.json");
    const names = new ProfileNames(file, { retryMs: 0 });
    expect((await names.match(WORK, { browser: "chrome" })).name).toBe("chrome");
    expect(JSON.parse(readFileSync(file, "utf8"))[WORK].name).toBe("chrome");
  });

  it("reloads entries when the file was edited outside", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "apart-names-"));
    const file = path.join(dir, "profiles.json");
    const names = new ProfileNames(file, { retryMs: 0 });
    expect((await names.match(WORK, { browser: "chrome" })).name).toBe("chrome");
    stored(file, { [HOME]: { browser: "chrome", name: "chrome" } });
    const future = new Date(Date.now() + 5000);
    utimesSync(file, future, future);
    expect((await names.match(WORK, { browser: "chrome" })).name).toBe("chrome-2");
  });
});
