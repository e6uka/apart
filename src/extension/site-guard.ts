import { commandUrls, refuseCommand } from "../shared/commands";
import { guardInitScript, hostOf, readGrants, readPolicy, refusalText, refuseUrl, type SiteGrants, type SitePolicy, type SiteRefusal } from "../shared/sites";

export const ACCESS_KEY = "siteAccess";
export const GRANTS_KEY = "siteGrants";
export const REQUEST_KEY = "siteRequest";

type Params = Record<string, any>;

export class SiteRefusedError extends Error {}

export class SiteGuard {
  private policy: SitePolicy = readPolicy(undefined);
  private grants: SiteGrants = {};
  private browser = "this browser";
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private readonly sessions = new Map<string, string>();
  private readonly hiddenRequests = new Map<number, Set<string>>();
  readonly scripted = new Set<number>();
  readonly ready: Promise<void>;

  constructor(private readonly onTightened: () => void) {
    this.ready = this.load();
  }

  private async load(): Promise<void> {
    const [local, session] = await Promise.all([
      chrome.storage.local.get(ACCESS_KEY).catch(() => ({}) as Params),
      chrome.storage.session.get(GRANTS_KEY).catch(() => ({}) as Params),
    ]);
    this.policy = readPolicy((local as Params)[ACCESS_KEY]);
    this.setGrants(readGrants((session as Params)[GRANTS_KEY]));
  }

  private setGrants(grants: SiteGrants): void {
    this.grants = grants;
    clearTimeout(this.expiry);
    const next = Math.min(...Object.values(grants).filter((until) => until > Date.now()));
    if (Number.isFinite(next)) this.expiry = setTimeout(() => {
      this.setGrants(this.grants);
      this.onTightened();
    }, next - Date.now() + 1);
  }

  changed(changes: Record<string, chrome.storage.StorageChange>, area: string): void {
    if (area === "local" && changes[ACCESS_KEY]) {
      this.policy = readPolicy(changes[ACCESS_KEY].newValue);
      this.onTightened();
    } else if (area === "session" && changes[GRANTS_KEY]) {
      const next = readGrants(changes[GRANTS_KEY].newValue);
      const withdrawn = Object.entries(this.grants).some(([site, until]) => until > Date.now() && (next[site] ?? 0) < until);
      this.setGrants(next);
      if (withdrawn) this.onTightened();
    }
  }

  named(browser: string): void {
    this.browser = browser;
  }

  refusal(url: string): SiteRefusal | null {
    return refuseUrl(url, this.policy, this.grants, Date.now(), chrome.runtime.id);
  }

  explain(refusal: SiteRefusal): string {
    return refusalText(refusal, this.browser);
  }

  assertUrl(url: string): void {
    const refusal = this.refusal(url);
    if (!refusal) return;
    this.askFor(refusal);
    throw new SiteRefusedError(this.explain(refusal));
  }

  askFor(refusal: SiteRefusal): void {
    if (refusal.reason !== "locked") return;
    void chrome.storage.session.set({ [REQUEST_KEY]: { site: refusal.site, at: Date.now() } }).catch(() => undefined);
    void chrome.action?.setBadgeText({ text: "!" }).catch(() => undefined);
  }

  assertCommand(method: string, params: Params): void {
    const refused = refuseCommand(method, params);
    if (refused) throw new SiteRefusedError(refused);
    for (const url of commandUrls(method, params)) this.assertUrl(url);
  }

  assertRequest(tabId: number, params: Params): void {
    if (typeof params.requestId === "string" && this.hiddenRequests.get(tabId)?.has(params.requestId)) throw new SiteRefusedError("That request went to a site scripts may not use in this browser.");
  }

  prepare(tabId: number, method: string, params: Params): Params {
    if (method !== "Page.addScriptToEvaluateOnNewDocument") return params;
    this.scripted.add(tabId);
    return { ...params, source: guardInitScript(String(params.source ?? ""), this.policy, this.grants, Date.now()) };
  }

  cleanResult(method: string, result: any): unknown {
    if (method !== "Page.getNavigationHistory" || !Array.isArray(result?.entries)) return result;
    return { ...result, entries: result.entries.map((entry: Params) => (this.refusal(String(entry.url ?? "")) ? { ...entry, url: "", userTypedURL: "", title: "" } : entry)) };
  }

  private sessionKey(tabId: number, sessionId: string): string {
    return `${tabId}:${sessionId}`;
  }

  noteSession(tabId: number, sessionId: string, url: string): void {
    this.sessions.set(this.sessionKey(tabId, sessionId), url);
  }

  forget(tabId: number): void {
    this.hiddenRequests.delete(tabId);
    this.scripted.delete(tabId);
    for (const key of this.sessions.keys()) if (key.startsWith(`${tabId}:`)) this.sessions.delete(key);
  }

  private hideRequest(tabId: number, requestId: string): void {
    const hidden = this.hiddenRequests.get(tabId) ?? new Set<string>();
    hidden.add(requestId);
    this.hiddenRequests.set(tabId, hidden);
  }

  private networkHidden(tabId: number, method: string, params: Params): boolean {
    const requestId = typeof params.requestId === "string" ? params.requestId : null;
    const urls: string[] = [params.request?.url, params.response?.url, params.redirectResponse?.url, method === "Network.webSocketCreated" ? params.url : undefined].filter((url) => typeof url === "string");
    if (method === "Network.requestWillBeSentExtraInfo") {
      const headers = Object.entries((params.headers ?? {}) as Record<string, string>);
      const host = headers.find(([name]) => /^(?::authority|host)$/i.test(name))?.[1];
      if (host) urls.push(`https://${host}/`);
    }
    const hidden = urls.some((url) => hostOf(url) !== null && this.refusal(url));
    if (hidden && requestId) this.hideRequest(tabId, requestId);
    return hidden || (requestId !== null && this.hiddenRequests.get(tabId)?.has(requestId) === true);
  }

  allowsEvent(source: { tabId: number; sessionId?: string }, method: string, params: Params): boolean {
    const { tabId, sessionId } = source;
    if (method === "Target.attachedToTarget") {
      const url = String(params.targetInfo?.url ?? "");
      this.noteSession(tabId, String(params.sessionId), url);
      return !this.refusal(url);
    }
    if (method === "Target.detachedFromTarget") {
      this.sessions.delete(this.sessionKey(tabId, String(params.sessionId)));
      return true;
    }
    if (method === "Page.frameNavigated" && sessionId && params.frame?.id) {
      const known = this.sessions.get(this.sessionKey(tabId, sessionId));
      if (known !== undefined && !params.frame.parentId) this.noteSession(tabId, sessionId, String(params.frame.url ?? ""));
    }
    if (sessionId && this.refusal(this.sessions.get(this.sessionKey(tabId, sessionId)) ?? "")) return false;
    return !method.startsWith("Network.") || !this.networkHidden(tabId, method, params);
  }
}
