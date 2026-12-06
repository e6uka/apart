import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ExtensionBridge } from "../src/daemon/bridge";
import { ExtensionNotConnectedError } from "../src/daemon/bridge";
import { runScript } from "../src/daemon/runner";

const offlineBridge = {
  connected: false,
  request: async () => { throw new ExtensionNotConnectedError(); },
  listTabs: async () => { throw new ExtensionNotConnectedError(); },
  onTab: () => () => undefined,
} as unknown as ExtensionBridge;

async function run(code: string, timeoutMs = 5000, signal?: AbortSignal) {
  const out: string[] = [];
  const runDir = mkdtempSync(path.join(os.tmpdir(), "apart-run-"));
  const result = await runScript({ code, runDir, timeoutMs, bridge: offlineBridge, signal, emit: (text) => out.push(text) });
  return { ...result, out, runDir };
}

describe("runScript", () => {
  it("captures console output and reports success", async () => {
    const result = await run('console.log("hello", 42, { a: 1 }); console.log("pwd is " + pwd);');
    expect(result.ok).toBe(true);
    expect(result.out[0]).toBe("hello 42 { a: 1 }");
    expect(result.out[1]).toBe(`pwd is ${result.runDir}`);
  });

  it("confines fs and path to the run directory", async () => {
    const result = await run(`
      await fs.writeFile("note.txt", "hi");
      console.log(await fs.readFile("note.txt", "utf8"));
      console.log(path.resolve("x.png"));
      try { await fs.readFile("/etc/hosts", "utf8"); } catch (e) { console.log("blocked: " + e.message); }
    `);
    expect(result.ok).toBe(true);
    expect(result.out).toEqual(["hi", path.join(result.runDir, "x.png"), "blocked: Path escapes the run directory: /etc/hosts"]);
  });

  it("reports thrown errors on one line", async () => {
    const result = await run('console.log("before"); throw new Error("boom\\nsecond line");');
    expect(result.ok).toBe(false);
    expect(result.out).toEqual(["before"]);
    expect(result.error).toBe("Error: boom | second line");
  });

  it("reports syntax errors", async () => {
    const result = await run("const = 1;");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/SyntaxError/);
  });

  it("ends silently on a top-level return", async () => {
    const result = await run('console.log("a"); return; console.log("b");');
    expect(result.ok).toBe(true);
    expect(result.out).toEqual(["a"]);
  });

  it("enforces the time limit", async () => {
    const result = await run("await sleep(5000); console.log('late');", 300);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/time limit/);
    expect(result.out).toEqual([]);
  });

  it("explains a missing extension when a tab is opened", async () => {
    const result = await run('await openTab("https://example.com");');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/No browser is connected/);
  });

  it("prints errors from async timer callbacks", async () => {
    const result = await run('setTimeout(async () => { throw new Error("late"); }, 0); await sleep(50);');
    expect(result.ok).toBe(true);
    expect(result.out).toEqual(["Error: late"]);
  });

  it("stops a script stuck in a synchronous loop", async () => {
    const result = await run("while (true) {}", 300);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/);
  });

  it("stops a run when the command that started it goes away", async () => {
    const gone = new AbortController();
    setTimeout(() => gone.abort(), 100);
    const result = await run("await sleep(5000);", 5000, gone.signal);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/went away/);
    expect(result.elapsedMs).toBeLessThan(2000);
  });

  it("does not expose node globals", async () => {
    const result = await run("console.log(typeof process, typeof require, typeof globalThis.module);");
    expect(result.out).toEqual(["undefined undefined undefined"]);
  });

  it("refuses to point page at something that is not an open tab of the script", async () => {
    const result = await run('page = {}; console.log("not reached");');
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/page must be an open tab/);
    expect(result.out).toEqual([]);
  });

  it("lets page be cleared", async () => {
    const result = await run("page = null; console.log(page);");
    expect(result.ok).toBe(true);
    expect(result.out).toEqual(["null"]);
  });

  it("stops listening to the abort signal once the run is over", async () => {
    const controller = new AbortController();
    const added: string[] = [];
    const removed: string[] = [];
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, listener: never, options?: never) => { added.push(type); add(type, listener, options); }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, listener: never, options?: never) => { removed.push(type); remove(type, listener, options); }) as typeof signal.removeEventListener;
    const result = await run("console.log(1);", 5000, signal);
    expect(result.ok).toBe(true);
    expect(added).toEqual(["abort"]);
    expect(removed).toEqual(["abort"]);
  });
});
