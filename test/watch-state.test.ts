import { describe, expect, it, vi } from "vitest";
import { Watcher, type Request, type Response, type WebSocket } from "../src/daemon/watch";

function setup(fail: (method: string, sessionId: string | undefined) => boolean = () => false) {
  const calls: { method: string; sessionId: string | undefined }[] = [];
  const events: { event: string; value: any }[] = [];
  const gates: (() => void)[] = [];
  let hold = false;
  const send = vi.fn(async (method: string, _params?: unknown, sessionId?: string) => {
    calls.push({ method, sessionId });
    if (hold) await new Promise<void>((resolve) => gates.push(resolve));
    if (fail(method, sessionId)) throw new Error(`${method} failed`);
    return {} as any;
  });
  const watcher = new Watcher(send as any, (event, value) => events.push({ event, value }), () => undefined);
  return { watcher, calls, events, hold: (on: boolean) => { hold = on; }, release: () => gates.splice(0).forEach((open) => open()) };
}

function requestEvent(requestId: string, extra: Record<string, unknown> = {}) {
  return { requestId, loaderId: "l", type: "Fetch", timestamp: 1, wallTime: 1, request: { url: "http://x/a", method: "GET", headers: {} }, ...extra };
}

function respond(watcher: Watcher, requestId: string, status = 200, extra: Record<string, unknown> = {}) {
  watcher.handle("Network.responseReceived", { requestId, response: { url: "http://x/a", status, headers: {} }, ...extra }, undefined);
}

describe("Watcher network state", () => {
  it("lets a second caller wait for the enable already in flight", async () => {
    const { watcher, calls, hold, release } = setup();
    hold(true);
    const first = watcher.startNetwork([undefined]);
    const second = watcher.startNetwork([undefined]);
    expect(watcher.networkOn).toBe(true);
    let secondDone = false;
    void second.then(() => { secondDone = true; });
    await Promise.resolve();
    expect(secondDone).toBe(false);
    release();
    await Promise.all([first, second]);
    expect(calls.filter((call) => call.method === "Network.enable")).toHaveLength(1);
  });

  it("turns Network off again on child sessions when the main session fails", async () => {
    const { watcher, calls } = setup((method, sessionId) => method === "Network.enable" && sessionId === undefined);
    await expect(watcher.startNetwork([undefined, "child"])).rejects.toThrow("Network.enable failed");
    expect(watcher.networkOn).toBe(false);
    expect(calls).toContainEqual({ method: "Network.disable", sessionId: "child" });
  });

  it("keeps going when only a child session fails", async () => {
    const { watcher } = setup((method, sessionId) => method === "Network.enable" && sessionId === "child");
    await watcher.startNetwork([undefined, "child"]);
    expect(watcher.networkOn).toBe(true);
  });
});

describe("Watcher console state", () => {
  it("ignores console events once console watching is off", async () => {
    const { watcher, events } = setup();
    await watcher.setConsole(true, [undefined]);
    const entry = { entry: { level: "info", text: "hi", source: "other", timestamp: Date.now() + 1000 } };
    expect(watcher.handle("Log.entryAdded", entry, undefined)).toBe(true);
    await watcher.setConsole(false, [undefined]);
    expect(watcher.handle("Log.entryAdded", { entry: { ...entry.entry, text: "late", timestamp: Date.now() + 2000 } }, undefined)).toBe(false);
    expect(events.map((item) => item.value.text())).toEqual(["hi"]);
    expect(watcher.consoleMessages()).toHaveLength(1);
  });

  it("lets a second setConsole wait for the first", async () => {
    const { watcher, calls, hold, release } = setup();
    hold(true);
    const first = watcher.setConsole(true, [undefined]);
    const second = watcher.setConsole(true, [undefined]);
    release();
    await Promise.all([first, second]);
    expect(calls.filter((call) => call.method === "Runtime.enable")).toHaveLength(1);
  });
});

