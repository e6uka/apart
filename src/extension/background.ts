import { SerialQueue, SingleFlight, StateMachine, TimedWaiters } from "../shared/async";
import { SerialStore } from "./worker-helpers";
import { NATIVE_KEY, NativeLink, OPEN, type Link } from "./native-link";
import { SiteGuard, SiteRefusedError } from "./site-guard";
import { browserLabel, nameFromBrands } from "../shared/browsers";
import { isReleaseVersion } from "../shared/version";
import { DEFAULT_PORT, PROFILE_CACHE_NAME, PROFILE_MARKER_PREFIX, PROTOCOL_VERSION, mergeRuns, type CompletedDownload, type DaemonToExt, type ExtRequest, type ExtToDaemon, type RunBrowser, type RunRecord, type TabInfo } from "../shared/protocol";

const ALARM_NAME = "apart-reconnect";
const GROUP_TITLE = "apart";

type ConnState = "idle" | "probing" | "connecting" | "open" | "welcomed" | "backoff" | "replaced" | "rejected";
type ConnectOrigin = "auto" | "user";

let socket: Link | null = null;
let connecting: Promise<void> | null = null;
const storageQueue = new SerialQueue();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
let retryAttempt = 0;
let settingsGeneration = 0;
const RETRY_DELAYS_MS = [1000, 2000, 3000, 5000, 8000, 13000, 20000];
const HANDSHAKE_TIMEOUT_MS = 10000;
const TABS_KEY = "tabRecords";
const REPLACED_KEY = "replaced";
const STATUS_FOR_STATE: Partial<Record<ConnState, string>> = { welcomed: "connected", backoff: "disconnected", replaced: "replaced", rejected: "rejected" };

const conn = new StateMachine<ConnState>("idle", { onEnter: (next, previous, detail) => {
  if ((previous === "replaced") !== (next === "replaced")) void chrome.storage.session.set({ [REPLACED_KEY]: next === "replaced" }).catch(() => undefined);
  const status = STATUS_FOR_STATE[next];
  if (status) void setStatus(status, detail).catch(() => undefined);
} });

type TabKind = "created" | "reused" | "kept" | "foreign";
type DebuggerState = "none" | "attaching" | "attached";

interface TabRecord {
  kind: TabKind;
  debugger: DebuggerState;
  agent?: string;
  agentPid?: number;
  returnTo?: number;
}

const tabs = new Map<number, TabRecord>();
const attachFlights = new SingleFlight<number, void>();
const tabStore = new SerialStore(chrome.storage.session, TABS_KEY, () => [...tabs]);

const sites = new SiteGuard(() => void recheckTabs());

function saveTabs(): void {
  tabStore.schedule();
}

function updateTab(tabId: number, change: (current: TabRecord | undefined) => TabRecord | undefined): void {
  const next = change(tabs.get(tabId));
  if (!next || (next.kind === "foreign" && next.debugger === "none")) tabs.delete(tabId);
  else tabs.set(tabId, next);
  saveTabs();
}

function dropTab(tabId: number): void {
  if (tabs.delete(tabId)) saveTabs();
}

function setDebugger(tabId: number, state: DebuggerState): void {
  updateTab(tabId, (current) => ({ ...(current ?? { kind: "foreign" }), debugger: state }));
}

function isOwnedByConnection(tabId: number): boolean {
  const kind = tabs.get(tabId)?.kind;
  return kind === "created" || kind === "reused";
}

function hasActiveTab(): boolean {
  for (const record of tabs.values()) if (record.debugger !== "none") return true;
  return false;
}

function readTabRecord(value: unknown): [number, TabRecord] | null {
  if (!Array.isArray(value) || typeof value[0] !== "number") return null;
  const raw = value[1] as Partial<TabRecord> | undefined;
  const kind = raw?.kind;
  if (kind !== "created" && kind !== "reused" && kind !== "kept" && kind !== "foreign") return null;
  const record: TabRecord = { kind, debugger: raw?.debugger === "attached" || raw?.debugger === "attaching" ? raw.debugger : "none", ...agentFields(raw?.agent, raw?.agentPid) };
  if (typeof raw?.returnTo === "number") record.returnTo = raw.returnTo;
  return [value[0], record];
}
const RECENT_DOWNLOAD_MS = 120000;
type DownloadOutcome = CompletedDownload | { error: string };
const recentDownloads: { at: number; urls: string[]; result: DownloadOutcome }[] = [];
const downloadWaiters = new TimedWaiters<string, DownloadOutcome>();

