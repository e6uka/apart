import { mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { ExtensionBridge } from "../src/daemon/bridge";
import { defaultUserDataDir, locateProfile, parseLocalState, parseProfiles, profileName, ProfileNames, profileOpen, userDataDirFromArgs } from "../src/daemon/profiles";
import { EXTENSION_ORIGIN, PROFILE_CACHE_NAME, PROFILE_MARKER_PREFIX, PROTOCOL_VERSION } from "../src/shared/protocol";

const WORK = "a".repeat(32);
const HOME = "b".repeat(32);
const SPARE = "c".repeat(32);

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function userData(profiles: Record<string, string>, lastUsed = "Default"): string {
  const dir = tempDir("apart-user-data-");
  const infoCache = Object.fromEntries(Object.entries(profiles).map(([folder, name]) => [folder, { name }]));
  writeFileSync(path.join(dir, "Local State"), JSON.stringify({ profile: { info_cache: infoCache, last_used: lastUsed } }));
  for (const folder of Object.keys(profiles)) mkdirSync(path.join(dir, folder));
  return dir;
}

function mark(userDataDir: string, folder: string, profile: string, cacheName = PROFILE_CACHE_NAME): void {
  const origin = path.join(userDataDir, folder, "Service Worker", "CacheStorage", "0144b5da");
  const cache = path.join(origin, "aa22c3c4");
  mkdirSync(cache, { recursive: true });
  writeFileSync(path.join(origin, "index.txt"), `$aa22c3c4\n${cacheName}`);
  writeFileSync(path.join(cache, "0123456789abcdef_0"), "noise");
  const key = Buffer.from(`${PROFILE_MARKER_PREFIX}${profile}`);
  const header = Buffer.alloc(24);
  header.writeUInt32LE(key.length, 12);
  writeFileSync(path.join(cache, `${profile.slice(0, 16)}_0`), Buffer.concat([header, key, Buffer.alloc(64)]));
}

function setName(userDataDir: string, folder: string, name: string): void {
  const file = path.join(userDataDir, "Local State");
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.profile.info_cache[folder].name = name;
  writeFileSync(file, JSON.stringify(state));
}

describe("profile names", () => {
  it("names profiles after their name in the browser", () => {
    expect(profileName("chrome", "Work", 2)).toBe("chrome-work");
    expect(profileName("chrome", "Café Ébène", 3)).toBe("chrome-cafe-ebene");
    expect(profileName("chrome", "Person 1", 2)).toBe("chrome-person-1");
    expect(profileName("chrome", "Work", 1)).toBe("chrome");
    expect(profileName("chrome", "🙂", 2)).toBeNull();
    expect(profileName("chrome-for-testing", "A very long profile name indeed", 2)).toBe("chrome-for-testing-a-very-long");
    expect(profileName("chrome", "x".repeat(40), 2)).toBe(`chrome-${"x".repeat(25)}`);
  });

  it("reads the browser's profile list and which it used last", () => {
    expect(parseLocalState(JSON.stringify({ profile: { info_cache: { Default: { name: "Work" }, "Profile 1": { name: "Home" }, "../x": { name: "Bad" } }, last_used: "Profile 1" } }))).toEqual({ profiles: { Default: "Work", "Profile 1": "Home" }, lastUsed: "Profile 1" });
    expect(parseLocalState("nope")).toBeNull();
  });

  it("finds the user data folder on the command line and in the usual places", () => {
    expect(userDataDirFromArgs("/x/Browser Helper --type=utility --user-data-dir=/Users/me/Library/Application Support/Dia/User Data --standard-schemes")).toBe("/Users/me/Library/Application Support/Dia/User Data");
    expect(userDataDirFromArgs("/x/chrome --type=utility")).toBeUndefined();
    expect(defaultUserDataDir("chrome", "darwin", "/Users/me")).toBe("/Users/me/Library/Application Support/Google/Chrome");
    expect(defaultUserDataDir("edge", "linux", "/home/me", {})).toBe("/home/me/.config/microsoft-edge");
    expect(defaultUserDataDir("chrome", "win32", "C:\\Users\\me", { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" })).toBe("C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data");
    expect(defaultUserDataDir("dia", "win32", "C:\\Users\\me", { LOCALAPPDATA: "C:\\x" })).toBeNull();
  });

  it("finds which profile folder holds an extension's marker", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home" });
    mark(dir, "Profile 1", HOME);
    expect(await locateProfile(dir, HOME)).toBe(path.join(dir, "Profile 1"));
    expect(await locateProfile(dir, WORK)).toBeNull();
  });

  it("looks only in apart's own cache, not in sites' caches", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home" });
    mark(dir, "Default", WORK, "someSiteCache");
    expect(await locateProfile(dir, WORK)).toBeNull();
  });

  it("forgets profiles deleted from the browser, so a new one can take the name", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home", "Profile 2": "Spare" });
    mark(dir, "Default", WORK);
    mark(dir, "Profile 2", SPARE);
    const names = new ProfileNames(null, { retryMs: 0 });
    await names.match(WORK, { browser: "chrome", userDataDir: dir });
    const state = JSON.parse(readFileSync(path.join(dir, "Local State"), "utf8"));
    delete state.profile.info_cache.Default;
    state.profile.info_cache["Profile 2"].name = "Work";
    writeFileSync(path.join(dir, "Local State"), JSON.stringify(state));
    expect((await names.match(SPARE, { browser: "chrome", userDataDir: dir })).name).toBe("chrome-work");
  });

  it("names each connecting profile after its browser profile, following renames", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home" });
    mark(dir, "Default", WORK);
    mark(dir, "Profile 1", HOME);
    const names = new ProfileNames(null, { retryMs: 0 });
    expect((await names.match(WORK, { browser: "chrome", userDataDir: dir })).name).toBe("chrome-work");
    expect(await names.match(HOME, { browser: "chrome", userDataDir: dir })).toEqual({ name: "chrome-home", browser: "chrome", profileDir: path.join(dir, "Profile 1") });
    setName(dir, "Profile 1", "Family");
    expect((await names.match(HOME, { browser: "chrome", userDataDir: dir })).name).toBe("chrome-family");
  });

  it("calls a browser with one profile by the browser's name", async () => {
    const dir = userData({ Default: "Person 1" });
    mark(dir, "Default", WORK);
    expect((await new ProfileNames(null, { retryMs: 0 }).match(WORK, { browser: "dia", userDataDir: dir })).name).toBe("dia");
  });

  it("numbers profiles it cannot find and keeps those numbers", async () => {
    const names = new ProfileNames(null, { retryMs: 0, locate: async () => null });
    expect((await names.match(WORK, { browser: "chrome" })).name).toBe("chrome");
    expect((await names.match(HOME, { browser: "chrome" })).name).toBe("chrome-2");
    expect((await names.match(WORK, { browser: "chrome" })).name).toBe("chrome");
    const given = await Promise.all([SPARE, "d".repeat(32)].map((profile) => names.match(profile, { browser: "chrome" })));
    expect(new Set(given.map((item) => item.name)).size).toBe(2);
  });

  it("gives a reinstalled extension its profile's name back", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home" });
    mark(dir, "Default", WORK);
    const names = new ProfileNames(null, { retryMs: 0 });
    await names.match(WORK, { browser: "chrome", userDataDir: dir });
    mark(dir, "Default", SPARE);
    expect((await names.match(SPARE, { browser: "chrome", userDataDir: dir })).name).toBe("chrome-work");
  });

  it("keeps names and folders across daemon restarts, and ignores a damaged file", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home" });
    mark(dir, "Profile 1", HOME);
    const file = path.join(tempDir("apart-profiles-"), "profiles.json");
    await new ProfileNames(file, { retryMs: 0 }).match(HOME, { browser: "chrome", userDataDir: dir, app: "/Applications/Google Chrome.app" });
    expect(parseProfiles(readFileSync(file, "utf8")).get(HOME)).toEqual({ browser: "chrome", name: "chrome-home", dir: path.join(dir, "Profile 1"), app: "/Applications/Google Chrome.app" });
    let searched = false;
    const restarted = new ProfileNames(file, { retryMs: 0, locate: async () => { searched = true; return null; } });
    expect((await restarted.match(HOME, { browser: "chrome", userDataDir: dir })).name).toBe("chrome-home");
    expect(searched).toBe(false);
    writeFileSync(file, "{not json");
    expect((await new ProfileNames(file, { retryMs: 0, locate: async () => null }).match(WORK, { browser: "chrome" })).name).toBe("chrome");
    expect(parseProfiles(JSON.stringify({ [WORK]: { browser: "chrome", name: "Bad Name" }, [HOME]: { browser: "chrome", name: "headless" } })).size).toBe(0);
  });
});