describe("Request lifecycle", () => {
  it("ignores a second response and still settles the first", async () => {
    const { watcher, events } = setup();
    await watcher.startNetwork([undefined]);
    watcher.handle("Network.requestWillBeSent", requestEvent("1"), undefined);
    respond(watcher, "1", 200);
    respond(watcher, "1", 500);
    const responses = events.filter((item) => item.event === "response").map((item) => item.value as Response);
    expect(responses).toHaveLength(1);
    watcher.handle("Network.loadingFinished", { requestId: "1", timestamp: 2 }, undefined);
    expect(await responses[0].finished()).toBeNull();
    expect(responses[0].status()).toBe(200);
  });

  it("does not emit finished twice or failed after finished", async () => {
    const { watcher, events } = setup();
    await watcher.startNetwork([undefined]);
    watcher.handle("Network.requestWillBeSent", requestEvent("1"), undefined);
    watcher.handle("Network.loadingFinished", { requestId: "1", timestamp: 2 }, undefined);
    watcher.handle("Network.loadingFinished", { requestId: "1", timestamp: 3 }, undefined);
    watcher.handle("Network.loadingFailed", { requestId: "1", errorText: "x" }, undefined);
    expect(events.filter((item) => item.event === "requestfinished")).toHaveLength(1);
    expect(events.filter((item) => item.event === "requestfailed")).toHaveLength(0);
  });

  it("stops waiting for extra headers once the request finished", async () => {
    const { watcher, events } = setup();
    await watcher.startNetwork([undefined]);
    watcher.handle("Network.requestWillBeSent", requestEvent("1"), undefined);
    respond(watcher, "1", 200, { hasExtraInfo: true });
    const request = events.find((item) => item.event === "request")!.value as Request;
    const started = Date.now();
    const headers = request.allHeaders();
    watcher.handle("Network.loadingFinished", { requestId: "1", timestamp: 2 }, undefined);
    await headers;
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("drops extra info that belongs to a skipped request", async () => {
    const { watcher, events } = setup();
    await watcher.startNetwork([undefined]);
    watcher.handle("Network.requestWillBeSent", requestEvent("p", { type: "Preflight" }), undefined);
    watcher.handle("Network.requestWillBeSentExtraInfo", { requestId: "p", headers: { cookie: "stale" } }, undefined);
    watcher.handle("Network.requestWillBeSent", requestEvent("p"), undefined);
    const request = events.find((item) => item.event === "request")!.value as Request;
    expect(request._hasExtra()).toBe(false);
  });

  it("drops late extra info for a request that already finished", async () => {
    const { watcher, events } = setup();
    await watcher.startNetwork([undefined]);
    watcher.handle("Network.requestWillBeSent", requestEvent("1"), undefined);
    respond(watcher, "1", 200, { hasExtraInfo: true });
    watcher.handle("Network.loadingFinished", { requestId: "1", timestamp: 2 }, undefined);
    watcher.handle("Network.requestWillBeSentExtraInfo", { requestId: "1", headers: { a: "1" } }, undefined);
    watcher.handle("Network.requestWillBeSentExtraInfo", { requestId: "1", headers: { b: "2" } }, undefined);
    const request = events.find((item) => item.event === "request")!.value as Request;
    expect(await request.allHeaders()).toEqual({ a: "1" });
  });
});

describe("websocket bookkeeping", () => {
  it("closes the old socket when the same id is created again", async () => {
    const { watcher, events } = setup();
    await watcher.startNetwork([undefined]);
    watcher.handle("Network.webSocketCreated", { requestId: "w", url: "ws://one" }, undefined);
    watcher.handle("Network.webSocketCreated", { requestId: "w", url: "ws://two" }, undefined);
    const sockets = events.filter((item) => item.event === "websocket").map((item) => item.value as WebSocket);
    expect(sockets[0].isClosed()).toBe(true);
    expect(sockets[1].isClosed()).toBe(false);
  });

  it("closes the oldest socket when too many are open", async () => {
    const { watcher, events } = setup();
    await watcher.startNetwork([undefined]);
    for (let index = 0; index < 1001; index += 1) watcher.handle("Network.webSocketCreated", { requestId: `w${index}`, url: "ws://x" }, undefined);
    const sockets = events.filter((item) => item.event === "websocket").map((item) => item.value as WebSocket);
    expect(sockets[0].isClosed()).toBe(true);
    expect(sockets[1000].isClosed()).toBe(false);
  });
});
