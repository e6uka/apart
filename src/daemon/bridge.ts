import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import type { BrowserBackend, TabEvent } from "./backend";
import { PendingRequests } from "../shared/async";
import { safeEmit } from "./events";
import type { NativeLink } from "./native-link";
import { isProfileId, lastUsedProfileDir, ProfileNames, userDataDirFromArgs, type PeerInfo } from "./profiles";
import { browserLabel, isExtensionBrowserName, nameFromBrands, nameFromProcess } from "../shared/browsers";
import {
  PROTOCOL_VERSION,
  STORE_EXTENSION_IDS,
  STORE_URL,
  type DaemonInfo,
  type DaemonToExt,
  type ExtHello,
  type ExtRequestMethod,
  type ExtToDaemon,
  type TabInfo,
} from "../shared/protocol";

const HELLO_TIMEOUT_MS = 5000;
const PING_INTERVAL_MS = 20000;
const REQUEST_TIMEOUT_MS = 60000;
const IDENTIFY_TIMEOUT_MS = 2000;

type SocketState = "awaiting-hello" | "registering" | "registered" | "closed";

export type { TabEvent } from "./backend";

export class ExtensionNotConnectedError extends Error {
  constructor(name?: string) {
    super(name
      ? `${browserLabel(name)} is not connected. Open it with the apart extension loaded, then run \`apart doctor\`.`
      : `No browser is connected. Add the apart extension to your browser from the Chrome Web Store (${STORE_URL}), then run \`apart doctor\`.`);
    this.name = "ExtensionNotConnectedError";
  }
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: IDENTIFY_TIMEOUT_MS, windowsHide: true }, (_error, stdout) => resolve(String(stdout ?? "")));
  });
}

type Link = WebSocket | NativeLink;

