import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { BrowserBackend, TabEvent } from "../src/daemon/backend";
import { Page } from "../src/daemon/page";

function fakeBackend() {
  const sent: string[] = [];
  const replay: TabEvent[] = [];
  let listener: (event: TabEvent) => void = () => undefined;
  const backend: BrowserBackend = {
    connected: true,
    headless: true,
    async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      if (method === "debugger.send") {
        const command = String(params.method);
        if (/^(Network|Runtime|Log)\.(enable|disable)$/.test(command)) sent.push(`${command}${params.sessionId ? `@${String(params.sessionId)}` : ""}`);
        if (command === "Runtime.enable") for (const event of replay) listener(event);
        if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main", url: "about:blank" } } } as T;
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
  return { backend, sent, replay, fire: (event: TabEvent) => listener(event) };
}

async function attach() {
  const fake = fakeBackend();
  const page = await Page.attach(fake.backend, 1, "owned", mkdtempSync(path.join(os.tmpdir(), "apart-domains-")), "about:blank", undefined, undefined, undefined, false);
  return { ...fake, page };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("console and network domains", () => {
  it("stays quiet until a script listens", async () => {
    const { page, sent } = await attach();
    page.on("dialog", () => undefined);
    await page.setOffline(true);
    await page.setOffline(false);
    await flush();
    expect(sent).toEqual(["Network.enable", "Network.disable"]);
  });

  it("turns console capture off with the last listener and keeps network on", async () => {
    const { page, sent } = await attach();
    const onConsole = () => undefined;
    const onError = () => undefined;
    page.on("console", onConsole).on("pageerror", onError).on("response", () => undefined);
    await flush();
    expect(sent.sort()).toEqual(["Log.enable", "Network.enable", "Runtime.enable"]);
    sent.length = 0;
    page.off("console", onConsole);
    await flush();
    expect(sent).toEqual([]);
    page.off("pageerror", onError);
    await page.setOffline(true);
    await page.setOffline(false);
    await flush();
    expect(sent.sort()).toEqual(["Log.disable", "Network.enable", "Runtime.disable"]);
  });

  it("reads console history without leaving the Runtime domain on", async () => {
    const { page, sent } = await attach();
    expect(await page.consoleMessages()).toEqual([]);
    await flush();
    expect(sent.sort()).toEqual(["Log.disable", "Log.enable", "Runtime.disable", "Runtime.enable"]);
  });

  it("enables watched domains on frames and workers that attach later", async () => {
    const { page, sent, fire } = await attach();
    page.on("console", () => undefined).on("request", () => undefined);
    await flush();
    sent.length = 0;
    fire({ method: "Target.attachedToTarget", params: { sessionId: "w1", targetInfo: { type: "worker", targetId: "w1" } } });
    await flush();
    expect(sent.sort()).toEqual(["Log.enable@w1", "Network.enable@w1", "Runtime.enable@w1"]);
  });

  it("ignores console output from apart's own isolated world", async () => {
    const { page, fire } = await attach();
    const texts: string[] = [];
    page.on("console", (message) => texts.push(message.text()));
    await flush();
    const now = Date.now() + 1000;
    fire({ method: "Runtime.executionContextCreated", params: { context: { id: 7, name: "__apart" } } });
    fire({ method: "Runtime.consoleAPICalled", params: { type: "log", executionContextId: 7, timestamp: now, args: [{ type: "string", value: "internal" }] } });
    fire({ method: "Runtime.consoleAPICalled", params: { type: "log", executionContextId: 1, timestamp: now, args: [{ type: "string", value: "page" }] } });
    await flush();
    expect(texts).toEqual(["page"]);
  });

  it("gives wire headers to the hop that has them when an internal redirect has none", async () => {
    const { page, fire } = await attach();
    const responses: { url(): string; allHeaders(): Promise<Record<string, string>> }[] = [];
    page.on("response", (response) => responses.push(response));
    await flush();
    const request = (url: string) => ({ url, method: "GET", headers: { Accept: "*/*" } });
    fire({ method: "Network.requestWillBeSent", params: { requestId: "r1", request: request("http://site.test/"), type: "Document" } });
    fire({ method: "Network.requestWillBeSent", params: { requestId: "r1", request: request("https://site.test/"), type: "Document", redirectHasExtraInfo: false, redirectResponse: { url: "http://site.test/", status: 307, headers: { Location: "https://site.test/" } } } });
    fire({ method: "Network.responseReceivedExtraInfo", params: { requestId: "r1", statusCode: 200, headers: { "set-cookie": "sid=1" } } });
    fire({ method: "Network.responseReceived", params: { requestId: "r1", hasExtraInfo: true, response: { url: "https://site.test/", status: 200, headers: { "Content-Type": "text/html" } } } });
    expect(responses.map((response) => response.url())).toEqual(["http://site.test/", "https://site.test/"]);
    expect((await responses[1].allHeaders())["set-cookie"]).toBe("sid=1");
    expect((await responses[0].allHeaders())["set-cookie"]).toBeUndefined();
  });

  it("skips preflights and data URLs, and ignores network events nobody is watching", async () => {
    const { page, fire } = await attach();
    await page.setOffline(true);
    fire({ method: "Network.requestWillBeSent", params: { requestId: "early", request: { url: "https://site.test/early", method: "GET", headers: {} }, type: "Fetch" } });
    await page.setOffline(false);
    const urls: string[] = [];
    page.on("request", (request) => urls.push(request.url())).on("requestfinished", (request) => urls.push(`done ${request.url()}`));
    await flush();
    fire({ method: "Network.loadingFinished", params: { requestId: "early", timestamp: 1 } });
    fire({ method: "Network.requestWillBeSent", params: { requestId: "p1", request: { url: "https://api.test/x", method: "OPTIONS", headers: {} }, type: "Preflight" } });
    fire({ method: "Network.requestWillBeSent", params: { requestId: "d1", request: { url: "data:text/plain,hi", method: "GET", headers: {} }, type: "Other" } });
    fire({ method: "Network.requestWillBeSent", params: { requestId: "r1", request: { url: "https://api.test/x", method: "POST", headers: {} }, type: "Fetch" } });
    fire({ method: "Network.loadingFinished", params: { requestId: "r1", timestamp: 2 } });
    expect(urls).toEqual(["https://api.test/x", "done https://api.test/x"]);
  });

  it("fails requests and closes sockets of a frame that goes away", async () => {
    const { page, fire } = await attach();
    const failed: string[] = [];
    const closed: string[] = [];
    page.on("requestfailed", (request) => failed.push(`${request.url()} ${request.failure()?.errorText}`));
    page.on("websocket", (socket) => socket.on("close", () => closed.push(socket.url())));
    await flush();
    fire({ method: "Target.attachedToTarget", params: { sessionId: "f1", targetInfo: { type: "iframe", targetId: "f1" } } });
    fire({ method: "Network.requestWillBeSent", sessionId: "f1", params: { requestId: "r1", request: { url: "https://frame.test/slow", method: "GET", headers: {} }, type: "Fetch" } });
    fire({ method: "Network.webSocketCreated", sessionId: "f1", params: { requestId: "w1", url: "wss://frame.test/live" } });
    fire({ method: "Target.detachedFromTarget", params: { sessionId: "f1" } });
    await flush();
    expect(failed).toEqual(["https://frame.test/slow net::ERR_ABORTED"]);
    expect(closed).toEqual(["wss://frame.test/live"]);
  });

  it("starts the console history over when the page navigates", async () => {
    const { page, fire } = await attach();
    page.on("console", () => undefined);
    await flush();
    fire({ method: "Runtime.consoleAPICalled", params: { type: "log", executionContextId: 1, timestamp: Date.now() + 1000, args: [{ type: "string", value: "old page" }] } });
    expect((await page.consoleMessages()).map((message) => message.text())).toEqual(["old page"]);
    fire({ method: "Page.frameNavigated", params: { frame: { id: "main", url: "https://site.test/next" } } });
    expect(await page.consoleMessages()).toEqual([]);
  });

  it("matches wire headers to hops by path and status when they arrive out of order", async () => {
    const { page, fire } = await attach();
    const requests: { url(): string; allHeaders(): Promise<Record<string, string>> }[] = [];
    const responses: { status(): number; allHeaders(): Promise<Record<string, string>> }[] = [];
    page.on("request", (request) => requests.push(request)).on("response", (response) => responses.push(response));
    await flush();
    fire({ method: "Network.requestWillBeSent", params: { requestId: "r1", request: { url: "https://site.test/old?a=1", method: "GET", headers: {} }, type: "Document" } });
    fire({ method: "Network.requestWillBeSentExtraInfo", params: { requestId: "r1", headers: { ":path": "/new", cookie: "hop=2" } } });
    fire({ method: "Network.requestWillBeSentExtraInfo", params: { requestId: "r1", headers: { ":path": "/old?a=1", cookie: "hop=1" } } });
    fire({ method: "Network.responseReceivedExtraInfo", params: { requestId: "r1", statusCode: 200, headers: { "set-cookie": "final" } } });
    fire({ method: "Network.responseReceivedExtraInfo", params: { requestId: "r1", statusCode: 302, headers: { "set-cookie": "redirect" } } });
    fire({ method: "Network.requestWillBeSent", params: { requestId: "r1", request: { url: "https://site.test/new", method: "GET", headers: {} }, type: "Document", redirectHasExtraInfo: true, redirectResponse: { url: "https://site.test/old?a=1", status: 302, headers: {} } } });
    fire({ method: "Network.responseReceived", params: { requestId: "r1", hasExtraInfo: true, response: { url: "https://site.test/new", status: 200, headers: {} } } });
    expect((await requests[0].allHeaders()).cookie).toBe("hop=1");
    expect((await requests[1].allHeaders()).cookie).toBe("hop=2");
    expect(responses.map((response) => response.status())).toEqual([302, 200]);
    expect((await responses[0].allHeaders())["set-cookie"]).toBe("redirect");
    expect((await responses[1].allHeaders())["set-cookie"]).toBe("final");
  });

  it("keeps identical console messages logged in the same millisecond, without doubling them on replay", async () => {
    const { page, replay, fire } = await attach();
    const at = Date.now() - 1000;
    const same = { method: "Runtime.consoleAPICalled", params: { type: "log", executionContextId: 1, timestamp: at, args: [{ type: "string", value: "tick" }] } };
    replay.push(same, same);
    expect((await page.consoleMessages()).map((message) => message.text())).toEqual(["tick", "tick"]);
    expect((await page.consoleMessages()).map((message) => message.text())).toEqual(["tick", "tick"]);
    const live: string[] = [];
    page.on("console", (message) => live.push(message.text()));
    await flush();
    const now = Date.now() + 1000;
    fire({ method: "Runtime.consoleAPICalled", params: { type: "log", executionContextId: 1, timestamp: now, args: [{ type: "string", value: "live" }] } });
    fire({ method: "Runtime.consoleAPICalled", params: { type: "log", executionContextId: 1, timestamp: now, args: [{ type: "string", value: "live" }] } });
    expect(live).toEqual(["live", "live"]);
    expect((await page.consoleMessages()).length).toBe(4);
  });
});