function downloadResult(item: chrome.downloads.DownloadItem): DownloadOutcome {
  if (item.state === "interrupted") return { error: `Download failed: ${item.error ?? "interrupted"}` };
  return { path: item.filename, url: item.finalUrl || item.url, mimeType: item.mime, bytes: item.fileSize };
}

function pruneRecentDownloads(now: number): void {
  while (recentDownloads.length && now - recentDownloads[0].at > RECENT_DOWNLOAD_MS) recentDownloads.shift();
}

function finishDownload(item: chrome.downloads.DownloadItem): void {
  if (downloadWaiters.size === 0 && !hasActiveTab()) return;
  const urls = [item.url, item.finalUrl].filter(Boolean);
  if ([...urls, item.referrer].some((url) => url && sites.refusal(url))) return;
  const result = downloadResult(item);
  const now = Date.now();
  pruneRecentDownloads(now);
  if (downloadWaiters.settleFirst((url) => urls.includes(url), result)) return;
  recentDownloads.push({ at: now, urls, result });
}

function dropDownloads(reason: string): void {
  recentDownloads.length = 0;
  downloadWaiters.settleAll({ error: reason });
}

function expectDownload(url: string, timeoutMs: number): Promise<CompletedDownload> {
  pruneRecentDownloads(Date.now());
  const done = recentDownloads.find((entry) => entry.urls.includes(url));
  const unwrap = (result: DownloadOutcome) => {
    if ("error" in result) throw new Error(result.error);
    return result;
  };
  if (done) {
    recentDownloads.splice(recentDownloads.indexOf(done), 1);
    return Promise.resolve(done.result).then(unwrap);
  }
  return downloadWaiters.wait(url, timeoutMs, () => ({ error: `Download of ${url} did not finish within ${Math.round(timeoutMs / 1000)}s` })).then(unwrap);
}

async function getPort(): Promise<number> {
  const { port } = await chrome.storage.local.get("port");
  return typeof port === "number" && port > 0 ? port : DEFAULT_PORT;
}

async function setStatus(state: string, detail = ""): Promise<void> {
  await chrome.storage.local.set({ status: { state, detail, at: Date.now() } });
}

function queueStorage<T>(task: () => Promise<T>): Promise<T> {
  return storageQueue.run(task);
}

async function historyClearedAt(): Promise<number> {
  const { historyClearedAt: at } = await chrome.storage.local.get("historyClearedAt");
  return typeof at === "number" ? at : 0;
}

function recordRuns(incoming: RunRecord[]): Promise<void> {
  return queueStorage(async () => {
    const { runs, current } = await chrome.storage.local.get(["runs", "current"]);
    const merged = mergeRuns(Array.isArray(runs) ? (runs as RunRecord[]) : [], incoming, await historyClearedAt());
    const update: Record<string, unknown> = { runs: merged };
    const currentId = (current as { id?: string } | null)?.id;
    if (currentId && incoming.some((run) => run.id === currentId)) update.current = null;
    await chrome.storage.local.set(update);
  });
}

async function chosenName(): Promise<string | undefined> {
  const { browserName } = await chrome.storage.local.get("browserName");
  return typeof browserName === "string" && browserName ? browserName : undefined;
}

let profileIdPromise: Promise<string> | null = null;

function profileId(): Promise<string> {
  profileIdPromise ??= (async () => {
    const { profileId: stored } = await chrome.storage.local.get("profileId");
    if (typeof stored === "string" && /^[0-9a-f]{32}$/.test(stored)) return stored;
    const created = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    await chrome.storage.local.set({ profileId: created });
    return created;
  })();
  return profileIdPromise;
}

