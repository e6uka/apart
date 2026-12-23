import path from "node:path";
import util from "node:util";
import vm from "node:vm";
import type { BrowserBackend } from "./backend";
import { createConfinedFs, resolveInside } from "./confined-fs";
import { RunControl } from "./control";
import { Page, type Ownership } from "./page";
import { MAX_URLS_PER_RUN, sanitizeUrl, type TabInfo } from "../shared/protocol";
import { processAlive } from "../shared/paths";
import { SingleFlight, StateMachine } from "../shared/async";

export interface RunOptions {
  code: string;
  runDir: string;
  timeoutMs: number;
  bridge: BrowserBackend;
  keepTabs?: boolean;
  overlay?: boolean;
  agent?: string;
  agentPid?: number;
  signal?: AbortSignal;
  emit: (text: string) => void;
}

export interface RunResult {
  ok: boolean;
  error?: string;
  elapsedMs: number;
  urls: string[];
  tabsOpened: number;
}

export interface OpenTabOptions {
  newTab?: boolean;
}

export interface BrowserTab {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
  agent?: string;
}

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const IMAGE_SIGNATURES: [number[], string][] = [
  [[0x89, 0x50, 0x4e, 0x47], "png"],
  [[0xff, 0xd8, 0xff], "jpg"],
  [[0x47, 0x49, 0x46, 0x38], "gif"],
  [[0x52, 0x49, 0x46, 0x46], "webp"],
];

function isErrorLike(value: unknown): value is { name: string; message: string } {
  return typeof value === "object" && value !== null && typeof (value as { message?: unknown }).message === "string" && typeof (value as { name?: unknown }).name === "string";
}

function toTab(info: TabInfo): BrowserTab {
  return { targetId: String(info.tabId), url: info.url, title: info.title, active: info.active, ...(info.agent ? { agent: info.agent } : {}) };
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (isErrorLike(value)) return `${value.name}: ${value.message}`;
  if (Buffer.isBuffer(value)) return `<Buffer ${value.length} bytes>`;
  return util.inspect(value, { depth: 6, breakLength: 120, maxArrayLength: 200, maxStringLength: 20000 });
}

function formatError(error: unknown): string {
  const message = isErrorLike(error) ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/\s*\n\s*/g, " | ").trim();
}

function imageExtension(bytes: Uint8Array): string {
  for (const [signature, extension] of IMAGE_SIGNATURES) {
    if (signature.every((byte, i) => bytes[i] === byte)) return extension;
  }
  return "bin";
}

class Session {
  readonly tabs: Page[] = [];
  readonly visited = new Set<string>();
  tabsOpened = 0;
  page: Page | null = null;
  readonly abort = new AbortController();

  private readonly phase = new StateMachine<"running" | "stopping" | "closed">("running", { allowed: { running: ["stopping", "closed"], stopping: ["closed"], closed: [] } });
  private freedDone = false;
  private readonly freeOnce = new SingleFlight<string, void>();
  private readonly attaching = new SingleFlight<string, Page>();

  constructor(private readonly bridge: BrowserBackend, private readonly runDir: string, private readonly log: (text: string) => void = () => undefined, private readonly agent?: string, private readonly agentPid?: number, readonly control = new RunControl(), private readonly overlay = true) {}

  freeTabsOfEndedAgents(): Promise<void> {
    if (this.bridge.headless) return Promise.resolve();
    if (this.freedDone) return Promise.resolve();
    return this.freeOnce.run("free", async () => {
      const tabs = await this.bridge.listTabs();
      const tabIds = tabs.filter((tab) => tab.agent && tab.agentPid && !processAlive(tab.agentPid)).map((tab) => tab.tabId);
      if (tabIds.length) await this.bridge.request("tabs.disown", { tabIds });
      this.freedDone = true;
    }).catch(() => undefined);
  }

  get running(): boolean {
    return this.phase.is("running");
  }

  stop(): void {
    if (this.phase.go("stopping")) {
      this.control.end();
      this.abort.abort();
    }
  }

  selectPage(page: Page | null): void {
    if (page !== null && (!this.tabs.includes(page) || page.isClosed())) {
      throw new Error("page must be an open tab of this script. Use openTab(url) or attachBrowserTab(targetId) to get one");
    }
    this.page = page;
  }

