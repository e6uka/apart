import alertIcon from "lucide-static/icons/circle-alert.svg";
import arrowLeftIcon from "lucide-static/icons/arrow-left.svg";
import checkCircleIcon from "lucide-static/icons/circle-check.svg";
import checkIcon from "lucide-static/icons/check.svg";
import chevronLeftIcon from "lucide-static/icons/chevron-left.svg";
import chevronRightIcon from "lucide-static/icons/chevron-right.svg";
import copyIcon from "lucide-static/icons/copy.svg";
import historyIcon from "lucide-static/icons/history.svg";
import loaderIcon from "lucide-static/icons/loader-circle.svg";
import refreshIcon from "lucide-static/icons/refresh-cw.svg";
import searchIcon from "lucide-static/icons/search.svg";
import settingsIcon from "lucide-static/icons/settings.svg";
import slidersIcon from "lucide-static/icons/sliders-horizontal.svg";
import trashIcon from "lucide-static/icons/trash-2.svg";
import xIcon from "lucide-static/icons/x.svg";
import { browserLabel, isBrowserName } from "../../shared/browsers";
import { compareVersions, isReleaseVersion } from "../../shared/version";
import type { DaemonInfo, RunBrowser, RunRecord, RunStarted } from "../../shared/protocol";

const ICONS = {
  alert: alertIcon,
  arrowLeft: arrowLeftIcon,
  checkCircle: checkCircleIcon,
  check: checkIcon,
  chevronLeft: chevronLeftIcon,
  chevronRight: chevronRightIcon,
  copy: copyIcon,
  history: historyIcon,
  loader: loaderIcon,
  refresh: refreshIcon,
  search: searchIcon,
  settings: settingsIcon,
  sliders: slidersIcon,
  trash: trashIcon,
  x: xIcon,
};

export type IconName = keyof typeof ICONS;

export function icon(name: IconName): string {
  return ICONS[name]
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/class="[^"]*"/, 'class="icon" aria-hidden="true" focusable="false"')
    .replace(/\s+/g, " ")
    .trim();
}

export type ConnectionState = "loading" | "connected" | "running" | "disconnected" | "rejected" | "replaced";

export interface ExtensionState {
  status: { state: string; detail?: string; at?: number } | null;
  daemon: DaemonInfo | null;
  current: RunStarted | null;
  runs: RunRecord[];
  port: number | null;
  defaultBrowser: RunBrowser | null;
  browser: string | null;
  browsers: string[] | null;
  families: string[] | null;
  browserName: string | null;
  keepTabs: boolean | null;
  overlay: boolean | null;
  latestVersion: string | null;
  nativeLink: boolean;
}

export async function readState(): Promise<ExtensionState> {
  const stored = await chrome.storage.local.get(["status", "daemon", "current", "runs", "port", "defaultBrowser", "keepTabs", "overlay", "browser", "browsers", "families", "browserName", "latestVersion", "nativeLink"]);
  return {
    status: (stored.status as ExtensionState["status"]) ?? null,
    daemon: (stored.daemon as DaemonInfo) ?? null,
    current: (stored.current as RunStarted) ?? null,
    runs: Array.isArray(stored.runs) ? (stored.runs as RunRecord[]) : [],
    port: typeof stored.port === "number" ? stored.port : null,
    defaultBrowser: isBrowserName(stored.defaultBrowser) ? stored.defaultBrowser : null,
    browser: isBrowserName(stored.browser) ? stored.browser : null,
    browsers: Array.isArray(stored.browsers) ? (stored.browsers as unknown[]).filter(isBrowserName) : null,
    families: Array.isArray(stored.families) ? (stored.families as unknown[]).filter(isBrowserName) : null,
    browserName: isBrowserName(stored.browserName) ? stored.browserName : null,
    keepTabs: typeof stored.keepTabs === "boolean" ? stored.keepTabs : null,
    overlay: typeof stored.overlay === "boolean" ? stored.overlay : null,
    latestVersion: isReleaseVersion(stored.latestVersion) ? stored.latestVersion : null,
    nativeLink: stored.nativeLink === true,
  };
}

export function connectionState(state: ExtensionState): ConnectionState {
  switch (state.status?.state) {
    case "connected": return state.current ? "running" : "connected";
    case "rejected": return "rejected";
    case "replaced": return "replaced";
    default: return "disconnected";
  }
}

export function onStateChange(listener: () => void): void {
  chrome.storage.onChanged.addListener((_changes, area) => {
    if (area === "local") listener();
  });
}

const RELATIVE = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const ABSOLUTE = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

export function relativeTime(at: number, now = Date.now()): string {
  const seconds = Math.round((at - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return "just now";
  if (abs < 3600) return RELATIVE.format(Math.round(seconds / 60), "minute");
  if (abs < 86400) return RELATIVE.format(Math.round(seconds / 3600), "hour");
  return RELATIVE.format(Math.round(seconds / 86400), "day");
}

export function absoluteTime(at: number): string {
  return ABSOLUTE.format(new Date(at));
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60000);
  return `${minutes} min ${Math.round((ms % 60000) / 1000)} s`;
}

export function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.host.replace(/^www\./, "");
    return parsed.pathname && parsed.pathname !== "/" ? `${host}${parsed.pathname}` : host;
  } catch {
    return url;
  }
}

