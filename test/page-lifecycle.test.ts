import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BrowserBackend, TabEvent } from "../src/daemon/backend";
import { RunControl } from "../src/daemon/control";
import { Page } from "../src/daemon/page";

function fakeBackend() {
  const requests: string[] = [];
  const failing = new Set<string>();
  let navigate: () => Record<string, unknown> = () => ({ loaderId: "L1" });
  let listener: (event: TabEvent) => void = () => undefined;
  const backend: BrowserBackend = {
    connected: true,
    headless: true,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      requests.push(method === "debugger.send" ? String(params.method) : method);
      if (method === "debugger.send") {
        const command = String(params.method);
        const type = String((params.params as Record<string, unknown> | undefined)?.type);
        if (failing.has(`${command}:${type}`)) throw new Error("send failed");
        if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url: "about:blank" } } } as T;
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
  return { backend, requests, failing, onNavigate: (fn: () => Record<string, unknown>) => (navigate = fn), fire: (event: TabEvent) => listener(event) };
}

async function attach(ownership: "owned" | "borrowed" = "owned") {
  const fake = fakeBackend();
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