async function markedProfileId(): Promise<string> {
  const id = await profileId();
  const cache = await caches.open(PROFILE_CACHE_NAME).catch(() => null);
  const marker = `${PROFILE_MARKER_PREFIX}${id}`;
  if (cache && !(await cache.match(marker).catch(() => undefined))) await cache.put(marker, new Response("")).catch(() => undefined);
  return id;
}

function brands(): string[] {
  const data = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }).userAgentData;
  return (data?.brands ?? []).map((item) => item.brand);
}

function send(message: ExtToDaemon): void {
  if (socket?.readyState === OPEN) socket.send(JSON.stringify(message));
}

function tabUrl(tab: chrome.tabs.Tab): string {
  return tab.url || tab.pendingUrl || "";
}

function toInfo(tab: chrome.tabs.Tab): TabInfo {
  if (sites.refusal(tabUrl(tab))) {
    const origin = /^[a-z-]+:\/\/[^/]*/i.exec(tabUrl(tab))?.[0] ?? "";
    return { tabId: tab.id ?? -1, url: origin && `${origin}/`, title: "", active: Boolean(tab.active), windowId: tab.windowId };
  }
  return { tabId: tab.id ?? -1, url: tab.url ?? tab.pendingUrl ?? "", title: tab.title ?? "", active: Boolean(tab.active), windowId: tab.windowId };
}

const BROWSER_CALL_TIMEOUT_MS = 5000;
const RESTRICTED_ABOUT = /^about:(?!blank$)/i;