export async function identifyProcess(pid: number): Promise<PeerInfo | null> {
  if (process.platform === "win32") return null;
  const executable = (await run("ps", ["-p", String(pid), "-o", "comm="])).trim();
  const browser = executable ? nameFromProcess(executable) : null;
  if (!browser) return null;
  const userDataDir = userDataDirFromArgs((await run("ps", ["-ww", "-p", String(pid), "-o", "args="])).trim());
  const app = process.platform === "darwin" ? executable.match(/^(.*?\.app)\//)?.[1] : await fs.readlink(`/proc/${pid}/exe`).catch(() => undefined);
  return { browser, ...(userDataDir ? { userDataDir } : {}), ...(app ? { app } : {}) };
}

export async function identifyPeer(remotePort: number | undefined): Promise<PeerInfo | null> {
  if (!remotePort || process.platform === "win32") return null;
  const listing = await run("lsof", ["-nP", `-iTCP:${remotePort}`, "-sTCP:ESTABLISHED", "-Fp"]);
  const pids = listing.split("\n").filter((line) => line.startsWith("p")).map((line) => Number(line.slice(1))).filter((pid) => pid && pid !== process.pid);
  for (const pid of pids) {
    const peer = await identifyProcess(pid);
    if (peer) return peer;
  }
  return null;
}

export class ExtensionConnection extends EventEmitter implements BrowserBackend {
  private pending = new PendingRequests();
  private ended = false;

  constructor(
    readonly name: string,
    readonly version: string,
    private readonly ws: Link,
    readonly store = false,
    readonly family = name,
    readonly profileDir?: string,
    readonly sequence = 0,
  ) {
    super();
  }

  get connected(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  send(message: DaemonToExt): void {
    if (this.connected) this.ws.send(JSON.stringify(message));
  }

  async request<T = unknown>(method: ExtRequestMethod, params?: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (!this.connected) throw new ExtensionNotConnectedError(this.name);
    return this.pending.start(
      timeoutMs,
      () => new Error(`${browserLabel(this.name)} did not answer ${method} in time`),
      (id) => this.send({ id, method, params }),
    ) as Promise<T>;
  }

  listTabs(): Promise<TabInfo[]> {
    return this.request<TabInfo[]>("tabs.list");
  }

  onTab(tabId: number, listener: (event: TabEvent) => void): () => void {
    const name = `tab:${tabId}`;
    this.on(name, listener);
    return () => this.off(name, listener);
  }

  handle(message: ExtToDaemon): void {
    if ("id" in message) {
      if (message.ok) this.pending.resolve(message.id, message.result);
      else this.pending.reject(message.id, new Error(message.error ?? "extension request failed"));
      return;
    }
    if (message.type === "event") this.emit(`tab:${message.tabId}`, { method: message.method, params: message.params, sessionId: message.sessionId });
    else if (message.type === "detached") this.emit(`tab:${message.tabId}`, { method: "__detached", params: { reason: message.reason, ...(message.message ? { message: message.message } : {}) } });
  }

  close(code: number, reason: string): void {
    this.ws.close(code, reason);
  }

  detachAll(): void {
    for (const name of this.eventNames()) {
      if (typeof name === "string" && name.startsWith("tab:")) this.emit(name, { method: "__detached", params: { reason: "disconnected" } });
    }
  }

  fail(error: Error): void {
    this.pending.rejectAll(error);
  }

  end(error: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.fail(error);
    this.detachAll();
  }
}

export interface BridgeOptions {
  identify?: (remotePort: number | undefined) => Promise<PeerInfo | null>;
  profiles?: ProfileNames;
  lastUsed?: (userDataDir: string) => string | undefined;
  log?: (message: string) => void;
}

export class ExtensionBridge extends EventEmitter implements BrowserBackend {
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;
  private connections = new Map<string, ExtensionConnection>();
  private pingTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private helloCount = 0;
  private readonly log: (message: string) => void;
  private readonly allowedOrigins: Set<string>;
  private readonly identify: (remotePort: number | undefined) => Promise<PeerInfo | null>;
  private readonly lastUsed: (userDataDir: string) => string | undefined;
  private readonly profiles: ProfileNames;

  constructor(
    readonly port: number,
    allowedOrigins: string | string[],
    private readonly info: DaemonInfo = { version: "dev", pid: process.pid, port },
    options: BridgeOptions = {},
  ) {
    super();
    this.allowedOrigins = new Set(Array.isArray(allowedOrigins) ? allowedOrigins : [allowedOrigins]);
    this.identify = options.identify ?? identifyPeer;
    this.profiles = options.profiles ?? new ProfileNames();
    this.lastUsed = options.lastUsed ?? lastUsedProfileDir;
    this.log = options.log ?? (() => undefined);
  }

  get connected(): boolean {
    return this.connections.size > 0;
  }

  get extensionVersion(): string | null {
    return this.latest()?.version ?? null;
  }

  browsers(): { name: string; version: string; store: boolean; family: string }[] {
    return Array.from(this.connections.values()).map((connection) => ({ name: connection.name, version: connection.version, store: connection.store, family: connection.family }));
  }

  connection(name?: string): ExtensionConnection | undefined {
    if (!name) return this.latest();
    const exact = this.connections.get(name);
    if (exact) return exact;
    const family = Array.from(this.connections.values()).filter((connection) => connection.family === name);
    if (family.length < 2) return family[0];
    const withDir = family.find((connection) => connection.profileDir);
    const lastUsed = withDir?.profileDir ? this.lastUsed(path.dirname(withDir.profileDir)) : undefined;
    return family.find((connection) => connection.profileDir === lastUsed) ?? family.at(-1);
  }

  notify(message: DaemonToExt): void {
    for (const connection of this.connections.values()) connection.send(message);
  }

  async listen(): Promise<void> {
    this.closed = false;
    this.http = createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    this.wss = new WebSocketServer({ server: this.http, path: "/ext" });
    this.wss.on("connection", (ws, req) => this.accept(ws, req.headers.origin, () => this.identify(req.socket.remotePort)));
    this.wss.on("error", () => undefined);
    await new Promise<void>((resolve, reject) => {
      this.http!.once("error", reject);
      this.http!.listen(this.port, "127.0.0.1", () => resolve());
    });
    this.pingTimer = setInterval(() => this.notify({ type: "ping" }), PING_INTERVAL_MS);
  }

  async waitForConnection(timeoutMs: number, name?: string): Promise<boolean> {
    if (this.connection(name)) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.off("connected", onConnected);
        resolve(false);
      }, timeoutMs);
      const onConnected = (connection: ExtensionConnection) => {
        if (name && connection.name !== name && connection.family !== name) return;
        clearTimeout(timer);
        this.off("connected", onConnected);
        resolve(true);
      };
      this.on("connected", onConnected);
    });
  }

  request<T = unknown>(method: ExtRequestMethod, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const connection = this.latest();
    if (!connection) return Promise.reject(new ExtensionNotConnectedError());
    return connection.request<T>(method, params, timeoutMs);
  }

  listTabs(): Promise<TabInfo[]> {
    return this.request<TabInfo[]>("tabs.list");
  }

  onTab(tabId: number, listener: (event: TabEvent) => void): () => void {
    const connection = this.latest();
    if (!connection) return () => undefined;
    return connection.onTab(tabId, listener);
  }

  close(): void {
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const connection of this.connections.values()) {
      connection.end(new Error("daemon shutting down"));
      connection.close(1001, "daemon shutting down");
    }
    this.connections.clear();
    this.wss?.close();
    this.http?.close();
  }

  private latest(): ExtensionConnection | undefined {
    return Array.from(this.connections.values()).pop();
  }

  private publish(event: string, ...args: unknown[]): void {
    safeEmit(this, event, args, (error) => this.log(`a "${event}" listener failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  acceptNative(link: NativeLink, origin: unknown, pid: unknown): void {
    const browserPid = typeof pid === "number" && Number.isInteger(pid) && pid > 1 ? pid : null;
    this.accept(link, typeof origin === "string" ? origin.replace(/\/$/, "") : undefined, async () => (browserPid ? identifyProcess(browserPid) : null));
  }

  private accept(link: Link, origin: string | undefined, identify: () => Promise<PeerInfo | null>): void {
    const ws = link as WebSocket;
    if (this.closed) {
      ws.close(1001, "daemon shutting down");
      return;
    }
    if (!origin || !this.allowedOrigins.has(origin)) {
      ws.close(4003, "origin not allowed");
      return;
    }
    let state: SocketState = "awaiting-hello";
    let connection: ExtensionConnection | null = null;
    const queued: ExtToDaemon[] = [];
    const helloTimer = setTimeout(() => {
      if (state === "awaiting-hello") ws.close(4001, "hello timeout");
    }, HELLO_TIMEOUT_MS);
    ws.on("message", (data) => {
      let message: ExtToDaemon;
      try {
        message = JSON.parse(String(data)) as ExtToDaemon;
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      if (state === "awaiting-hello") {
        if (!("type" in message) || message.type !== "hello" || message.version !== PROTOCOL_VERSION) {
          ws.close(4001, "bad hello");
          return;
        }
        clearTimeout(helloTimer);
        state = "registering";
        this.register(ws, origin, identify, message, ++this.helloCount).then((registered) => {
          if (state !== "registering") return;
          connection = registered;
          state = registered ? "registered" : "closed";
          if (registered) for (const next of queued.splice(0)) this.dispatch(registered, next);
        }, (error) => {
          this.log(`could not register an extension connection: ${error instanceof Error ? error.message : String(error)}`);
          state = "closed";
          ws.close(1011, "registration failed");
        });
        return;
      }
      if (state === "registering") queued.push(message);
      else if (state === "registered" && connection) this.dispatch(connection, message);
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      const ended = connection;
      state = "closed";
      queued.length = 0;
      if (!ended) return;
      ended.end(new Error(`${browserLabel(ended.name)} disconnected`));
      if (this.connections.get(ended.name) !== ended) return;
      this.connections.delete(ended.name);
      this.publish("disconnected", ended);
    });
    ws.on("error", () => {});
  }

  private async register(ws: WebSocket, origin: string, identify: () => Promise<PeerInfo | null>, hello: ExtHello, sequence: number): Promise<ExtensionConnection | null> {
    const peer = await this.peer(identify, hello);
    const chosen = isExtensionBrowserName(hello.name) ? hello.name : undefined;
    const matched = isProfileId(hello.profile) ? await this.profiles.match(hello.profile, peer, chosen).catch(() => null) : null;
    const name = isExtensionBrowserName(hello.name) ? hello.name : matched?.name ?? peer.browser;
    if (this.closed) {
      ws.close(1001, "daemon shutting down");
      return null;
    }
    if (ws.readyState !== WebSocket.OPEN) return null;
    const previous = this.connections.get(name);
    if (previous && previous.sequence > sequence) {
      ws.close(1012, "replaced by newer connection");
      return null;
    }
    const connection = new ExtensionConnection(name, hello.extensionVersion, ws, STORE_EXTENSION_IDS.some((id) => origin === `chrome-extension://${id}`), peer.browser, matched?.profileDir, sequence);
    ws.send(JSON.stringify({ type: "welcome", daemon: this.info, browser: name }));
    if (previous) {
      this.connections.delete(name);
      previous.end(new Error("replaced by newer connection"));
      previous.close(1012, "replaced by newer connection");
    }
    this.connections.set(name, connection);
    this.publish("connected", connection, hello);
    return connection;
  }

  private async peer(identify: () => Promise<PeerInfo | null>, hello: ExtHello): Promise<PeerInfo> {
    return (await identify().catch(() => null)) ?? { browser: nameFromBrands(hello.brands) };
  }

  private dispatch(connection: ExtensionConnection, message: ExtToDaemon): void {
    if ("type" in message && !("id" in message)) {
      if (message.type === "clear-history") {
        this.publish("clear-history", message.before);
        return;
      }
      if (message.type === "set-default-browser") {
        this.publish("set-default-browser", message.browser);
        return;
      }
      if (message.type === "set-keep-tabs") {
        this.publish("set-keep-tabs", message.keep);
        return;
      }
      if (message.type === "set-overlay") {
        this.publish("set-overlay", message.show);
        return;
      }
    }
    connection.handle(message);
  }
}
