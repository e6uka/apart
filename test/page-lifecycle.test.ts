import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserBackend, TabEvent } from "../src/daemon/backend";
import { RunControl } from "../src/daemon/control";
import { Page } from "../src/daemon/page";

const BLOCKED = "Cannot access a chrome-extension:// URL of different extension";

function fakeBackend(options: { headless?: boolean } = {}) {
  const requests: string[] = [];
  const failing = new Set<string>();
  const refusals: string[] = [];
  let navigate: () => Record<string, unknown> = () => ({ loaderId: "L1" });
  let listener: (event: TabEvent) => void = () => undefined;
  const backend: BrowserBackend = {
    connected: true,
    headless: options.headless ?? true,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      requests.push(method === "debugger.send" ? String(params.method) : method);
      if (method === "debugger.attach" || method === "debugger.send") {
        const refusal = refusals.shift();
        if (refusal) throw new Error(refusal);
      }
      if (method === "debugger.send") {
        const command = String(params.method);
        const type = String((params.params as Record<string, unknown> | undefined)?.type);
        if (failing.has(`${command}:${type}`)) throw new Error("send failed");
        if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url: "about:blank" } } } as T;
        if (command === "Runtime.evaluate") return { result: { value: "complete" } } as T;
        if (command === "Page.navigate") return navigate() as T;
        return {} as T;
      }
      if (method === "downloads.enable") return { mode: "direct", downloadPath: os.tmpdir() } as T;
      return true as T;
    },
    listTabs: async () => [],
    onTab(_tabId, next) {
      listener = next;
      return () => undefined;
    },
  };
  return { backend, requests, failing, refusals, onNavigate: (fn: () => Record<string, unknown>) => (navigate = fn), fire: (event: TabEvent) => listener(event) };
}

async function attach(ownership: "owned" | "borrowed" = "owned", options: { headless?: boolean } = {}) {
  const fake = fakeBackend(options);
  const control = new RunControl();
  const page = await Page.attach(fake.backend, 1, ownership, mkdtempSync(path.join(os.tmpdir(), "apart-life-")), "about:blank", undefined, undefined, control, false);
  return { ...fake, page, control };
}