function within<T>(promise: Promise<T>, what: string, ms = BROWSER_CALL_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The browser did not answer ${what} within ${ms / 1000}s`)), ms);
    }),
  ]);
}

function assertNavigable(url: unknown): void {
  if (typeof url === "string" && RESTRICTED_ABOUT.test(url)) {
    throw new Error(`Browsers do not let extensions control ${url}; only about:blank works here. Use --headless for other about: pages.`);
  }
}

async function assertTabOpen(tabId: number): Promise<string> {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw new Error(`No tab with given id ${tabId}`);
  sites.assertUrl(tabUrl(tab));
  return tabUrl(tab);
}

async function blockTab(tabId: number, message: string): Promise<void> {
  if (tabs.get(tabId)?.debugger !== "attached") return;
  await detachTab(tabId);
  send({ type: "detached", tabId, reason: "site-refused", message });
}

async function checkTab(tabId: number, url: string): Promise<void> {
  const record = tabs.get(tabId);
  if (!record || record.debugger === "none") return;
  const refusal = sites.refusal(url);
  if (!refusal) return;
  sites.askFor(refusal);
  await blockTab(tabId, sites.explain(refusal));
}

async function recheckTabs(): Promise<void> {
  for (const [tabId, record] of Array.from(tabs)) {
    if (record.debugger === "none") continue;
    if (sites.scripted.has(tabId)) {
      await blockTab(tabId, "Site access changed while a page script was installed, so apart let go of this tab. Run the script again.");
      continue;
    }
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab) await checkTab(tabId, tabUrl(tab));
  }
}

async function assertSessionOpen(tabId: number, sessionId: string): Promise<string> {
  const { targetInfo } = await chrome.debugger.sendCommand({ tabId, sessionId } as chrome.debugger.DebuggerSession, "Target.getTargetInfo") as { targetInfo: { url: string } };
  sites.noteSession(tabId, sessionId, targetInfo.url);
  sites.assertUrl(targetInfo.url);
  return targetInfo.url;
}

async function learnFrames(target: chrome.debugger.DebuggerSession, tabId: number, sessionId: string | undefined): Promise<void> {
  if (sites.knowsFrames(tabId, sessionId)) return;
  const hasPage = await within(chrome.debugger.sendCommand(target, "Page.enable"), "Page.enable").then(() => true, (error) => {
    if (sessionId && /wasn't found|not found|not supported/i.test(String(error?.message ?? error))) return false;
    throw error;
  });
  const answer = hasPage ? await within(chrome.debugger.sendCommand(target, "Page.getFrameTree"), "Page.getFrameTree") as { frameTree?: Record<string, any> } | undefined : undefined;
  sites.noteFrameTree(tabId, sessionId, answer?.frameTree);
}

async function sendCommand(tabId: number, sessionId: string | undefined, method: string, params: Record<string, any>): Promise<unknown> {
  sites.assertCommand(method, params);
  sites.assertRequest(tabId, params);
  const target: chrome.debugger.DebuggerSession = sessionId ? { tabId, sessionId } : { tabId };
  const leavesPage = /^(?:Page\.(?:navigate|reload|navigateToHistoryEntry|getNavigationHistory|handleJavaScriptDialog|enable)|Target\.setAutoAttach)$/.test(method);
  const check = async () => {
    const tabAddress = await assertTabOpen(tabId);
    const address = sessionId ? await assertSessionOpen(tabId, sessionId) : tabAddress;
    if (!leavesPage) {
      await learnFrames(target, tabId, sessionId);
      sites.assertFrames(tabId, sessionId);
    }
    return address;
  };
  const address = await check();
  const result = await chrome.debugger.sendCommand(target, method, sites.prepare(tabId, method, params, address));
  await check().catch((error) => {
    if (error instanceof SiteRefusedError) throw error;
  });
  return sites.cleanResult(method, result);
}

async function pickWindowId(): Promise<number> {
  const focused = await within(chrome.windows.getLastFocused({ windowTypes: ["normal"] }), "windows.getLastFocused").catch(() => null);
  if (focused?.id !== undefined) return focused.id;
  const all = await within(chrome.windows.getAll({ windowTypes: ["normal"] }), "windows.getAll");
  if (all[0]?.id !== undefined) return all[0].id;
  const created = await within(chrome.windows.create({ focused: false }), "windows.create");
  if (created?.id === undefined) throw new Error("Could not find or create a browser window");
  return created.id;
}

async function groupTab(tab: chrome.tabs.Tab): Promise<void> {
  if (tab.id === undefined || !chrome.tabGroups) return;
  try {
    const existing = await within(chrome.tabGroups.query({ title: GROUP_TITLE, windowId: tab.windowId }), "tabGroups.query");
    const groupId = await within(chrome.tabs.group({ tabIds: tab.id, ...(existing[0] ? { groupId: existing[0].id } : {}) }), "tabs.group");
    if (!existing[0]) await within(chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: "pink", collapsed: false }), "tabGroups.update");
  } catch {
    return;
  }
}

function siteOf(url: string | undefined): string | null {
  try {
    const parsed = new URL(url ?? "");
    return /^https?:$/.test(parsed.protocol) ? parsed.hostname.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}

function agentFields(agent: unknown, agentPid: unknown): Pick<TabRecord, "agent" | "agentPid"> {
  if (typeof agent !== "string" || !agent) return {};
  return typeof agentPid === "number" && Number.isInteger(agentPid) && agentPid > 1 ? { agent, agentPid } : { agent };
}

async function findReusableTab(url: string, windowId: number, agent: string | undefined): Promise<chrome.tabs.Tab | null> {
  const site = siteOf(url);
  if (!site) return null;
  const candidates = new Map<number, chrome.tabs.Tab>();
  if (chrome.tabGroups) {
    const groups = await within(chrome.tabGroups.query({ title: GROUP_TITLE, windowId }), "tabGroups.query").catch(() => []);
    for (const group of groups) {
      const members = await within(chrome.tabs.query({ groupId: group.id }), "tabs.query").catch(() => [] as chrome.tabs.Tab[]);
      for (const tab of members) if (tab.id !== undefined) candidates.set(tab.id, tab);
    }
  }
  for (const [tabId, record] of Array.from(tabs)) {
    if (record.kind !== "kept") continue;
    const tab = await within(chrome.tabs.get(tabId), "tabs.get").catch(() => null);
    if (tab?.id !== undefined && tab.windowId === windowId) candidates.set(tab.id, tab);
  }
  return Array.from(candidates.values())
    .filter((tab) => {
      const record = tabs.get(tab.id!);
      if (record && (record.kind !== "kept" || record.debugger !== "none")) return false;
      return record?.agent === undefined || record.agent === agent;
    })
    .filter((tab) => siteOf(tab.url || tab.pendingUrl) === site)
    .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0] ?? null;
}

function attachTab(tabId: number, requester: Link): Promise<void> {
  const start = (): Promise<void> => {
    setDebugger(tabId, "attaching");
    sites.forget(tabId);
    return chrome.debugger.attach({ tabId }, "1.3").then(async () => {
      if (socket !== requester) {
        setDebugger(tabId, "none");
        await chrome.debugger.detach({ tabId }).catch(() => undefined);
        return;
      }
      setDebugger(tabId, "attached");
    }, async (error) => {
      const ours = /Another debugger is already attached/.test(String(error?.message ?? error))
        && await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "0" }).then(() => true, () => false);
      if (ours && socket === requester) {
        setDebugger(tabId, "attached");
        return;
      }
      setDebugger(tabId, "none");
      throw error;
    });
  };
  return (async () => {
    for (;;) {
      if (socket !== requester) throw new Error("The connection closed before the debugger attached");
      if (tabs.get(tabId)?.debugger === "attached") return;
      await attachFlights.run(tabId, start);
    }
  })();
}

async function detachTab(tabId: number): Promise<void> {
  await attachFlights.get(tabId)?.catch(() => undefined);
  if (!tabs.has(tabId) || tabs.get(tabId)?.debugger === "none") return;
  setDebugger(tabId, "none");
  sites.forget(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => undefined);
}

async function restorePreviousTab(tabId: number): Promise<void> {
  let previous = tabs.get(tabId)?.returnTo;
  const seen = new Set<number>([tabId]);
  while (previous !== undefined && isOwnedByConnection(previous) && !seen.has(previous)) {
    seen.add(previous);
    previous = tabs.get(previous)?.returnTo;
  }
  if (previous === undefined || isOwnedByConnection(previous)) return;
  const closing = await chrome.tabs.get(tabId).catch(() => null);
  if (!closing?.active) return;
  await chrome.tabs.update(previous, { active: true }).catch(() => undefined);
}

async function closeTab(tabId: number): Promise<void> {
  await restorePreviousTab(tabId);
  dropTab(tabId);
  await chrome.tabs.remove(tabId).catch(() => undefined);
}

async function endConnectionTabs(): Promise<void> {
  const ids = Array.from(tabs.keys());
  const created = ids.filter((tabId) => tabs.get(tabId)?.kind === "created").reverse();
  for (const tabId of ids) {
    if (tabs.get(tabId)?.kind !== "reused") continue;
    updateTab(tabId, (record) => record && { kind: "kept", debugger: record.debugger, ...agentFields(record.agent, record.agentPid) });
  }
  await Promise.allSettled(ids.map((tabId) => detachTab(tabId)));
  for (const tabId of created) await closeTab(tabId);
}

const tabsRestored = (async () => {
  const [stored, replaced] = await Promise.all([
    tabStore.load(),
    chrome.storage.session.get(REPLACED_KEY).then((value) => value[REPLACED_KEY] === true, () => false),
  ]);
  if (replaced) conn.restore("replaced");
  for (const entry of Array.isArray(stored) ? stored : []) {
    const record = readTabRecord(entry);
    if (record && !tabs.has(record[0])) tabs.set(record[0], record[1]);
  }
  await endConnectionTabs();
  await tabStore.flush();
  await chrome.storage.session.remove(["tabState", "keptTabs"]).catch(() => undefined);
})().catch(() => undefined);

async function dispatch(request: ExtRequest, requester: Link): Promise<unknown> {
  const params = (request.params ?? {}) as Record<string, any>;
  await sites.ready;
  switch (request.method) {
    case "tabs.list": {
      return (await chrome.tabs.query({})).filter((tab) => tab.id !== undefined).map((tab) => {
        const owner = tabs.get(tab.id!);
        return owner?.agent ? { ...toInfo(tab), agent: owner.agent, ...(owner.agentPid ? { agentPid: owner.agentPid } : {}) } : toInfo(tab);
      });
    }
    case "tabs.disown": {
      const tabIds = new Set(Array.isArray(params.tabIds) ? params.tabIds.map(Number) : []);
      for (const tabId of tabIds) {
        updateTab(tabId, (record) => record && (record.kind === "kept" || record.kind === "reused") ? { kind: record.kind, debugger: record.debugger, ...(record.returnTo !== undefined ? { returnTo: record.returnTo } : {}) } : record);
      }
      return true;
    }
    case "tabs.create": {
      const url = String(params.url ?? "about:blank");
      assertNavigable(url);
      sites.assertUrl(url);
      const windowId = await pickWindowId();
      const [previous] = await within(chrome.tabs.query({ active: true, windowId }), "tabs.query").catch(() => [] as chrome.tabs.Tab[]);
      const tab = await within(chrome.tabs.create({ url, active: true, windowId }), "tabs.create", 15000);
      if (tab.id === undefined) throw new Error("The browser did not return a tab id");
      updateTab(tab.id, () => ({ kind: "created", debugger: "none", ...(previous?.id !== undefined ? { returnTo: previous.id } : {}) }));
      void groupTab(tab);
      return toInfo(tab);
    }
    case "tabs.reuse": {
      const url = String(params.url ?? "");
      assertNavigable(url);
      sites.assertUrl(url);
      const windowId = await pickWindowId();
      const agent = typeof params.agent === "string" && params.agent ? params.agent : undefined;
      const tab = await findReusableTab(url, windowId, agent);
      if (tab?.id === undefined) return null;
      const reusedId = tab.id;
      const [previous] = await within(chrome.tabs.query({ active: true, windowId }), "tabs.query").catch(() => [] as chrome.tabs.Tab[]);
      const updated = await within(chrome.tabs.update(reusedId, { active: true }), "tabs.update");
      updateTab(reusedId, () => ({ kind: "reused", debugger: "none", ...agentFields(agent, params.agentPid), ...(previous?.id !== undefined && previous.id !== reusedId ? { returnTo: previous.id } : {}) }));
      return toInfo(updated ?? tab);
    }
    case "tabs.close": {
      const tabId = Number(params.tabId);
      await detachTab(tabId);
      await closeTab(tabId);
      return true;
    }
    case "tabs.release": {
      const tabId = Number(params.tabId);
      await detachTab(tabId);
      updateTab(tabId, () => ({ kind: "kept", debugger: "none", ...agentFields(params.agent, params.agentPid) }));
      return true;
    }
    case "tabs.active": {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tab && tab.id !== undefined ? toInfo(tab) : null;
    }
    case "tabs.activate": {
      const tabId = Number(params.tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
      return true;
    }
    case "debugger.attach":
      await assertTabOpen(Number(params.tabId));
      await attachTab(Number(params.tabId), requester);
      await assertTabOpen(Number(params.tabId)).catch(async (error) => {
        await detachTab(Number(params.tabId));
        throw error;
      });
      return true;
    case "debugger.detach":
      await detachTab(Number(params.tabId));
      return true;
    case "debugger.send": {
      if (params.method === "Page.navigate") assertNavigable((params.params as { url?: unknown } | undefined)?.url);
      return sendCommand(Number(params.tabId), typeof params.sessionId === "string" ? params.sessionId : undefined, String(params.method), (params.params ?? {}) as Record<string, any>);
    }
    case "downloads.enable":
      if (!chrome.downloads) throw new Error("Reload the apart extension in chrome://extensions so it can save downloads.");
      return { mode: "relay" };
    case "downloads.expect":
      if (!chrome.downloads) throw new Error("Reload the apart extension in chrome://extensions so it can save downloads.");
      sites.assertUrl(String(params.url));
      return expectDownload(String(params.url), Number(params.timeoutMs) || 600000);
    default:
      throw new Error(`Unsupported method: ${String(request.method)}`);
  }
}

function reply(ws: Link, message: ExtToDaemon): void {
  if (ws.readyState === OPEN) ws.send(JSON.stringify(message));
}

async function handleMessage(ws: Link, message: DaemonToExt): Promise<void> {
  if ("type" in message) {
    if (message.type === "ping") reply(ws, { type: "pong" });
    else if (message.type === "welcome") {
      sites.named(browserLabel(message.browser ?? nameFromBrands(brands())));
      await chrome.storage.local.set({ daemon: message.daemon, browser: message.browser ?? null, current: null });
      if (socket !== ws) return;
      retryAttempt = 0;
      clearRetry();
      clearHandshake();
      conn.enter("welcomed");
    } else if (message.type === "run-started") await chrome.storage.local.set({ current: message.run });
    else if (message.type === "run-finished") await recordRuns([message.run]);
    else if (message.type === "history") await recordRuns(message.runs);
    else if (message.type === "config") await chrome.storage.local.set({ defaultBrowser: message.defaultBrowser, keepTabs: message.keepTabs === true, overlay: typeof message.overlay === "boolean" ? message.overlay : null, browsers: message.browsers ?? null, families: message.families ?? null, latestVersion: isReleaseVersion(message.latestVersion) ? message.latestVersion : null });
    else if (message.type === "run-ended") await chrome.storage.local.set({ current: null });
    return;
  }
  try {
    reply(ws, { id: message.id, ok: true, result: await dispatch(message, ws) });
  } catch (error) {
    reply(ws, { id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function clearHandshake(): void {
  if (handshakeTimer) clearTimeout(handshakeTimer);
  handshakeTimer = null;
}

function scheduleRetry(): void {
  if (retryTimer) return;
  const delay = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void connect("auto");
  }, delay);
}

function connect(origin: ConnectOrigin): Promise<void> {
  return tabsRestored.then(() => {
    if (origin === "auto" && conn.is("replaced")) return;
    if (connecting) return connecting;
    if (conn.is("connecting", "open", "welcomed") || (conn.is("backoff") && socket)) return;
    connecting = openSocket().finally(() => {
      connecting = null;
    });
    return connecting;
  });
}

async function daemonAnswers(port: number): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    await fetch(`http://127.0.0.1:${port}/`, { mode: "no-cors", cache: "no-store", credentials: "omit", signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function dropSocket(ws: Link, next: ConnState, detail: string): boolean {
  if (socket !== ws) return false;
  socket = null;
  clearHandshake();
  if (next !== "backoff") clearRetry();
  dropDownloads("apart disconnected before the download finished");
  void endConnectionTabs();
  void chrome.storage.local.set({ current: null });
  conn.enter(next, detail);
  return true;
}

