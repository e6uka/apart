import { execFile, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerIn, writeLauncher } from "../src/daemon/native-install";
import { EXTENSION_ID } from "../src/shared/protocol";

const enabled = process.env.APART_E2E === "1" && process.platform !== "win32";
const DEBUG_PORT = 9373;
const IMPOSTOR_PORT = 27233;
const DAEMON_PORT = 27234;
const cli = path.resolve("dist/apart.js");

function findChrome(): string | null {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  for (const entry of existsSync(cache) ? readdirSync(cache).filter((name) => name.startsWith("chromium-")).sort().reverse() : []) {
    const candidate = path.join(cache, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    if (existsSync(candidate)) return candidate;
  }
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return existsSync(system) ? system : null;
}

const temp = (name: string) => mkdtempSync(path.join(os.tmpdir(), name));

describe.skipIf(!enabled)("private connection in Chrome", () => {
  const home = temp("apart-nm-");
  const env = { ...process.env, APART_HOME: home, APART_NO_UPDATE_CHECK: "1" };
  let chrome: ChildProcess;
  let daemon: ChildProcess;
  let impostor: WebSocketServer;
  let reached = 0;

  const startDaemon = () => { daemon = spawn(process.execPath, [cli, "daemon", "run", "--port", String(DAEMON_PORT)], { env, stdio: "ignore" }); };
  const apart = (...args: string[]) => new Promise<string>((resolve) => execFile(process.execPath, [cli, ...args], { env, maxBuffer: 1e8 }, (_error, stdout) => resolve(stdout)));
  const connected = async (want: boolean) => {
    for (let i = 0; i < 100; i++) {
      const status = JSON.parse(await apart("daemon", "status", "--json"));
      if (Boolean(status.extensionConnected) === want) return status;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`the extension never ${want ? "connected" : "disconnected"}`);
  };

  beforeAll(async () => {
    impostor = new WebSocketServer({ port: IMPOSTOR_PORT, host: "127.0.0.1" });
    impostor.on("connection", () => { reached += 1; });
    const extension = temp("apart-nm-ext-");
    cpSync("dist/extension", extension, { recursive: true });
    const manifestPath = path.join(extension, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, permissions: [...manifest.permissions, "nativeMessaging"], optional_permissions: [] }));
    const profile = temp("apart-nm-profile-");
    await registerIn(profile, await writeLauncher({ script: cli, home }));
    chrome = spawn(findChrome()!, ["--headless=new", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profile}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`, `--remote-debugging-port=${DEBUG_PORT}`, "about:blank"], { stdio: "ignore", env: { ...process.env, PATH: "/usr/bin:/bin" } });
    let url: string | null = null;
    for (let i = 0; i < 50 && !url; i++) {
      url = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then(async (r) => ((await r.json()) as any).webSocketDebuggerUrl, () => null);
      if (!url) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const ws = new WebSocket(url!);
    await new Promise((resolve) => ws.once("open", resolve));
    let id = 0;
    const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((resolve) => {
      const own = ++id;
      ws.on("message", (data) => { const message = JSON.parse(String(data)); if (message.id === own) resolve(message.result); });
      ws.send(JSON.stringify({ id: own, method, params, sessionId }));
    });
    const { targetId } = await send("Target.createTarget", { url: `chrome-extension://${EXTENSION_ID}/options.html` });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    for (let i = 0; i < 50; i++) {
      const result = await send("Runtime.evaluate", { expression: `chrome.storage.local.set({ nativeLink: true, port: ${IMPOSTOR_PORT} }).then(() => true)`, awaitPromise: true, returnByValue: true }, sessionId);
      if (result?.result?.value === true) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    ws.close();
  }, 60000);

  afterAll(() => {
    chrome?.kill("SIGKILL");
    daemon?.kill("SIGTERM");
    impostor?.close();
  });

  it("connects through the helper, ignores whoever holds the port, and returns when apart restarts", async () => {
    startDaemon();
    const status = await connected(true);
    expect(status.browsers[0].family).toMatch(/chrome/);
    const out = await apart("repl", "--browser", status.browsers[0].name, `
      const pg = await openTab();
      await pg.evaluate(() => { document.body.textContent = "x".repeat(3000000); });
      console.log("SIZE=" + (await pg.evaluate(() => document.body.textContent)).length);
      await pg.evaluate((text) => { window.sent = text.length; }, "é".repeat(2000000));
      console.log("SENT=" + await pg.evaluate(() => window.sent));
    `);
    expect(out).toContain("SIZE=3000000");
    expect(out).toContain("SENT=2000000");
    const before = reached;
    daemon.kill("SIGTERM");
    await new Promise((resolve) => daemon.once("exit", resolve));
    await new Promise((resolve) => setTimeout(resolve, 3000));
    startDaemon();
    await connected(true);
    expect(reached).toBe(before);
  }, 60000);
});