describe("opening a profile that has no window", () => {
  it("opens a profile apart has seen in its own folder", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home" });
    mark(dir, "Profile 1", HOME);
    const app = path.join(tempDir("apart-app-"), "chrome");
    writeFileSync(app, "");
    const names = new ProfileNames(null, { retryMs: 0 });
    await names.match(HOME, { browser: "chrome", userDataDir: dir, app });
    expect(await names.launchTarget("chrome-home")).toEqual({ browser: "chrome", app, args: ["--profile-directory=Profile 1", `--user-data-dir=${dir}`], profileDir: path.join(dir, "Profile 1"), userDataDir: dir });
    expect(await names.launchTarget("chrome")).toEqual({ browser: "chrome", app, args: [`--user-data-dir=${dir}`], userDataDir: dir });
    expect(await names.launchTarget("chrome-unknown")).toBeNull();
    expect(await names.launchTarget("arc")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("does not open a profile or browser that is already running", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home" });
    const profileDir = path.join(dir, "Profile 1");
    writeFileSync(path.join(profileDir, "History"), "");
    expect(await profileOpen({ browser: "chrome", app: "x", args: [], profileDir, userDataDir: dir })).toBe(false);
    const handle = openSync(path.join(profileDir, "History"), "r");
    try {
      expect(await profileOpen({ browser: "chrome", app: "x", args: [], profileDir, userDataDir: dir })).toBe(true);
    } finally {
      closeSync(handle);
    }
    expect(await profileOpen({ browser: "chrome", app: "x", args: [], userDataDir: dir })).toBe(false);
    symlinkSync(`host-${process.pid}`, path.join(dir, "SingletonLock"));
    expect(await profileOpen({ browser: "chrome", app: "x", args: [], userDataDir: dir })).toBe(true);
  });
});

describe("profiles connecting to the bridge", () => {
  const PORT = 27185;
  let bridge: ExtensionBridge | null = null;
  const sockets: WebSocket[] = [];

  afterEach(() => {
    for (const ws of sockets.splice(0)) ws.terminate();
    bridge?.close();
    bridge = null;
  });

  async function start(userDataDir?: string): Promise<ExtensionBridge> {
    bridge = new ExtensionBridge(PORT, EXTENSION_ORIGIN, undefined, {
      identify: async () => ({ browser: "chrome", ...(userDataDir ? { userDataDir } : {}) }),
      profiles: new ProfileNames(null, { retryMs: 0, ...(userDataDir ? {} : { locate: async () => null }) }),
    });
    await bridge.listen();
    return bridge;
  }

  function join(hello: Record<string, unknown>): Promise<{ ws: WebSocket; name: string; closed: Promise<number> }> {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ext`, { headers: { origin: EXTENSION_ORIGIN } });
    sockets.push(ws);
    const closed = new Promise<number>((resolve) => ws.once("close", resolve));
    return new Promise((resolve, reject) => {
      ws.once("error", reject);
      ws.once("open", () => ws.send(JSON.stringify({ type: "hello", version: PROTOCOL_VERSION, extensionVersion: "test", ...hello })));
      ws.on("message", (data) => {
        const message = JSON.parse(String(data));
        if (message.type === "welcome") resolve({ ws, name: message.browser, closed });
      });
    });
  }

  it("connects two profiles side by side under their own names, and sends plain chrome to the last used", async () => {
    const dir = userData({ Default: "Work", "Profile 1": "Home" }, "Profile 1");
    mark(dir, "Default", WORK);
    mark(dir, "Profile 1", HOME);
    const live = await start(dir);
    const work = await join({ profile: WORK });
    const home = await join({ profile: HOME });
    expect([work.name, home.name]).toEqual(["chrome-work", "chrome-home"]);
    expect(live.browsers().map((item) => [item.name, item.family]).sort()).toEqual([["chrome-home", "chrome"], ["chrome-work", "chrome"]]);
    expect(live.connection("chrome")?.name).toBe("chrome-home");
    const state = JSON.parse(readFileSync(path.join(dir, "Local State"), "utf8"));
    state.profile.last_used = "Default";
    writeFileSync(path.join(dir, "Local State"), JSON.stringify(state));
    expect(live.connection("chrome")?.name).toBe("chrome-work");
    expect(await live.waitForConnection(100, "chrome")).toBe(true);
  });

  it("lets a profile's new connection replace its old one", async () => {
    const live = await start();
    const first = await join({ profile: WORK });
    const again = await join({ profile: WORK });
    expect(again.name).toBe("chrome");
    expect(await first.closed).toBe(1012);
    expect(live.browsers().map((item) => item.name)).toEqual(["chrome"]);
  });

  it("uses a name the user chose over the automatic one", async () => {
    await start();
    expect((await join({ profile: WORK, name: "work" })).name).toBe("work");
    expect((await join({ profile: HOME })).name).toBe("chrome");
  });

  it("treats an extension without a profile id as before", async () => {
    await start();
    const old = await join({});
    const newer = await join({});
    expect(newer.name).toBe("chrome");
    expect(await old.closed).toBe(1012);
  });
});

describe("the list of profiles apart remembers", () => {
  it("drops profiles whose folder is gone and keeps only the most recently seen", async () => {
    const file = path.join(tempDir("apart-profiles-"), "profiles.json");
    const missing = path.join(tempDir("apart-gone-"), "nowhere", "Default");
    writeFileSync(file, JSON.stringify({ [WORK]: { browser: "chrome", name: "chrome-work", dir: missing } }));
    const names = new ProfileNames(file, { retryMs: 0, locate: async () => null });
    expect((await names.match(HOME, { browser: "chrome" })).name).toBe("chrome");
    expect(parseProfiles(readFileSync(file, "utf8")).has(WORK)).toBe(false);
    for (let i = 0; i < 70; i++) await names.match(i.toString(16).padStart(32, "0"), { browser: "edge" });
    await names.match(HOME, { browser: "chrome" });
    const kept = parseProfiles(readFileSync(file, "utf8"));
    expect(kept.size).toBe(64);
    expect(kept.has(HOME)).toBe(true);
    expect(kept.has("0".repeat(32))).toBe(false);
  });
});
