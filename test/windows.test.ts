import { describe, expect, it } from "vitest";
import { isInside } from "../src/daemon/confined-fs";
import { windowsCandidates } from "../src/daemon/headless";
import { windowsInstallPaths } from "../src/shared/browsers";
import { livePipe, newPipeName, parsePipeRecord, unixSocketPath } from "../src/shared/paths";

const env = { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)\\", LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local" };

describe("daemon pipe on Windows", () => {
  it("names pipes with 128 random bits", () => {
    const first = newPipeName();
    expect(first).toMatch(/^\\\\\.\\pipe\\apart-[0-9a-f]{32}$/);
    expect(newPipeName()).not.toBe(first);
  });

  it("accepts only well-formed records", () => {
    const pipe = newPipeName("a".repeat(32));
    expect(parsePipeRecord(JSON.stringify({ pipe, pid: 42 }))).toEqual({ pipe, pid: 42 });
    expect(parsePipeRecord(JSON.stringify({ pipe: "\\\\.\\pipe\\other", pid: 42 }))).toBeNull();
    expect(parsePipeRecord(JSON.stringify({ pipe, pid: 0 }))).toBeNull();
    expect(parsePipeRecord(JSON.stringify({ pipe, pid: "42" }))).toBeNull();
    expect(parsePipeRecord("not json")).toBeNull();
    expect(parsePipeRecord("")).toBeNull();
  });

  it("ignores a record left by a daemon that is no longer running", () => {
    const pipe = newPipeName("b".repeat(32));
    const text = JSON.stringify({ pipe, pid: 42 });
    expect(livePipe(text, () => true)).toBe(pipe);
    expect(livePipe(text, () => false)).toBeNull();
  });

  it("keeps unix socket paths short enough to bind", () => {
    expect(unixSocketPath("/Users/ada/.apart", 501)).toBe("/Users/ada/.apart/daemon.sock");
    const long = unixSocketPath(`/Users/ada/${"x".repeat(120)}`, 501);
    expect(long).toMatch(/^\/tmp\/apart-501\/[0-9a-f]{16}\.sock$/);
  });
});

describe("finding browsers on Windows", () => {
  it("looks in Program Files and the user's local app data", () => {
    expect(windowsInstallPaths(env, ["Google", "Chrome", "Application", "chrome.exe"])).toEqual([
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Users\\ada\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe",
    ]);
    expect(windowsInstallPaths({}, ["chrome.exe"])).toEqual([]);
  });

  it("prefers Chrome for headless runs and falls back to Edge", () => {
    const candidates = windowsCandidates(env);
    expect(candidates[0]).toBe("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    expect(candidates.at(-1)).toBe("C:\\Users\\ada\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe");
  });
});

describe("run directory checks on Windows", () => {
  it("ignores case and needs a separator after the root", () => {
    expect(isInside("C:\\Users\\Ada\\run", "c:\\users\\ada\\RUN\\shot.png", "\\", true)).toBe(true);
    expect(isInside("C:\\Users\\Ada\\run", "C:\\Users\\Ada\\run", "\\", true)).toBe(true);
    expect(isInside("C:\\Users\\Ada\\run", "C:\\Users\\Ada\\run-other\\x", "\\", true)).toBe(false);
    expect(isInside("C:\\Users\\Ada\\run", "C:\\Users\\Ada\\x", "\\", true)).toBe(false);
    expect(isInside("/runs/a", "/runs/A/x", "/", false)).toBe(false);
  });
});