  async openTab(url = "about:blank", options: OpenTabOptions = {}): Promise<Page> {
    this.assertActive();
    if (url !== "about:blank" && !options.newTab) await this.freeTabsOfEndedAgents();
    const reused = url !== "about:blank" && !options.newTab
      ? await this.bridge.request<TabInfo | null>("tabs.reuse", { url, ...(this.agent ? { agent: this.agent } : {}), ...(this.agent && this.agentPid ? { agentPid: this.agentPid } : {}) }).catch(() => null)
      : null;
    this.assertActive();
    const info = reused ?? await this.bridge.request<TabInfo>("tabs.create", { url: "about:blank" });
    if (!reused) this.tabsOpened += 1;
    if (!this.running) {
      if (!reused) await this.bridge.request("tabs.close", { tabId: info.tabId }).catch(() => undefined);
      this.assertActive();
    }
    const page = await this.attach(info.tabId, "owned", reused ? info.url : "about:blank");
    if (url !== "about:blank") {
      await page.goto(url).catch(async (error) => {
        if (isErrorLike(error) && error.name === "TimeoutError") return;
        if (!reused && page.url() === "about:blank") await this.closeTab(page).catch(() => undefined);
        throw error;
      });
    }
    return page;
  }

  async closeTab(page: Page): Promise<void> {
    await page.close();
    const index = this.tabs.indexOf(page);
    if (index >= 0) this.tabs.splice(index, 1);
    if (this.page === page) this.page = this.tabs[this.tabs.length - 1] ?? null;
  }

  async listBrowserTabs(): Promise<BrowserTab[]> {
    await this.freeTabsOfEndedAgents();
    return (await this.bridge.listTabs()).map(toTab);
  }

  async attachBrowserTab(targetId: string): Promise<Page> {
    this.assertActive();
    const existing = this.getTabByTargetId(targetId);
    if (existing) {
      this.page = existing;
      return existing;
    }
    return this.attaching.run(String(targetId), async () => {
      await this.freeTabsOfEndedAgents();
      this.assertActive();
      const info = (await this.bridge.listTabs()).find((tab) => String(tab.tabId) === String(targetId));
      this.assertActive();
      if (!info) throw new Error(`No open browser tab found for targetId ${targetId}`);
      if (info.agent && info.agent !== this.agent) {
        throw new Error(`Tab ${targetId} belongs to agent "${info.agent}". Open your own tab with openTab(url) instead.`);
      }
      return this.attach(info.tabId, "borrowed", info.url);
    });
  }

  async attachActiveBrowserTab(): Promise<Page> {
    this.assertActive();
    const info = await this.bridge.request<TabInfo | null>("tabs.active");
    this.assertActive();
    if (!info) throw new Error("No active browser tab");
    return this.attachBrowserTab(String(info.tabId));
  }

  getTabByTargetId(targetId: string): Page | undefined {
    return this.tabs.find((tab) => tab.targetId === String(targetId));
  }

  async cleanup(keepTabs = false): Promise<void> {
    this.stop();
    await Promise.allSettled(this.tabs.map((tab) => (keepTabs && tab.ownership === "owned" ? tab.leaveOpen(this.agent, this.agentPid) : tab.close())));
    this.tabs.length = 0;
    this.page = null;
    this.phase.go("closed");
  }

  private async attach(tabId: number, ownership: Ownership, url: string): Promise<Page> {
    const page = await Page.attach(this.bridge, tabId, ownership, this.runDir, url, (visited) => this.recordVisit(visited), this.log, this.control, this.overlay);
    if (!this.running) {
      await page.close().catch(() => undefined);
      this.assertActive();
    }
    this.tabs.push(page);
    this.page = page;
    return page;
  }

  private recordVisit(raw: string): void {
    const url = sanitizeUrl(raw);
    if (url && this.visited.size < MAX_URLS_PER_RUN) this.visited.add(url);
  }

  private assertActive(): void {
    if (!this.running) throw new Error("Script was aborted");
  }
}

