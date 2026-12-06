import { randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SingleFlight } from "../shared/async";
import { readTextIfExists } from "../shared/files";
import { processAlive } from "../shared/paths";
import { PROFILE_CACHE_NAME, PROFILE_MARKER_PREFIX } from "../shared/protocol";
import { isExtensionBrowserName, MAC_APPS, WINDOWS_APPS, windowsInstallPaths } from "../shared/browsers";

const PROFILE_PATTERN = /^[0-9a-f]{32}$/;
const ENTRY_HEAD_BYTES = 1024;
const MAX_CACHE_ENTRIES = 20000;
const RETRY_LOCATE_MS = 1000;
const MAX_PROFILES = 64;

export interface PeerInfo {
  browser: string;
  userDataDir?: string;
  app?: string;
}

export interface ProfileMatch {
  name: string;
  browser: string;
  profileDir?: string;
}

type Entry = { browser: string; name: string; dir?: string; app?: string };

export interface LaunchTarget {
  browser: string;
  app: string;
  args: string[];
  profileDir?: string;
  userDataDir?: string;
}

const MAC_DIRS: Record<string, string> = {
  chrome: "Google/Chrome",
  "chrome-beta": "Google/Chrome Beta",
  "chrome-canary": "Google/Chrome Canary",
  "chrome-for-testing": "Google/Chrome for Testing",
  chromium: "Chromium",
  arc: "Arc/User Data",
  dia: "Dia/User Data",
  brave: "BraveSoftware/Brave-Browser",
  edge: "Microsoft Edge",
  vivaldi: "Vivaldi",
};

const LINUX_DIRS: Record<string, string> = {
  chrome: "google-chrome",
  "chrome-beta": "google-chrome-beta",
  "chrome-canary": "google-chrome-unstable",
  "chrome-for-testing": "google-chrome-for-testing",
  chromium: "chromium",
  brave: "BraveSoftware/Brave-Browser",
  edge: "microsoft-edge",
  vivaldi: "vivaldi",
};

const WINDOWS_DIRS: Record<string, string> = {
  chrome: "Google\\Chrome\\User Data",
  "chrome-beta": "Google\\Chrome Beta\\User Data",
  "chrome-canary": "Google\\Chrome SxS\\User Data",
  "chrome-for-testing": "Google\\Chrome for Testing\\User Data",
  chromium: "Chromium\\User Data",
  brave: "BraveSoftware\\Brave-Browser\\User Data",
  edge: "Microsoft\\Edge\\User Data",
  vivaldi: "Vivaldi\\User Data",
};

export function isProfileId(value: unknown): value is string {
  return typeof value === "string" && PROFILE_PATTERN.test(value);
}

export function defaultUserDataDir(browser: string, platform: NodeJS.Platform = process.platform, home = os.homedir(), env: Record<string, string | undefined> = process.env): string | null {
  if (platform === "darwin") return MAC_DIRS[browser] ? path.posix.join(home, "Library/Application Support", MAC_DIRS[browser]) : null;
  if (platform === "win32") return WINDOWS_DIRS[browser] && env.LOCALAPPDATA ? `${env.LOCALAPPDATA.replace(/[\\/]+$/, "")}\\${WINDOWS_DIRS[browser]}` : null;
  const config = env.XDG_CONFIG_HOME || path.posix.join(home, ".config");
  return LINUX_DIRS[browser] ? path.posix.join(config, LINUX_DIRS[browser]) : null;
}

export function userDataDirFromArgs(args: string): string | undefined {
  return args.match(/--user-data-dir=(.+?)(?= --[a-z]|$)/)?.[1]?.trim() || undefined;
}

export interface LocalState {
  profiles: Record<string, string>;
  lastUsed?: string;
}

export function parseLocalState(text: string): LocalState | null {
  let parsed: { profile?: { info_cache?: Record<string, { name?: unknown }>; last_used?: unknown } };
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const profiles: Record<string, string> = {};
  for (const [dir, info] of Object.entries(parsed?.profile?.info_cache ?? {})) {
    if (dir && !dir.includes("/") && !dir.includes("\\") && dir !== "." && dir !== "..") profiles[dir] = typeof info?.name === "string" ? info.name : "";
  }
  const lastUsed = parsed?.profile?.last_used;
  return { profiles, lastUsed: typeof lastUsed === "string" ? lastUsed : undefined };
}

