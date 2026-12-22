const OPEN_DOMAINS = new Set([
  "Accessibility", "Animation", "Audits", "CSS", "Console", "DOM", "DOMDebugger", "DOMSnapshot", "DOMStorage", "Debugger", "Emulation",
  "HeapProfiler", "IO", "IndexedDB", "Input", "LayerTree", "Log", "Media", "Network", "Overlay", "Page", "Performance", "PerformanceTimeline",
  "Profiler", "Runtime", "WebAudio",
]);

const OPEN_METHODS = new Set(["Target.setAutoAttach", "Target.getTargetInfo", "Browser.getVersion", "Security.enable", "Security.disable", "Storage.getUsageAndQuota", "Storage.clearDataForOrigin"]);

const CLOSED_METHODS = new Set([
  "Network.getAllCookies", "Network.clearBrowserCookies", "Network.loadNetworkResource", "Network.setRequestInterception", "Network.continueInterceptedRequest",
  "Network.getResponseBodyForInterception", "Network.takeResponseBodyForInterceptionAsStream", "Page.addScriptToEvaluateOnLoad", "Page.captureSnapshot", "Page.disable", "Page.getCookies",
]);

const COOKIE_WRITES = new Set(["Network.setCookie", "Network.setCookies", "Network.deleteCookies"]);

type Params = Record<string, unknown>;

export function refuseCommand(method: string, params: Params): string | null {
  const domain = method.split(".")[0];
  if (CLOSED_METHODS.has(method) || (!OPEN_DOMAINS.has(domain) && !OPEN_METHODS.has(method))) {
    return `${method} can reach beyond this tab's site, so apart does not allow it in your browser. Use --headless for it.`;
  }
  if (method === "Target.getTargetInfo" && params.targetId !== undefined) return "Target.getTargetInfo works only for the tab itself in your browser.";
  if (method === "Page.createIsolatedWorld" && (params.grantUniveralAccess || params.grantUniversalAccess)) return "Page.createIsolatedWorld cannot ask for access to other sites in your browser.";
  if (method === "Page.reload" && params.scriptToEvaluateOnLoad) return "Page.reload cannot carry a script in your browser. Use installPageScript instead.";
  if (method === "Debugger.setBreakpointByUrl" && params.condition) return "Debugger.setBreakpointByUrl cannot carry a condition in your browser.";
  return null;
}

function strings(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string" && item !== "");
}

function asUrl(domain: string): string {
  return `https://${domain.replace(/^\./, "")}/`;
}

export function commandUrls(method: string, params: Params): string[] {
  const storage = (params.storageId ?? {}) as Params;
  const found = [
    ...(method === "Page.navigate" || method === "Network.getCookies" ? [...strings(params.url), ...strings(params.urls)] : []),
    ...strings(params.origin), ...strings(params.securityOrigin), ...strings(params.storageKey),
    ...strings(storage.securityOrigin), ...strings(storage.storageKey),
  ];
  if (COOKIE_WRITES.has(method)) {
    for (const cookie of [params, ...(Array.isArray(params.cookies) ? params.cookies as Params[] : [])]) found.push(...strings(cookie?.url), ...strings(cookie?.domain).map(asUrl));
  }
  return found;
}