export async function runScript(options: RunOptions): Promise<RunResult> {
  const started = Date.now();
  let emitLine: (text: string) => void = () => undefined;
  const session = new Session(options.bridge, options.runDir, (text) => emitLine(text), options.agent, options.agentPid, new RunControl(), options.overlay ?? true);
  const confinedFs = createConfinedFs(options.runDir);
  const timers = new Set<NodeJS.Timeout>();
  const abort = session.abort;
  let written = 0;
  let truncatedNotice = false;
  let displayCount = 0;

  const print = (...args: unknown[]) => {
    if (abort.signal.aborted) return;
    const text = args.map(formatValue).join(" ");
    written += Buffer.byteLength(text) + 1;
    if (written > MAX_OUTPUT_BYTES) {
      if (!truncatedNotice) {
        truncatedNotice = true;
        options.emit("[output truncated: 2 MB limit reached]");
      }
      return;
    }
    options.emit(text);
  };
  emitLine = (text) => print(text);

  const trackedTimer = <F extends typeof setTimeout | typeof setInterval>(factory: F) =>
    (handler: (...args: unknown[]) => unknown, ms?: number, ...args: unknown[]) => {
      if (abort.signal.aborted) {
        const parked = factory(() => undefined, 0);
        clearTimeout(parked);
        return parked;
      }
      const timer = factory(() => {
        if (abort.signal.aborted) return;
        try {
          const result = handler(...args);
          if (result && typeof (result as PromiseLike<unknown>).then === "function") {
            Promise.resolve(result).catch((error) => print(formatError(error)));
          }
        } catch (error) {
          print(formatError(error));
        }
      }, ms);
      timers.add(timer);
      return timer;
    };

  const display = async (input: string | Uint8Array) => {
    let bytes: Buffer;
    if (typeof input === "string") {
      const match = input.match(/^data:[^;,]+;base64,(.*)$/s);
      bytes = Buffer.from(match ? match[1] : input, "base64");
    } else {
      bytes = Buffer.from(input);
    }
    const name = `display-${Date.now()}-${++displayCount}.${imageExtension(bytes)}`;
    const target = resolveInside(options.runDir, name);
    await confinedFs.writeFile(name, bytes);
    print(`[image saved: ${target}]`);
  };

  const sandbox: Record<string, unknown> = {
    console: { log: print, info: print, warn: print, error: print, debug: print },
    display,
    tabs: session.tabs,
    openTab: (url?: string, openOptions?: OpenTabOptions) => session.openTab(url, openOptions),
    closeTab: (page: Page) => session.closeTab(page),
    listBrowserTabs: () => session.listBrowserTabs(),
    attachBrowserTab: (targetId: string) => session.attachBrowserTab(targetId),
    attachActiveBrowserTab: () => session.attachActiveBrowserTab(),
    getTabByTargetId: (targetId: string) => session.getTabByTargetId(targetId),
    snapshot: (page: Page, snapshotOptions?: Parameters<Page["snapshot"]>[0]) => page.snapshot(snapshotOptions),
    annotatedScreenshot: (page: Page) => page.annotatedScreenshot(),
    installPageScript: (page: Page, source: string) => page.addInitScript(source),
    fs: confinedFs,
    path: { ...path, resolve: (...segments: string[]) => path.resolve(options.runDir, ...segments) },
    pwd: options.runDir,
    Buffer,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    atob,
    btoa,
    structuredClone,
    queueMicrotask,
    crypto,
    performance,
    setTimeout: trackedTimer(setTimeout),
    setInterval: trackedTimer(setInterval),
    clearTimeout: (timer: NodeJS.Timeout) => { timers.delete(timer); clearTimeout(timer); },
    clearInterval: (timer: NodeJS.Timeout) => { timers.delete(timer); clearInterval(timer); },
    sleep: (ms: number) => new Promise<void>((resolve) => {
      if (abort.signal.aborted) return;
      const timer = setTimeout(resolve, ms);
      timers.add(timer);
      abort.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    }),
    fetch: (url: string | URL, init?: Record<string, unknown>) =>
      session.page ? session.page.fetchInPage(String(url), init) : fetch(url, { ...init, signal: abort.signal } as RequestInit),
  };
  Object.defineProperty(sandbox, "page", {
    get: () => session.page,
    set: (page: Page | null) => session.selectPage(page),
    enumerable: true,
    configurable: true,
  });

  let error: string | undefined;
  let cancelTimeout: () => void = () => undefined;
  let offExpired: () => void = () => undefined;
  let onSignal: (() => void) | null = null;
  try {
    const script = new vm.Script(`(async () => {\n${options.code}\n})()`, { filename: "repl.js" });
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const timeout = new Promise<never>((_, reject) => {
      cancelTimeout = session.control.timer(options.timeoutMs, () => {
        session.stop();
        reject(new Error(`Script exceeded the ${Math.round(options.timeoutMs / 1000)}s time limit`));
      });
      offExpired = session.control.onExpired((expired) => {
        session.stop();
        reject(expired);
      });
      const stopped = () => {
        session.stop();
        reject(new Error("The script was stopped because the apart command that started it went away"));
      };
      onSignal = stopped;
      if (options.signal?.aborted) stopped();
      else options.signal?.addEventListener("abort", stopped, { once: true });
    });
    await Promise.race([script.runInContext(context, { timeout: options.timeoutMs }) as Promise<unknown>, timeout]);
  } catch (caught) {
    error = formatError(caught);
  } finally {
    cancelTimeout();
    offExpired();
    if (onSignal) options.signal?.removeEventListener("abort", onSignal);
    session.stop();
    for (const pending of timers) clearTimeout(pending);
    await session.cleanup(options.keepTabs);
  }
  return { ok: error === undefined, error, elapsedMs: Date.now() - started, urls: Array.from(session.visited), tabsOpened: session.tabsOpened };
}
