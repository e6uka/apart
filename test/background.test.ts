import { beforeEach, describe, expect, it, vi } from "vitest";

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop(code = 1006, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

interface Harness {
  local: Record<string, any>;
  session: Record<string, any>;
  tabsRemoved: number[];
  attach: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
  sendCommand: ReturnType<typeof vi.fn>;
  onChanged: ((delta: any) => void)[];
  onMessage: ((message: any, sender: unknown, respond: (value: unknown) => void) => boolean | void)[];
  existing: Map<number, any>;
  downloadChanged: ((delta: any) => void)[];
  finished: Map<number, any>;
  updated: ((tabId: number, change: any) => void)[];
  debuggerEvent: ((source: any, method: string, params: any) => void)[];
}

function storageArea(data: Record<string, any>) {
  return {
    get: async (keys?: string | string[]) => {
      const list = typeof keys === "string" ? [keys] : keys ?? Object.keys(data);
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, structuredClone(data[key])]));
    },
    set: async (values: Record<string, any>) => {
      Object.assign(data, structuredClone(values));
    },
    remove: async (keys: string | string[]) => {
      for (const key of [keys].flat()) delete data[key];
    },
  };
}

const workerTimers = new Set<ReturnType<typeof setTimeout>>();
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  const timer = realSetTimeout(...args);
  workerTimers.add(timer);
  return timer;
}) as typeof setTimeout;