export function runTitle(run: RunRecord): string {
  if (run.urls.length === 0) return "No pages opened";
  const first = displayUrl(run.urls[0]);
  return run.urls.length > 1 ? `${first} and ${run.urls.length - 1} more` : first;
}

export function runBrowser(run: RunRecord): RunBrowser {
  return isBrowserName(run.browser) ? run.browser : "chrome";
}

export { browserLabel };

export function resultLabel(run: RunRecord): string {
  return run.ok ? "Done" : "Failed";
}

export function resultBadge(run: RunRecord): string {
  return `<span class="result ${run.ok ? "ok" : "failed"}">${icon(run.ok ? "checkCircle" : "alert")}${resultLabel(run)}</span>`;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

const COPY: Record<ConnectionState, { tab: string; title: string; body: string }> = {
  loading: { tab: "Checking", title: "Checking the connection", body: "One moment." },
  connected: { tab: "Connected", title: "Ready", body: "Your terminal can use this browser. Tabs apart opens go in the pink apart group." },
  running: { tab: "Working", title: "Running a script", body: "Tabs it opens appear in the pink apart group and stay open for the next run." },
  disconnected: { tab: "Offline", title: "Not connected", body: "This extension works with the apart command line tool. New here? Install it in your terminal and run setup. Already installed? Run doctor." },
  rejected: { tab: "Refused", title: "Connection refused", body: "The daemon did not accept this extension. Update apart in your terminal so the two match, then check again." },
  replaced: { tab: "Elsewhere", title: "Name taken elsewhere", body: "Another browser or profile connected with this same name and took over. Give this one a different name below to use both, or check again to take it back here." },
};

interface StatusCardView {
  kind: ConnectionState | null;
  checking: boolean;
  hint: string;
}

const statusViews = new WeakMap<HTMLElement, StatusCardView>();

function statusView(root: HTMLElement): StatusCardView {
  let view = statusViews.get(root);
  if (!view) {
    view = { kind: null, checking: false, hint: "" };
    statusViews.set(root, view);
  }
  return view;
}

export function setBusy(button: HTMLButtonElement | null | undefined, busy: boolean): void {
  if (!button) return;
  button.disabled = busy;
  if (busy) button.setAttribute("aria-busy", "true");
  else button.removeAttribute("aria-busy");
}

function applyStatusView(root: HTMLElement): void {
  const view = statusView(root);
  setBusy(root.querySelector<HTMLButtonElement>("[data-action=connect]"), view.checking);
  const hint = root.querySelector<HTMLElement>(".status-hint");
  if (hint && view.hint) hint.textContent = view.hint;
}

export function renderStatusCard(root: HTMLElement, state: ExtensionState, options: { compact?: boolean } = {}): void {
  const view = statusView(root);
  const kind: ConnectionState = state.status === null && state.daemon === null && view.kind === null ? "loading" : connectionState(state);
  const previous = view.kind ?? undefined;
  if (previous !== kind) view.hint = "";
  view.kind = kind;
  const copy = kind === "running" && state.keepTabs === false
    ? { ...COPY.running, body: "Tabs it opens appear in the pink apart group and close when it finishes." }
    : kind === "disconnected" && state.nativeLink
      ? { ...COPY.disconnected, body: `The private connection is on. ${escapeHtml(state.status?.detail ?? "")}` }
      : COPY[kind];
  root.dataset.state = kind;
  root.classList.toggle("settled", previous !== undefined && previous !== kind && (kind === "connected" || kind === "running"));
  const tabIcon = kind === "running" ? icon("loader") : kind === "connected" ? icon("check") : kind === "loading" ? "" : icon("alert");
  const port = state.daemon?.port ?? state.port ?? 27170;
  let extra = "";
  if (kind === "connected" || kind === "running") {
    const facts = [`<dt>Daemon</dt><dd>${escapeHtml(state.daemon?.version ?? "unknown")}</dd>`, state.nativeLink ? "<dt>Connection</dt><dd>private</dd>" : `<dt>Port</dt><dd>${port}</dd>`];
    if (state.browser) facts.unshift(`<dt>Name</dt><dd>${escapeHtml(state.browser)}</dd>`);
    if (kind === "running" && state.current) facts.unshift(`<dt>Started</dt><dd>${escapeHtml(relativeTime(state.current.startedAt))}</dd>`);
    if (!options.compact) facts.push(`<dt>Extension</dt><dd>${escapeHtml(chrome.runtime.getManifest().version)}</dd>`);
    extra = `<dl class="status-facts">${facts.join("")}</dl>${updateNotice(state)}`;
  } else if (kind !== "loading") {
    const commands = kind === "rejected"
      ? ["npm install -g apart-browser@latest && apart daemon restart"]
      : ["npm install -g apart-browser && apart setup", port === 27170 ? "apart doctor" : `apart daemon start --port ${port}`];
    extra = `
      ${commands.map(copyCommand).join("")}
      <div class="status-actions"><button class="button primary" type="button" data-action="connect">${icon("refresh")}<span>Check now</span></button></div>
      <p class="status-hint" role="status" aria-live="polite">It keeps checking on its own.</p>`;
  }
  root.innerHTML = `
    <span class="status-tab">${tabIcon}${copy.tab}</span>
    <h2 class="status-title">${copy.title}</h2>
    <p class="status-body">${copy.body}</p>
    ${extra}`;
  applyStatusView(root);
}

function copyCommand(command: string): string {
  return `<div class="command"><code>${escapeHtml(command)}</code><button class="button ghost" type="button" data-copy="${escapeHtml(command)}">${icon("copy")}<span>Copy</span></button></div>`;
}

function updateNotice(state: ExtensionState): string {
  const current = state.daemon?.version;
  const latest = state.latestVersion;
  if (!latest || !isReleaseVersion(current) || compareVersions(latest, current) <= 0) return "";
  return `
    <div class="update-notice">
      <p><strong>apart ${escapeHtml(latest)} is out.</strong> Your terminal has ${escapeHtml(current)}. Run this to update it:</p>
      ${copyCommand("apart update")}
    </div>`;
}

export function bindStatusActions(root: HTMLElement): void {
  root.addEventListener("click", async (event) => {
    const target = (event.target as HTMLElement).closest("button");
    if (!target) return;
    if (target.dataset.copy) {
      const label = target.querySelector("span");
      try {
        await navigator.clipboard.writeText(target.dataset.copy);
        if (label) label.textContent = "Copied";
      } catch {
        if (label) label.textContent = "Select and copy";
      }
      setTimeout(() => { if (label) label.textContent = "Copy"; }, 1600);
      return;
    }
    if (target.dataset.action === "connect") {
      const view = statusView(root);
      if (view.checking) return;
      view.checking = true;
      view.hint = "Checking…";
      applyStatusView(root);
      try {
        await chrome.runtime.sendMessage({ type: "apart:connect" });
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const state = await readState();
        view.hint = connectionState(state) === "disconnected" ? "Still not reachable. Is apart running in your terminal?" : "";
      } catch {
        view.hint = "Could not reach the extension's background page. Reload the extension and try again.";
      } finally {
        view.checking = false;
        applyStatusView(root);
      }
    }
  });
}

export type SettingPhase = "idle" | "saving" | "confirming" | "ok" | "error";

export interface SettingConfig {
  message: HTMLElement;
  field?: HTMLInputElement;
  button?: HTMLButtonElement;
  confirmMs?: number;
  timeoutText: string;
  onTimeout?: () => void;
}

export interface Setting {
  phase: () => SettingPhase;
  busy: () => boolean;
  rest: (text: string) => void;
  saving: (text?: string) => void;
  confirming: (text?: string) => void;
  ok: (text: string) => void;
  error: (text: string) => void;
  invalid: (text: string, more?: number) => void;
}

export function errorText(prefix: string, error: unknown): string {
  return `${prefix}: ${error instanceof Error ? error.message : String(error)}`;
}

export function createSetting(config: SettingConfig): Setting {
  const { message, field, button } = config;
  let phase: SettingPhase = "idle";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detail: HTMLElement | null = null;
  const label = field ? field.closest("form")?.querySelector<HTMLElement>(`label[for="${field.id}"]`) ?? null : null;
  message.setAttribute("role", "alert");
  message.removeAttribute("aria-live");

  const markValid = () => {
    field?.removeAttribute("aria-invalid");
    field?.removeAttribute("aria-describedby");
    label?.classList.remove("invalid");
    detail?.remove();
    detail = null;
  };

  const show = (next: SettingPhase, text: string) => {
    clearTimeout(timer);
    timer = undefined;
    phase = next;
    message.className = next === "ok" || next === "error" ? `message ${next}` : "message";
    message.textContent = text;
    setBusy(button, next === "saving" || next === "confirming");
    markValid();
  };

  return {
    phase: () => phase,
    busy: () => phase === "saving" || phase === "confirming",
    rest(text) {
      if (phase === "saving" || phase === "confirming") return;
      if ((phase === "ok" || phase === "error") && text === "") return;
      show("idle", text);
    },
    saving: (text = "Saving…") => show("saving", text),
    confirming(text = "Saving…") {
      show("confirming", text);
      timer = setTimeout(() => {
        if (phase !== "confirming") return;
        show("error", config.timeoutText);
        config.onTimeout?.();
      }, config.confirmMs ?? 5000);
    },
    ok: (text) => show("ok", text),
    error: (text) => show("error", text),
    invalid(text, more = 0) {
      show("error", more > 0 ? `${text} ${more} more field${more === 1 ? "" : "s"} need${more === 1 ? "s" : ""} fixing.` : text);
      if (!field) return;
      detail ??= Object.assign(document.createElement("span"), { className: "visually-hidden", id: `${field.id}-error` });
      detail.textContent = text;
      field.after(detail);
      field.setAttribute("aria-invalid", "true");
      field.setAttribute("aria-describedby", detail.id);
      label?.classList.add("invalid");
      field.focus();
    },
  };
}

export function openExtensionPage(path: string): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(path) });
}
