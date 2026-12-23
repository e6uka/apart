export const GRANT_MS = 60 * 60 * 1000;
export const LOCALHOST = "localhost";

export const DEFAULT_LOCKED_SITES: readonly string[] = [
  "mail.google.com", "myaccount.google.com", "passwords.google.com",
  "outlook.live.com", "outlook.office.com", "outlook.office365.com", "account.microsoft.com",
  "mail.yahoo.com", "mail.proton.me", "mail.zoho.com", "app.fastmail.com", "icloud.com",
  "github.com", "gitlab.com", "bitbucket.org",
  "console.aws.amazon.com", "signin.aws.amazon.com", "console.cloud.google.com", "portal.azure.com", "dash.cloudflare.com",
  "vault.bitwarden.com", "my.1password.com", "lastpass.com",
  "paypal.com", "wise.com", "revolut.com", "dashboard.stripe.com", "dashboard.paystack.com", "dashboard.flutterwave.com",
  "chase.com", "bankofamerica.com", "wellsfargo.com", "citi.com", "capitalone.com",
  "hsbc.co.uk", "barclays.co.uk", "lloydsbank.co.uk", "natwest.com", "monzo.com", "starlingbank.com",
  "gtbank.com", "zenithbank.com", "accessbankplc.com", "firstbanknigeria.com", "ubagroup.com", "kuda.com",
];

export interface SitePolicy {
  locked: string[];
  allowed: string[] | null;
}

export type SiteGrants = Record<string, number>;

export interface SiteRefusal {
  reason: "locked" | "not-allowed" | "extension-page";
  site: string;
}

export function defaultPolicy(): SitePolicy {
  return { locked: [...DEFAULT_LOCKED_SITES], allowed: null };
}

const HOST_PATTERN = /^(?:\[[0-9a-f:.]+\]|(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,62})(?:\.[a-z0-9_](?:[a-z0-9_-]{0,62}))*)$/;

export function normalizeSite(raw: string): string | null {
  const text = raw.trim().replace(/^\*\./, "");
  if (!text || /\s/.test(text)) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    if (!/^https?:$/.test(url.protocol)) return null;
    const host = url.hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
    if (host === "127.0.0.1" || host === "[::1]") return LOCALHOST;
    return HOST_PATTERN.test(host) && (host.includes(".") || host === LOCALHOST || host.startsWith("[")) ? host : null;
  } catch {
    return null;
  }
}

export function parseSites(text: string): { sites: string[]; invalid: string[] } {
  const sites = new Set<string>();
  const invalid: string[] = [];
  for (const entry of text.split(/[\s,]+/).filter(Boolean)) {
    const site = normalizeSite(entry);
    if (site) sites.add(site);
    else invalid.push(entry);
  }
  return { sites: [...sites], invalid };
}

function cleanSites(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((item) => (typeof item === "string" ? normalizeSite(item) : null)).filter((item): item is string => item !== null);
}

export function readPolicy(value: unknown): SitePolicy {
  const raw = (value ?? {}) as Partial<SitePolicy>;
  return { locked: cleanSites(raw.locked) ?? [...DEFAULT_LOCKED_SITES], allowed: cleanSites(raw.allowed) };
}

export function readGrants(value: unknown): SiteGrants {
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
}

export function siteMatches(host: string, site: string): boolean {
  if (site === LOCALHOST && (host === "127.0.0.1" || host === "[::1]")) return true;
  return host === site || host.endsWith(`.${site}`);
}

function matchingSite(host: string, sites: readonly string[]): string | null {
  return sites.filter((site) => siteMatches(host, site)).sort((a, b) => b.length - a.length)[0] ?? null;
}

function innerUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return /^(?:blob|view-source|filesystem):$/.test(url.protocol) ? innerUrl(raw.slice(url.protocol.length)) : url;
  } catch {
    return null;
  }
}

export function hostOf(raw: string): string | null {
  const url = innerUrl(raw);
  return url && /^(?:https?|wss?):$/.test(url.protocol) ? url.hostname.toLowerCase().replace(/\.+$/, "") : null;
}