async function readLocalState(userDataDir: string): Promise<LocalState | null> {
  return parseLocalState(await fs.readFile(path.join(userDataDir, "Local State"), "utf8").catch(() => ""));
}

export function lastUsedProfileDir(userDataDir: string): string | undefined {
  try {
    const lastUsed = parseLocalState(readFileSync(path.join(userDataDir, "Local State"), "utf8"))?.lastUsed;
    return lastUsed ? path.join(userDataDir, lastUsed) : undefined;
  } catch {
    return undefined;
  }
}

async function holdsMarker(file: string, marker: Buffer): Promise<boolean> {
  const handle = await fs.open(file, "r").catch(() => null);
  if (!handle) return false;
  try {
    const head = Buffer.alloc(ENTRY_HEAD_BYTES);
    const { bytesRead } = await handle.read(head, 0, ENTRY_HEAD_BYTES, 0);
    return head.subarray(0, bytesRead).includes(marker);
  } finally {
    await handle.close();
  }
}

async function cacheHoldsMarker(profileDir: string, marker: Buffer): Promise<boolean> {
  const root = path.join(profileDir, "Service Worker", "CacheStorage");
  let checked = 0;
  for (const origin of await fs.readdir(root).catch(() => [] as string[])) {
    const index = await fs.readFile(path.join(root, origin, "index.txt")).catch(() => null);
    if (index && !index.includes(PROFILE_CACHE_NAME)) continue;
    for (const cache of await fs.readdir(path.join(root, origin)).catch(() => [] as string[])) {
      const dir = path.join(root, origin, cache);
      for (const file of await fs.readdir(dir).catch(() => [] as string[])) {
        if (!file.endsWith("_0")) continue;
        if (++checked > MAX_CACHE_ENTRIES) return false;
        if (await holdsMarker(path.join(dir, file), marker)) return true;
      }
    }
  }
  return false;
}

export async function locateProfile(userDataDir: string, profile: string): Promise<string | null> {
  const state = await readLocalState(userDataDir);
  const dirs = state && Object.keys(state.profiles).length
    ? Object.keys(state.profiles)
    : (await fs.readdir(userDataDir).catch(() => [] as string[])).filter((name) => name === "Default" || /^Profile \d+$/.test(name));
  const marker = Buffer.from(`${PROFILE_MARKER_PREFIX}${profile}`);
  for (const dir of dirs) {
    if (await cacheHoldsMarker(path.join(userDataDir, dir), marker)) return path.join(userDataDir, dir);
  }
  return null;
}