async function load(session: Record<string, any> = {}, stored: Record<string, any> = {}): Promise<Harness> {
  for (const timer of workerTimers) clearTimeout(timer);
  workerTimers.clear();
  vi.resetModules();
  FakeSocket.instances = [];
  const local: Record<string, any> = { ...stored };
  const harness: Harness = { local, session, tabsRemoved: [], attach: vi.fn(async () => undefined), detach: vi.fn(async () => undefined), sendCommand: vi.fn(async () => ({})), onChanged: [], onMessage: [], existing: new Map(), downloadChanged: [], finished: new Map(), updated: [], debuggerEvent: [] };
  for (const id of [5, 100]) harness.existing.set(id, { id, windowId: 1, url: "about:blank" });
  const noEvent = { addListener: () => undefined };
  (globalThis as any).WebSocket = FakeSocket;
  (globalThis as any).fetch = async () => ({});
  (globalThis as any).caches = { open: async () => ({ match: async () => ({}), put: async () => undefined }) };
  (globalThis as any).chrome = {
    storage: { local: { ...storageArea(local) }, session: storageArea(session), onChanged: { addListener: (fn: any) => harness.onChanged.push(fn) } },
    runtime: { id: "omkiljjaphabkenjdljjaopfdfadjgab", getManifest: () => ({ version: "0.0.0" }), onInstalled: noEvent, onStartup: noEvent, onMessage: { addListener: (fn: any) => harness.onMessage.push(fn) }, openOptionsPage: () => undefined },
    alarms: { get: async () => ({}), create: async () => undefined, onAlarm: noEvent },
    debugger: { attach: harness.attach, detach: harness.detach, sendCommand: harness.sendCommand, onEvent: { addListener: (fn: any) => harness.debuggerEvent.push(fn) }, onDetach: noEvent },
    downloads: { onChanged: { addListener: (fn: any) => harness.downloadChanged.push(fn) }, search: async ({ id }: { id: number }) => [harness.finished.get(id)] },
    action: { setBadgeText: async () => undefined },
    tabs: {
      onRemoved: noEvent,
      onUpdated: { addListener: (fn: any) => harness.updated.push(fn) },
      get: async (id: number) => harness.existing.get(id) ?? Promise.reject(new Error("no tab")),
      query: async () => [],
      update: async (id: number) => harness.existing.get(id) ?? { id, windowId: 1, url: "https://example.com/" },
      remove: async (id: number) => {
        harness.tabsRemoved.push(id);
      },
      create: async ({ url }: { url: string }) => ({ id: 100, windowId: 1, url }),
    },
    windows: { getLastFocused: async () => ({ id: 1 }), getAll: async () => [{ id: 1 }] },
  };
  await import("../src/extension/background");
  return harness;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function connected(harness: Harness): Promise<FakeSocket> {
  await settle();
  const ws = FakeSocket.instances.at(-1)!;
  ws.open();
  await settle();
  ws.receive({ type: "welcome", daemon: {}, browser: "chrome" });
  await settle();
  return ws;
}

async function call(ws: FakeSocket, id: number, method: string, params: unknown = {}): Promise<any> {
  ws.receive({ id, method, params });
  await settle();
  return ws.sent.find((message) => message.id === id);
}

describe("extension worker", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("reports connected only for the socket that got welcome", async () => {
    const harness = await load();
    await settle();
    const ws = FakeSocket.instances.at(-1)!;
    ws.open();
    await settle();
    ws.receive({ type: "welcome", daemon: {}, browser: "chrome" });
    ws.drop(1006);
    await settle();
    expect(harness.local.status.state).toBe("disconnected");
  });

  it("keeps a reused tab after the daemon disconnects and closes created tabs", async () => {
    const session = { tabRecords: [[7, { kind: "kept", debugger: "none", agent: "a" }]] };
    const harness = await load(session);
    harness.existing.set(7, { id: 7, windowId: 1, url: "https://example.com/", lastAccessed: 1 });
    const ws = await connected(harness);
    const reused = await call(ws, 1, "tabs.reuse", { url: "https://example.com/x", agent: "a" });
    expect(reused.ok).toBe(true);
    expect(reused.result.tabId).toBe(7);
    const created = await call(ws, 2, "tabs.create", { url: "about:blank" });
    expect(created.result.tabId).toBe(100);
    ws.drop(1006);
    await settle();
    expect(harness.tabsRemoved).toEqual([100]);
    const saved = new Map(harness.session.tabRecords as [number, any][]);
    expect(saved.get(7)).toMatchObject({ kind: "kept", agent: "a" });
    expect(saved.has(100)).toBe(false);
  });

  it("drops the kept entry when the tab is closed", async () => {
    const harness = await load({ tabRecords: [[7, { kind: "kept", debugger: "none", agent: "a" }]] });
    const ws = await connected(harness);
    await call(ws, 1, "tabs.close", { tabId: 7 });
    expect(new Map(harness.session.tabRecords).has(7)).toBe(false);
  });

  it("shares one attach between concurrent requests", async () => {
    const harness = await load();
    const ws = await connected(harness);
    await Promise.all([call(ws, 1, "debugger.attach", { tabId: 5 }), call(ws, 2, "debugger.attach", { tabId: 5 })]);
    expect(harness.attach).toHaveBeenCalledTimes(1);
    expect(ws.sent.filter((message) => message.ok === true).length).toBe(2);
  });

  it("counts the tab as attached when Chrome still holds this extension's own debugger on it", async () => {
    const harness = await load();
    harness.attach.mockRejectedValueOnce(new Error("Another debugger is already attached to the tab with id: 5."));
    const ws = await connected(harness);
    expect((await call(ws, 1, "debugger.attach", { tabId: 5 })).ok).toBe(true);
    expect((await call(ws, 2, "debugger.attach", { tabId: 5 })).ok).toBe(true);
    expect(harness.attach).toHaveBeenCalledTimes(1);
  });

  it("reports a debugger on the tab that is not this extension's", async () => {
    const harness = await load();
    harness.attach.mockRejectedValue(new Error("Another debugger is already attached to the tab with id: 5."));
    harness.sendCommand.mockRejectedValue(new Error("Debugger is not attached to the tab with id: 5."));
    const ws = await connected(harness);
    const reply = await call(ws, 1, "debugger.attach", { tabId: 5 });
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/Another debugger is already attached/);
  });

  it("detaches an attach that finishes after the connection closed", async () => {
    const harness = await load();
    let finish: () => void = () => undefined;
    harness.attach.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const ws = await connected(harness);
    ws.receive({ id: 1, method: "debugger.attach", params: { tabId: 5 } });
    await settle();
    ws.drop(1006);
    await settle();
    finish();
    await settle();
    expect(harness.detach).toHaveBeenCalledWith({ tabId: 5 });
    expect(new Map(harness.session.tabRecords ?? []).has(5)).toBe(false);
  });

  it("does not reconnect automatically after being replaced, even after a restart", async () => {
    const first = await load();
    const ws = await connected(first);
    ws.drop(1012, "replaced by newer connection");
    await settle();
    expect(first.session.replaced).toBe(true);
    const second = await load(first.session);
    await settle();
    expect(FakeSocket.instances.length).toBe(0);
    second.onMessage[0]({ type: "apart:connect" }, {}, () => undefined);
    await settle();
    expect(FakeSocket.instances.length).toBe(1);
  });

  it("settles each download expectation with its own download", async () => {
    const harness = await load();
    const ws = await connected(harness);
    await call(ws, 1, "debugger.attach", { tabId: 5 });
    const finish = async (id: number) => {
      harness.finished.set(id, { id, url: "https://x.test/f", state: "complete", filename: `/tmp/${id}`, mime: "text/plain", fileSize: 1 });
      harness.downloadChanged[0]({ id, state: { current: "complete" } });
      await settle();
    };
    ws.receive({ id: 2, method: "downloads.expect", params: { url: "https://x.test/f", timeoutMs: 60000 } });
    await settle();
    await finish(1);
    expect(ws.sent.find((message) => message.id === 2)?.result.path).toBe("/tmp/1");
    ws.receive({ id: 3, method: "downloads.expect", params: { url: "https://x.test/f", timeoutMs: 60000 } });
    await settle();
    expect(ws.sent.find((message) => message.id === 3)).toBeUndefined();
    await finish(2);
    expect(ws.sent.find((message) => message.id === 3)?.result.path).toBe("/tmp/2");
  });

  it("records a download that finishes while only a waiter is pending", async () => {
    const harness = await load();
    const ws = await connected(harness);
    ws.receive({ id: 1, method: "downloads.expect", params: { url: "https://x.test/f", timeoutMs: 60000 } });
    await settle();
    harness.finished.set(1, { id: 1, url: "https://x.test/f", state: "complete", filename: "/tmp/1", mime: "text/plain", fileSize: 1 });
    harness.downloadChanged[0]({ id: 1, state: { current: "complete" } });
    await vi.waitFor(() => expect(ws.sent.find((message) => message.id === 1)?.ok).toBe(true));
  });

  it("rejects pending download waiters when the connection drops", async () => {
    const harness = await load();
    const ws = await connected(harness);
    ws.receive({ id: 1, method: "downloads.expect", params: { url: "https://x.test/f", timeoutMs: 60000 } });
    await settle();
    ws.drop(1006);
    await settle();
    expect(harness.local.status.state).toBe("disconnected");
    expect(ws.sent.find((message) => message.id === 1)).toBeUndefined();
  });

  const attachedAt = async (url: string, session: Record<string, any> = {}, stored: Record<string, any> = {}) => {
    const harness = await load(session, stored);
    harness.existing.set(5, { id: 5, windowId: 1, url });
    const ws = await connected(harness);
    return { harness, ws, attached: await call(ws, 1, "debugger.attach", { tabId: 5 }) };
  };

  it("refuses to attach to a locked site and remembers what was asked for", async () => {
    const { harness, attached } = await attachedAt("https://gist.github.com/x");
    expect(attached.error).toMatch(/github\.com is locked in Chrome/);
    expect(harness.attach).not.toHaveBeenCalled();
    expect(harness.session.siteRequest.site).toBe("github.com");
  });

  it("refuses apart's own pages", async () => {
    const own = "chrome-extension://omkiljjaphabkenjdljjaopfdfadjgab/popup.html";
    const { ws, attached } = await attachedAt(own);
    expect(attached.error).toMatch(/apart's own pages/);
    for (const [method, params] of [["tabs.create", { url: own }], ["tabs.reuse", { url: own }], ["debugger.send", { tabId: 100, method: "Page.navigate", params: { url: own } }]] as const) {
      expect((await call(ws, Math.random(), method, params)).error).toMatch(/apart's own pages/);
    }
  });

  it("lets a locked site through while its grant lasts and lets go when it is withdrawn", async () => {
    const until = Date.now() + 60000;
    const { harness, ws, attached } = await attachedAt("https://github.com/x", { siteGrants: { "github.com": until } });
    expect(attached.ok).toBe(true);
    for (const listener of harness.onChanged) (listener as any)({ siteGrants: { newValue: {} } }, "session");
    await settle();
    expect(harness.detach).toHaveBeenCalledWith({ tabId: 5 });
    expect(ws.sent.find((message) => message.type === "detached")?.message).toMatch(/github\.com is locked/);
  });

  it("lets go when a grant runs out in the middle of a run", async () => {
    const { harness, attached } = await attachedAt("https://github.com/x", { siteGrants: { "github.com": Date.now() + 60000 } });
    expect(attached.ok).toBe(true);
    const siteGrants = { "github.com": Date.now() + 300 };
    harness.session.siteGrants = siteGrants;
    for (const listener of harness.onChanged) (listener as any)({ siteGrants: { newValue: siteGrants } }, "session");
    await vi.waitFor(() => expect(harness.detach).toHaveBeenCalledWith({ tabId: 5 }), { timeout: 2000 });
  });

  it("lets go of a tab that lands on a locked site, and holds back what it was doing there", async () => {
    const { harness, ws } = await attachedAt("https://example.com/");
    harness.sendCommand.mockImplementation(async () => {
      harness.existing.set(5, { id: 5, windowId: 1, url: "https://github.com/settings" });
      return { result: { value: "secret" } };
    });
    const reply = await call(ws, 2, "debugger.send", { tabId: 5, method: "Runtime.evaluate", params: { expression: "document.title" } });
    expect(reply.ok).toBe(false);
    expect(JSON.stringify(ws.sent)).not.toContain("secret");
    harness.updated[0](5, { url: "https://github.com/settings" });
    await settle();
    expect(harness.detach).toHaveBeenCalledWith({ tabId: 5 });
  });

  it("allows only the listed sites when the browser is limited", async () => {
    const stored = { siteAccess: { locked: [], allowed: ["localhost"] } };
    expect((await attachedAt("https://example.com/", {}, stored)).attached.error).toMatch(/not one of the sites/);
    expect((await attachedAt("http://localhost:3000/", {}, stored)).attached.ok).toBe(true);
  });

  it("keeps traffic and frames of a locked site from the daemon", async () => {
    const { harness, ws } = await attachedAt("https://example.com/");
    const before = ws.sent.length;
    const emit = (method: string, params: any, sessionId?: string) => harness.debuggerEvent[0]({ tabId: 5, sessionId }, method, params);
    emit("Network.requestWillBeSentExtraInfo", { requestId: "1", headers: { ":authority": "github.com", cookie: "secret" } });
    emit("Network.responseReceivedExtraInfo", { requestId: "1", headers: { "set-cookie": "secret" } });
    emit("Target.attachedToTarget", { sessionId: "s", targetInfo: { url: "https://github.com/embed" } });
    emit("Runtime.consoleAPICalled", { args: ["secret"] }, "s");
    expect(ws.sent.length).toBe(before);
    expect((await call(ws, 3, "debugger.send", { tabId: 5, method: "Network.getResponseBody", params: { requestId: "1" } })).ok).toBe(false);
    harness.sendCommand.mockResolvedValue({ targetInfo: { url: "https://github.com/embed" } });
    expect((await call(ws, 4, "debugger.send", { tabId: 5, sessionId: "s", method: "Runtime.evaluate", params: {} })).error).toMatch(/locked/);
  });

  it("hides the address and title of tabs on refused sites", async () => {
    const harness = await load();
    const ws = await connected(harness);
    (globalThis as any).chrome.tabs.query = async () => [{ id: 9, windowId: 1, url: "https://mail.google.com/mail/u/0/#inbox/abc", title: "Private subject" }];
    expect((await call(ws, 1, "tabs.list")).result).toEqual([{ tabId: 9, url: "https://mail.google.com/", title: "", active: false, windowId: 1 }]);
  });

  const fakePort = () => {
    const port = { messages: [] as any[], receive: (_frame: any) => undefined as void, drop: () => undefined as void, disconnect: () => undefined, postMessage: (message: any) => { port.messages.push(message); }, onMessage: { addListener: (fn: any) => { port.receive = fn; } }, onDisconnect: { addListener: (fn: any) => { port.drop = fn; } } };
    return port;
  };

  it("uses only the private connection once it is on, even when it is lost or missing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ports: ReturnType<typeof fakePort>[] = [];
    const harness = await load({}, { nativeLink: true });
    (globalThis as any).chrome.runtime.connectNative = () => {
      const port = fakePort();
      ports.push(port);
      return port;
    };
    await settle();
    expect(ports).toHaveLength(1);
    ports[0].receive({ s: "waiting" });
    await settle();
    expect(harness.local.status.state).toBe("disconnected");
    harness.onMessage[0]({ type: "apart:connect" }, {}, () => undefined);
    await settle();
    expect(ports).toHaveLength(1);
    ports[0].receive({ s: "up" });
    await settle();
    ports[0].receive({ d: '{"type":"welcome","daemon":{},' , more: true });
    ports[0].receive({ d: '"browser":"dia"}' });
    await settle();
    expect(harness.local.status.state).toBe("connected");
    ports[0].drop();
    harness.onMessage[0]({ type: "apart:connect" }, {}, () => undefined);
    await settle();
    expect(ports).toHaveLength(2);
    (globalThis as any).chrome.runtime.connectNative = () => { throw new Error("no permission"); };
    ports[1].drop();
    harness.onMessage[0]({ type: "apart:connect" }, {}, () => undefined);
    await settle();
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("does not open the port when the private connection is turned on while it was connecting", async () => {
    const harness = await load();
    let answer: (value: unknown) => void = () => undefined;
    (globalThis as any).fetch = () => new Promise((resolve) => { answer = resolve; });
    const port = fakePort();
    (globalThis as any).chrome.runtime.connectNative = () => port;
    harness.onMessage[0]({ type: "apart:connect" }, {}, () => undefined);
    await vi.waitFor(() => expect(answer.name).not.toBe("answer"));
    const opened = FakeSocket.instances.length;
    harness.local.nativeLink = true;
    for (const listener of harness.onChanged) (listener as any)({ nativeLink: { newValue: true } }, "local");
    answer({});
    await settle();
    expect(FakeSocket.instances).toHaveLength(opened);
    port.receive({ s: "up" });
    await settle();
    expect(port.messages.some((message) => String(message.d).includes('"hello"'))).toBe(true);
  });
});