export function lockedSite(host: string, policy: SitePolicy, grants: SiteGrants, now: number): string | null {
  const site = matchingSite(host, policy.locked);
  if (!site) return null;
  const until = grants[site];
  return typeof until === "number" && until > now && until <= now + GRANT_MS ? null : site;
}

export function refuseHost(host: string, policy: SitePolicy, grants: SiteGrants, now: number): SiteRefusal | null {
  if (policy.allowed && !matchingSite(host, policy.allowed)) return { reason: "not-allowed", site: host };
  const site = lockedSite(host, policy, grants, now);
  return site ? { reason: "locked", site } : null;
}

const INERT_SCHEME = /^(?:about|data|javascript|blob|chrome-error):/i;

export function refuseUrl(raw: string, policy: SitePolicy, grants: SiteGrants, now: number, extensionId: string): SiteRefusal | null {
  const host = hostOf(raw);
  if (host) return refuseHost(host, policy, grants, now);
  const url = innerUrl(raw);
  if (url?.protocol === "chrome-extension:" && url.host === extensionId) return { reason: "extension-page", site: "apart" };
  if (!policy.allowed || !raw || INERT_SCHEME.test(raw)) return null;
  return { reason: "not-allowed", site: url?.protocol === "file:" ? "Files on this computer" : raw.slice(0, 80) };
}

function sitePattern(sites: readonly string[], before: string, after: string): string {
  const names = sites.flatMap((site) => (site === LOCALHOST ? [site, "127.0.0.1", "[::1]"] : [site]));
  return `/${before}(${names.map((name) => name.replace(/[.[\]\\/]/g, "\\$&")).join("|")})\\.*${after}$/i`;
}

export function initScriptGuard(policy: SitePolicy, grants: SiteGrants, now: number): string {
  const locked = policy.locked.filter((site) => lockedSite(site === LOCALHOST ? "localhost" : site, { locked: [site], allowed: null }, grants, now));
  const conditions: string[] = [];
  const host = (sites: readonly string[]) => sitePattern(sites, "(^|\\.)", "");
  const origin = (sites: readonly string[]) => sitePattern(sites, "^[a-z]+:\\/\\/([^\\/]*\\.)?", "(:\\d+)?");
  const ancestors = (test: string) => `[].some.call(location.ancestorOrigins||[],o=>${test})`;
  if (locked.length) conditions.push(`${host(locked)}.test(location.hostname)`, ancestors(`${origin(locked)}.test(o)`));
  if (policy.allowed) {
    const { allowed } = policy;
    conditions.push(`location.hostname!==""${allowed.length ? `&&!${host(allowed)}.test(location.hostname)` : ""}`);
    conditions.push(ancestors(`o!=="null"${allowed.length ? `&&!${origin(allowed)}.test(o)` : ""}`));
  }
  return conditions.length ? `if(${conditions.map((condition) => `(${condition})`).join("||")})throw"apart: this site is not open to scripts";\n` : "";
}

export function guardInitScript(source: string, policy: SitePolicy, grants: SiteGrants, now: number): string {
  const guard = initScriptGuard(policy, grants, now);
  return guard && /^\s*(["'])use strict\1/.test(source) ? `"use strict";${guard}${source}` : `${guard}${source}`;
}

export function refusalText(refusal: SiteRefusal, browser: string): string {
  if (refusal.reason === "extension-page") return "Scripts cannot open or control apart's own pages.";
  if (refusal.reason === "not-allowed") return `${refusal.site} is not one of the sites scripts may use in ${browser}. Add it under Site access in the apart extension's Settings, or use another browser.`;
  return `${refusal.site} is locked in ${browser}. Ask the person using this computer to click the apart icon in ${browser}'s toolbar and choose "Allow for 1 hour" next to ${refusal.site}, then run the script again. Sites are locked and unlocked under Site access in the extension's Settings.`;
}