export function slugify(label: string): string {
  return label.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

export function profileName(browser: string, label: string, profileCount: number): string | null {
  if (profileCount <= 1) return browser;
  const slug = slugify(label);
  if (!slug) return null;
  const full = `${browser}-${slug}`;
  const wordEnd = full[32] === "-" ? 32 : full.lastIndexOf("-", 32);
  const name = full.length <= 32 ? full : full.slice(0, wordEnd > browser.length ? wordEnd : 32).replace(/-+$/, "");
  return isExtensionBrowserName(name) ? name : null;
}

function numbered(base: string, n: number): string {
  return `${base.slice(0, 31 - String(n).length).replace(/-+$/, "")}-${n}`;
}

export function parseProfiles(text: string): Map<string, Entry> {
  try {
    return profileEntries(JSON.parse(text));
  } catch {
    return new Map();
  }
}

function profileEntries(parsed: unknown): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  if (!parsed || typeof parsed !== "object") return entries;
  for (const [profile, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const { browser, name, dir, app } = (entry ?? {}) as Partial<Entry>;
    if (!isProfileId(profile) || !isExtensionBrowserName(browser) || !isExtensionBrowserName(name)) continue;
    entries.set(profile, {
      browser,
      name,
      ...(typeof dir === "string" && path.isAbsolute(dir) ? { dir } : {}),
      ...(typeof app === "string" && path.isAbsolute(app) ? { app } : {}),
    });
  }
  return entries;
}

export interface ProfileNamesOptions {
  locate?: (userDataDir: string, profile: string) => Promise<string | null>;
  retryMs?: number;
}

export class ProfileNames {
  private loaded: { modified: number | null; entries: Map<string, Entry> } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly locate: (userDataDir: string, profile: string) => Promise<string | null>;
  private readonly retryMs: number;

  constructor(private readonly file: string | null = null, options: ProfileNamesOptions = {}) {
    this.locate = options.locate ?? locateProfile;
    this.retryMs = options.retryMs ?? RETRY_LOCATE_MS;
    this.load = () => this.loads.run("load", () => this.refresh());
  }

  private readonly load: () => Promise<Map<string, Entry>>;
  private readonly loads = new SingleFlight<"load", Map<string, Entry>>();

  async match(profile: string, peer: PeerInfo, chosen?: string): Promise<ProfileMatch> {
    const userDataDir = peer.userDataDir ?? defaultUserDataDir(peer.browser) ?? undefined;
    const known = (await this.load()).get(profile);
    let profileDir = known?.browser === peer.browser && known.dir && userDataDir && path.dirname(known.dir) === userDataDir ? known.dir : undefined;
    if (!profileDir && userDataDir) {
      profileDir = (await this.locate(userDataDir, profile).catch(() => null)) ?? undefined;
      if (!profileDir && this.retryMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.retryMs));
        profileDir = (await this.locate(userDataDir, profile).catch(() => null)) ?? undefined;
      }
    }
    const state = profileDir ? await readLocalState(path.dirname(profileDir)) : null;
    const wanted = chosen ?? (profileDir && state ? profileName(peer.browser, state.profiles[path.basename(profileDir)] ?? "", Object.keys(state.profiles).length) : null);
    const live = profileDir && state ? { userDataDir: path.dirname(profileDir), dirs: Object.keys(state.profiles) } : undefined;
    const name = await this.serialized(() => this.assign(profile, peer.browser, wanted, profileDir, peer.app, live));
    return profileDir ? { name, browser: peer.browser, profileDir } : { name, browser: peer.browser };
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async modifiedAt(): Promise<number | null> {
    if (!this.file) return null;
    try {
      return (await fs.stat(this.file)).mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async refresh(): Promise<Map<string, Entry>> {
    if (!this.file) {
      this.loaded ??= { modified: null, entries: new Map() };
      return this.loaded.entries;
    }
    const modified = await this.modifiedAt();
    if (this.loaded && this.loaded.modified === modified) return this.loaded.entries;
    const text = await readTextIfExists(this.file);
    const entries = text === null ? new Map<string, Entry>() : parseProfiles(text);
    this.loaded = { modified, entries };
    return entries;
  }

  async launchTarget(name: string): Promise<LaunchTarget | null> {
    const entries = Array.from((await this.load()).values());
    const appFor = (browser: string) => entries.find((entry) => entry.browser === browser && entry.app && existsSync(entry.app))?.app ?? installedApp(browser);
    const exact = entries.find((entry) => entry.name === name && entry.dir);
    if (exact?.dir) {
      const app = appFor(exact.browser);
      return app ? { browser: exact.browser, app, args: profileArgs(exact.browser, exact.dir), profileDir: exact.dir, userDataDir: path.dirname(exact.dir) } : null;
    }
    const family = entries.filter((entry) => entry.browser === name);
    if (family.length) {
      const app = appFor(name);
      const userDataDirs = new Set(family.map((entry) => (entry.dir ? path.dirname(entry.dir) : defaultUserDataDir(name))));
      const [userDataDir] = userDataDirs;
      const args = userDataDirs.size === 1 && userDataDir && userDataDir !== defaultUserDataDir(name) ? [`--user-data-dir=${userDataDir}`] : [];
      return app ? { browser: name, app, args, ...(userDataDirs.size === 1 && userDataDir ? { userDataDir } : {}) } : null;
    }
    for (const browser of Object.keys(MAC_DIRS).filter((candidate) => name.startsWith(`${candidate}-`)).sort((a, b) => b.length - a.length)) {
      const userDataDir = defaultUserDataDir(browser);
      const state = userDataDir ? await readLocalState(userDataDir) : null;
      if (!userDataDir || !state) continue;
      const count = Object.keys(state.profiles).length;
      const dir = Object.keys(state.profiles).find((candidate) => profileName(browser, state.profiles[candidate], count) === name);
      const app = dir ? appFor(browser) : undefined;
      if (dir && app) return { browser, app, args: profileArgs(browser, path.join(userDataDir, dir)), profileDir: path.join(userDataDir, dir), userDataDir };
    }
    return null;
  }

  private async assign(profile: string, browser: string, wanted: string | null, dir: string | undefined, app: string | undefined, live?: { userDataDir: string; dirs: string[] }): Promise<string> {
    const entries = await this.load();
    let pruned = false;
    for (const [id, entry] of entries) {
      if (id === profile || !entry.dir) continue;
      const gone = (live && path.dirname(entry.dir) === live.userDataDir && !live.dirs.includes(path.basename(entry.dir))) || !existsSync(entry.dir);
      if (entry.dir === dir || gone) pruned = entries.delete(id) || pruned;
    }
    const known = entries.get(profile);
    const taken = new Set(Array.from(entries.entries()).filter(([id]) => id !== profile).map(([, entry]) => entry.name));
    let name = wanted ?? (known?.browser === browser ? known.name : browser);
    const base = name;
    for (let n = 2; taken.has(name); n++) name = numbered(base, n);
    const entry: Entry = { browser, name, ...(dir ? { dir } : {}), ...(app ?? known?.app ? { app: app ?? known?.app } : {}) };
    const changed = pruned || !known || known.name !== entry.name || known.dir !== entry.dir || known.browser !== browser || known.app !== entry.app || Array.from(entries.keys()).at(-1) !== profile;
    entries.delete(profile);
    entries.set(profile, entry);
    for (const id of entries.keys()) {
      if (entries.size <= MAX_PROFILES) break;
      entries.delete(id);
    }
    if (changed) await this.save(entries);
    return name;
  }

  private async save(entries: Map<string, Entry>): Promise<void> {
    if (!this.file) return;
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temp, this.file);
    this.loaded = { modified: await this.modifiedAt().catch(() => null), entries };
  }
}

function profileArgs(browser: string, profileDir: string): string[] {
  const userDataDir = path.dirname(profileDir);
  const args = [`--profile-directory=${path.basename(profileDir)}`];
  if (userDataDir !== defaultUserDataDir(browser)) args.push(`--user-data-dir=${userDataDir}`);
  return args;
}

function installedApp(browser: string): string | undefined {
  if (process.platform === "darwin") return MAC_APPS.find(([name, app]) => name === browser && existsSync(app))?.[1];
  if (process.platform !== "win32") return undefined;
  const parts = WINDOWS_APPS.find(([name]) => name === browser)?.[1];
  return parts ? windowsInstallPaths(process.env, parts).find((candidate) => existsSync(candidate)) : undefined;
}

export function openBrowser(target: LaunchTarget): Promise<boolean> {
  return new Promise((resolve) => {
    if (process.platform === "darwin" && target.app.endsWith(".app")) {
      execFile("open", ["-na", target.app, "--args", ...target.args], { timeout: 10000 }, (error) => resolve(!error));
      return;
    }
    const child = spawn(target.app, target.args, { stdio: "ignore", detached: true });
    child.once("spawn", () => {
      child.unref();
      resolve(true);
    }).once("error", () => resolve(false));
  });
}

function lsofHolds(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("lsof", ["-t", file], { timeout: 3000 }, (_error, stdout) => resolve(String(stdout ?? "").trim() !== ""));
  });
}

export async function profileOpen(target: LaunchTarget, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform === "win32") return false;
  if (target.profileDir) return lsofHolds(path.join(target.profileDir, "History"));
  const userDataDir = target.userDataDir ?? defaultUserDataDir(target.browser, platform);
  if (!userDataDir) return false;
  const lock = await fs.readlink(path.join(userDataDir, "SingletonLock")).catch(() => "");
  const pid = Number(lock.split("-").pop());
  return Number.isInteger(pid) && pid > 0 && processAlive(pid);
}