async function openSocket(): Promise<void> {
  conn.enter("probing");
  clearRetry();
  let native: boolean;
  let port: number;
  let answers: boolean;
  let generation: number;
  do {
    generation = settingsGeneration;
    native = await nativeLinkOn();
    port = await getPort();
    answers = !native && await daemonAnswers(port);
  } while (generation !== settingsGeneration);
  if (native) {
    openNative();
    return;
  }
  if (!answers) {
    void chrome.storage.local.set({ current: null });
    scheduleRetry();
    conn.enter("backoff", `No daemon answered on port ${port}.`);
    return;
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ext`) as Link;
  socket = ws;
  conn.enter("connecting");
  useLink(ws, `The daemon on port ${port} did not finish the handshake.`, `No daemon answered on port ${port}.`);
}

async function nativeLinkOn(): Promise<boolean> {
  const { [NATIVE_KEY]: on } = await chrome.storage.local.get(NATIVE_KEY);
  return on === true;
}

function openNative(): void {
  const link = new NativeLink();
  socket = link;
  conn.enter("connecting");
  useLink(link, "apart did not finish the handshake.", "apart is not running.");
  link.onwaiting = () => {
    if (socket !== link) return;
    clearHandshake();
    conn.enter("backoff", "apart is not running yet. It starts with the next script.");
  };
}

function startHandshake(ws: Link, timeoutText: string): void {
  clearHandshake();
  handshakeTimer = setTimeout(() => {
    if (!dropSocket(ws, "backoff", timeoutText)) return;
    ws.close();
    scheduleRetry();
  }, HANDSHAKE_TIMEOUT_MS);
}

function useLink(ws: Link, timeoutText: string, lostText: string): void {
  startHandshake(ws, timeoutText);
  ws.onopen = () => {
    if (socket !== ws) return;
    conn.enter("open");
    if (ws instanceof NativeLink) startHandshake(ws, timeoutText);
    void Promise.all([historyClearedAt(), chosenName(), markedProfileId().catch(() => undefined)]).then(([clearedAt, name, profile]) => {
      if (socket !== ws) return;
      ws.send(JSON.stringify({
        type: "hello",
        version: PROTOCOL_VERSION,
        extensionVersion: chrome.runtime.getManifest().version,
        brands: brands(),
        ...(name ? { name } : {}),
        ...(profile ? { profile } : {}),
        ...(clearedAt ? { historyClearedAt: clearedAt } : {}),
      }));
    });
  };
  ws.onmessage = (event) => {
    if (socket !== ws) return;
    let parsed: DaemonToExt;
    try {
      parsed = JSON.parse(String(event.data)) as DaemonToExt;
    } catch {
      return;
    }
    void handleMessage(ws, parsed);
  };
  ws.onclose = (event) => {
    const next: ConnState = event.code === 1012 ? "replaced" : event.code === 4003 ? "rejected" : "backoff";
    if (!dropSocket(ws, next, event.reason || lostText)) return;
    if (next === "backoff") scheduleRetry();
  };
  ws.onerror = () => undefined;
}

function reconnect(): void {
  settingsGeneration += 1;
  clearRetry();
  const current = socket;
  if (current && dropSocket(current, "idle", "")) current.close(1000, "settings changed");
  void connect("user");
}

async function ensureAlarm(): Promise<void> {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
}

chrome.runtime.onInstalled.addListener((details) => {
  void ensureAlarm();
  void connect("auto");
  if (details.reason === "install") void chrome.runtime.openOptionsPage();
});
chrome.runtime.onStartup.addListener(() => {
  void ensureAlarm();
  void connect("auto");
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) void connect("auto");
});
chrome.storage.onChanged.addListener((changes, area) => {
  sites.changed(changes, area);
  if (area !== "local") return;
  if (changes.port || changes.browserName || changes[NATIVE_KEY]) reconnect();
  const clearedAt = changes.historyClearedAt?.newValue;
  if (typeof clearedAt === "number") send({ type: "clear-history", before: clearedAt });
});
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "apart:connect") {
    void connect("user").then(() => sendResponse({ ok: true }), (error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message?.type === "apart:set-default-browser" || message?.type === "apart:set-keep-tabs" || message?.type === "apart:set-overlay") {
    if (socket?.readyState !== OPEN) {
      sendResponse({ ok: false, error: "apart is not connected" });
      return false;
    }
    if (message.type === "apart:set-default-browser") send({ type: "set-default-browser", browser: message.browser as RunBrowser });
    else if (message.type === "apart:set-overlay") send({ type: "set-overlay", show: message.show === true });
    else send({ type: "set-keep-tabs", keep: message.keep === true });
    sendResponse({ ok: true });
    return false;
  }
  return false;
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || !sites.allowsEvent({ tabId: source.tabId, sessionId: source.sessionId }, method, (params ?? {}) as Record<string, any>)) return;
  const frame = method === "Page.frameNavigated" && !source.sessionId ? (params as { frame?: { parentId?: string; url?: string } }).frame : undefined;
  if (frame && !frame.parentId && sites.refusal(String(frame.url ?? ""))) {
    void checkTab(source.tabId, String(frame.url));
    return;
  }
  send({ type: "event", tabId: source.tabId, ...(source.sessionId ? { sessionId: source.sessionId } : {}), method, params });
});
chrome.downloads?.onChanged.addListener((delta) => {
  if (delta.state?.current !== "complete" && delta.state?.current !== "interrupted") return;
  void chrome.downloads.search({ id: delta.id }).then(([item]) => {
    if (item) finishDownload(item);
  });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  setDebugger(source.tabId, "none");
  sites.forget(source.tabId);
  send({ type: "detached", tabId: source.tabId, reason });
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url) void checkTab(tabId, change.url);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  sites.forget(tabId);
  dropTab(tabId);
});

void ensureAlarm();
void connect("auto");
