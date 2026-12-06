import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { ExtensionBridge, type ExtensionConnection } from "../src/daemon/bridge";
import { ProfileNames } from "../src/daemon/profiles";
import { EXTENSION_ORIGIN, PROTOCOL_VERSION } from "../src/shared/protocol";

const PORT = 27186;

describe("extension bridge connection lifecycle", () => {
  let bridge: ExtensionBridge | null = null;
  const sockets: WebSocket[] = [];
  const logs: string[] = [];

  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.terminate();
    bridge?.close();
    bridge = null;
    logs.length = 0;
  });

  async function start(delays: Record<number, number> = {}): Promise<ExtensionBridge> {
    let calls = 0;
    bridge = new ExtensionBridge(PORT, EXTENSION_ORIGIN, undefined, {
      identify: async (remotePort) => {
        calls += 1;
        const wait = delays[calls] ?? 0;
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        void remotePort;
        return { browser: "chrome" };
      },
      profiles: new ProfileNames(null, { retryMs: 0, locate: async () => null }),
      log: (message) => logs.push(message),
    });
    await bridge.listen();
    return bridge;
  }

  function open(): { ws: WebSocket; welcome: Promise<string>; closed: Promise<number>; hello: () => void } {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ext`, { headers: { origin: EXTENSION_ORIGIN } });
    sockets.push(ws);
    const closed = new Promise<number>((resolve) => ws.once("close", resolve));
    const welcome = new Promise<string>((resolve) => ws.on("message", (data) => {
      const message = JSON.parse(String(data));
      if (message.type === "welcome") resolve(message.browser);
    }));
    const opened = new Promise<void>((resolve) => ws.once("open", () => resolve()));
    return { ws, welcome, closed, hello: () => void opened.then(() => ws.send(JSON.stringify({ type: "hello", version: PROTOCOL_VERSION, extensionVersion: "test", name: "chrome" }))) };
  }

  it("keeps the connection that said hello last even when an older one finishes registering later", async () => {
    const live = await start({ 1: 300 });
    const older = open();
    older.hello();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const newer = open();
    newer.hello();
    await newer.welcome;
    const current = live.connection("chrome");
    expect(await older.closed).toBe(1012);
    expect(live.connection("chrome")).toBe(current);
    expect(live.browsers()).toHaveLength(1);
  });

  it("registers a connection even when a connected listener throws", async () => {
    const live = await start();
    live.on("connected", () => {
      throw new Error("listener broke");
    });
    const socket = open();
    socket.hello();
    expect(await socket.welcome).toBe("chrome");
    expect(live.connected).toBe(true);
    expect(logs.some((line) => line.includes("listener broke"))).toBe(true);
  });

  it("fails the pending requests of a replaced connection at once and tells its tabs they were detached", async () => {
    const live = await start();
    const first = open();
    first.hello();
    await first.welcome;
    const old = live.connection("chrome") as ExtensionConnection;
    const detached: string[] = [];
    old.onTab(7, (event) => detached.push(event.method));
    const pending = old.request("tabs.list", {}, 5000);
    const rejection = pending.then(() => "resolved", (error: Error) => error.message);
    const second = open();
    second.hello();
    await second.welcome;
    expect(await rejection).toBe("replaced by newer connection");
    expect(detached).toEqual(["__detached"]);
    await first.closed;
    expect(detached).toEqual(["__detached"]);
  });

  it("refuses connections that arrive after close", async () => {
    const live = await start();
    live.close();
    const late = new WebSocket(`ws://127.0.0.1:${PORT}/ext`, { headers: { origin: EXTENSION_ORIGIN } });
    sockets.push(late);
    const outcome = await new Promise<string>((resolve) => {
      late.once("error", () => resolve("refused"));
      late.once("close", () => resolve("closed"));
    });
    expect(["refused", "closed"]).toContain(outcome);
    expect(live.connected).toBe(false);
  });
});