describe("page lifecycle", () => {
  it("releases a pause it holds when closed", async () => {
    const { page, control } = await attach("borrowed");
    control.pause(page);
    await page.close();
    expect(control.paused).toBe(false);
  });

  it("releases a pause it holds when the tab detaches and does not tell the browser afterwards", async () => {
    const { page, control, fire, requests } = await attach();
    control.pause(page);
    fire({ method: "__detached", params: { reason: "target_closed" } });
    expect(control.paused).toBe(false);
    await page.leaveOpen();
    expect(requests).not.toContain("tabs.release");
  });

  it("rejects event, URL and download waiters when the tab goes away", async () => {
    const { page, fire } = await attach();
    const event = page.waitForEvent("dialog", { timeout: 60000 });
    const url = page.waitForURL("https://never.example/", { timeout: 60000 });
    const download = page.waitForDownload({ timeout: 60000 });
    fire({ method: "__detached", params: {} });
    await expect(event).rejects.toThrow(/closed/);
    await expect(url).rejects.toThrow(/closed/);
    await expect(download).rejects.toThrow(/closed/);
    await expect(page.waitForEvent("dialog")).rejects.toThrow(/closed/);
  });

  it("does not keep a mouse button held when the press fails", async () => {
    const { page, failing } = await attach();
    failing.add("Input.dispatchMouseEvent:mousePressed");
    await expect(page.mouseClick(1, 1)).rejects.toThrow("send failed");
    expect((page as unknown as { heldInputs: Set<string> }).heldInputs.size).toBe(0);
  });

  it("settles a hash navigation on the same-document event even if it arrives first", async () => {
    const { page, fire, onNavigate } = await attach();
    onNavigate(() => {
      fire({ method: "Page.navigatedWithinDocument", params: { url: "about:blank#x" } });
      return {};
    });
    expect(await page.goto("about:blank#x")).toBeNull();
  });

  it("does not settle a document navigation on a same-document event", async () => {
    const { page, fire } = await attach();
    let settled = false;
    const nav = page.goto("https://example.test/", { waitUntil: "load" }).then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    fire({ method: "Page.navigatedWithinDocument", params: { url: "https://example.test/#a" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    fire({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://example.test/", loaderId: "L1" } } });
    fire({ method: "Page.loadEventFired", params: {} });
    await nav;
    expect(settled).toBe(true);
  });

  it("rejects a pending navigation when the tab closes", async () => {
    const { page, fire } = await attach();
    const nav = page.goto("https://example.test/");
    nav.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    fire({ method: "__detached", params: {} });
    await expect(nav).rejects.toThrow(/closed/);
  });
});

describe("page recovery when Chrome drops the debugger", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reattaches, sets the session up again and finishes the load it was waiting for", async () => {
    const { page, fire, requests } = await attach("owned", { headless: false });
    const nav = page.goto("https://example.test/");
    await new Promise((resolve) => setTimeout(resolve, 20));
    fire({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://example.test/", loaderId: "L1" } } });
    requests.length = 0;
    fire({ method: "__detached", params: { reason: "target_closed" } });
    await nav;
    expect(requests).toContain("debugger.attach");
    expect(requests).toContain("Page.enable");
    expect(requests).toContain("Target.setAutoAttach");
    expect(page.isClosed()).toBe(false);
  });

  it("puts init scripts and the viewport back after reattaching", async () => {
    const { page, fire, requests } = await attach("owned", { headless: false });
    await page.addInitScript("window.x = 1");
    await page.setViewportSize({ width: 400, height: 300 });
    requests.length = 0;
    fire({ method: "__detached", params: { reason: "target_closed" } });
    await page.evaluate("1");
    expect(requests).toContain("Page.addScriptToEvaluateOnNewDocument");
    expect(requests).toContain("Emulation.setDeviceMetricsOverride");
  });

  it("waits for another extension's frame to close, then sends the command again", async () => {
    const { page, refusals, requests } = await attach("owned", { headless: false });
    refusals.push(BLOCKED, BLOCKED);
    requests.length = 0;
    await page.mouseMove(1, 1);
    expect(requests.filter((method) => method === "Input.dispatchMouseEvent").length).toBe(2);
    expect(page.isClosed()).toBe(false);
  });

  it("keeps one time limit while a command recovers and is refused again", async () => {
    vi.useFakeTimers();
    const { page, backend } = await attach("owned", { headless: false });
    const request = backend.request.bind(backend);
    let probes = 0;
    backend.request = (async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "debugger.send" && params.method === "Input.dispatchMouseEvent") throw new Error(BLOCKED);
      if (method === "debugger.send" && params.method === "Runtime.evaluate" && ++probes % 3 !== 0) throw new Error(BLOCKED);
      return request(method as never, params);
    }) as typeof backend.request;
    const moving = page.mouseMove(1, 1).then(() => "done", (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(20000);
    expect(await Promise.race([moving, Promise.resolve("still waiting")])).toMatch(/another extension has its own frame in this page/);
  });

  it("ends as closed when the tab is gone", async () => {
    const { page, fire, refusals } = await attach("owned", { headless: false });
    const waiting = page.waitForEvent("dialog", { timeout: 60000 });
    refusals.push("No tab with given id 1.");
    fire({ method: "__detached", params: { reason: "target_closed" } });
    await expect(waiting).rejects.toThrow(/Tab 1 closed/);
  });

  it("names another extension's frame when it stays in the way", async () => {
    vi.useFakeTimers();
    const { page, fire, refusals } = await attach("owned", { headless: false });
    const waiting = page.waitForEvent("dialog", { timeout: 60000 });
    refusals.push(...Array(100).fill(BLOCKED));
    fire({ method: "__detached", params: { reason: "target_closed" } });
    await vi.advanceTimersByTimeAsync(20000);
    await expect(waiting).rejects.toThrow(/another extension has its own frame in this page/);
    await expect(page.evaluate("1")).rejects.toThrow(/another extension has its own frame in this page/);
  });

  it("closes a tab it opened once another extension's frame has blocked it", async () => {
    vi.useFakeTimers();
    const { page, fire, refusals, requests } = await attach("owned", { headless: false });
    refusals.push(...Array(100).fill(BLOCKED));
    fire({ method: "__detached", params: { reason: "target_closed" } });
    await vi.advanceTimersByTimeAsync(20000);
    refusals.length = 0;
    await page.close();
    await page.close();
    expect(requests.filter((method) => method === "tabs.close").length).toBe(1);
  });

  it("releases a blocked tab the run was asked to leave open", async () => {
    vi.useFakeTimers();
    const { page, fire, refusals, requests } = await attach("owned", { headless: false });
    refusals.push(...Array(100).fill(BLOCKED));
    fire({ method: "__detached", params: { reason: "target_closed" } });
    await vi.advanceTimersByTimeAsync(20000);
    refusals.length = 0;
    await page.leaveOpen("agent");
    expect(requests).toContain("tabs.release");
  });

  it("detaches from a blocked tab it borrowed without closing it", async () => {
    vi.useFakeTimers();
    const { page, fire, refusals, requests } = await attach("borrowed", { headless: false });
    refusals.push(...Array(100).fill(BLOCKED));
    fire({ method: "__detached", params: { reason: "target_closed" } });
    await vi.advanceTimersByTimeAsync(20000);
    refusals.length = 0;
    await page.close();
    expect(requests).toContain("debugger.detach");
    expect(requests).not.toContain("tabs.close");
  });

  it("gives up at once when the user cancels the debugger", async () => {
    const { page, fire, requests } = await attach("owned", { headless: false });
    requests.length = 0;
    fire({ method: "__detached", params: { reason: "canceled_by_user" } });
    expect(page.isClosed()).toBe(true);
    expect(requests).not.toContain("debugger.attach");
  });

  it("does not try to reattach a headless tab", async () => {
    const { page, fire, requests } = await attach("owned", { headless: true });
    requests.length = 0;
    fire({ method: "__detached", params: { reason: "target_closed" } });
    expect(page.isClosed()).toBe(true);
    expect(requests).not.toContain("debugger.attach");
  });
});
