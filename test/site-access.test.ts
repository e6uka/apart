import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ExtensionBridge } from "../src/daemon/bridge";
import { runScript } from "../src/daemon/runner";
import { EXTENSION_ID, EXTENSION_ORIGIN } from "../src/shared/protocol";

const enabled = process.env.APART_E2E === "1";
const PORT = 27231;
const DEBUG_PORT = 9371;
const extensionDir = path.resolve("dist/extension");

function findChrome(): string | null {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache).filter((name) => name.startsWith("chromium-")).sort().reverse()) {
      const candidate = path.join(cache, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
      if (existsSync(candidate)) return candidate;
    }
  }
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return existsSync(system) ? system : null;
}

async function devtools() {
  let url: string | null = null;
  for (let i = 0; i < 50 && !url; i++) {
    url = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then(async (r) => ((await r.json()) as any).webSocketDebuggerUrl, () => null);
    if (!url) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const ws = new WebSocket(url!);
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  let id = 0;
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => new Promise<any>((resolve, reject) => {
    const own = ++id;
    const listen = (data: WebSocket.RawData) => {
      const message = JSON.parse(String(data));
      if (message.id !== own) return;
      ws.off("message", listen);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    };
    ws.on("message", listen);
    ws.send(JSON.stringify({ id: own, method, params, sessionId }));
  });
  return { send, close: () => ws.close() };
}

describe.skipIf(!enabled)("site access in Chrome", () => {
  let bridge: ExtensionBridge;
  let chrome: ChildProcess;
  let server: Server;
  let browser: Awaited<ReturnType<typeof devtools>>;
  let page: { targetId: string; sessionId: string };
  let port = 0;
  const seen: string[] = [];

  const openExtensionPage = async (name: string) => {
    const { targetId } = await browser.send("Target.createTarget", { url: `chrome-extension://${EXTENSION_ID}/${name}` });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    return { targetId, sessionId };
  };
  const inExtension = async (expression: string, session = page.sessionId) => {
    const result = await browser.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "failed");
    return result.result.value;
  };
  const waitFor = async (expression: string, session?: string) => {
    for (let i = 0; i < 50; i++) {
      if (await inExtension(expression, session).catch(() => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`never true: ${expression}`);
  };
  const run = async (code: string) => {
    const out: string[] = [];
    const result = await runScript({ bridge, runDir: mkdtempSync(path.join(os.tmpdir(), "apart-e2e-sites-")), timeoutMs: 30000, emit: (text) => out.push(text), code });
    return { ...result, text: out.join("\n") };
  };
  const at = (host: string, route = "/") => `http://${host}:${port}${route}`;
  const reset = () => inExtension(`Promise.all([chrome.storage.session.remove(["siteGrants", "siteRequest"]), chrome.storage.local.remove("siteAccess")]).then(() => new Promise((r) => setTimeout(() => r(true), 100)))`);

  beforeAll(async () => {
    server = createServer((req, res) => {
      const host = String(req.headers.host).split(":")[0];
      seen.push(`${host}${req.url}`);
      if (req.url === "/to-locked") {
        res.writeHead(302, { location: at("gist.github.com", "/landed") });
        res.end();
        return;
      }
      res.setHeader("content-type", "text/html");
      if (host.endsWith("github.com")) res.setHeader("set-cookie", "token=supersecret");
      if (req.url === "/clicked") {
        res.end(`<!doctype html><h1>private text</h1><iframe srcdoc="<p>inner</p>"></iframe><script>const f = document.createElement("iframe"); document.body.append(f);</script>`);
        return;
      }
      if (req.url === "/sibling") {
        res.end(`<!doctype html><h1>open text</h1><iframe src="${at("mail.open.test", "/inbox")}"></iframe>`);
        return;
      }
      if (host === "mail.open.test") {
        res.end("<!doctype html><h1>private text</h1>");
        return;
      }
      const body = req.url === "/frame" ? `<iframe src="${at("github.com", "/embed")}"></iframe>` : `<a id="go" href="${at("github.com", "/clicked")}">go</a>`;
      res.end(`<!doctype html><title>${host}</title><h1>${host.endsWith("github.com") ? "private text" : "open text"}</h1>${body}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as { port: number }).port;
    bridge = new ExtensionBridge(PORT, EXTENSION_ORIGIN);
    await bridge.listen();
    chrome = spawn(findChrome()!, [
      "--headless=new", "--no-first-run", "--no-default-browser-check", "--site-per-process",
      `--user-data-dir=${mkdtempSync(path.join(os.tmpdir(), "apart-e2e-sites-profile-"))}`,
      `--load-extension=${extensionDir}`, `--disable-extensions-except=${extensionDir}`,
      "--host-resolver-rules=MAP *.test 127.0.0.1, MAP github.com 127.0.0.1, MAP *.github.com 127.0.0.1",
      "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable", "--window-size=1200,900", `--remote-debugging-port=${DEBUG_PORT}`, "about:blank",
    ], { stdio: "ignore" });
    browser = await devtools();
    page = await openExtensionPage("options.html");
    await waitFor(`chrome.storage.local.set({ port: ${PORT} }).then(() => true)`);
    if (!(await bridge.waitForConnection(30000))) throw new Error("Extension did not connect");
  }, 60000);

  afterAll(() => {
    browser?.close();
    bridge?.close();
    server?.close();
    chrome?.kill("SIGKILL");
  });

  it("refuses a locked site before anything is loaded, and names it", async () => {
    await reset();
    seen.length = 0;
    const result = await run(`await openTab(${JSON.stringify(at("github.com", "/direct"))});`);
    expect(result.error).toMatch(/github\.com is locked in .*Allow for 1 hour/);
    expect(seen).not.toContain("github.com/direct");
  }, 40000);

  it("stops at a redirect, a click and a history step into a locked site", async () => {
    await reset();
    const landing = `const pg = await openTab(${JSON.stringify(at("open.test"))});`;
    for (const step of [
      `await pg.goto(${JSON.stringify(at("open.test", "/to-locked"))});`,
      `await pg.click("#go"); await sleep(500);`,
      `await pg.evaluate((u) => { location.href = u; }, ${JSON.stringify(at("github.com", "/assigned"))}).catch(() => {}); await sleep(500);`,
    ]) {
      const result = await run(`${landing} let failure = ""; try { ${step} console.log("TEXT=" + await pg.locator("h1").innerText()); } catch (error) { failure = error.message; } console.log("FAIL=" + failure);`);
      expect(result.text, step).toMatch(/FAIL=.*github\.com is locked/);
      expect(result.text).not.toContain("private text");
    }
  }, 60000);

  it("keeps a locked frame and its cookies out of a page that embeds it", async () => {
    await reset();
    const script = `
      const pg = await openTab();
      const headers = [];
      pg.on("response", async (response) => headers.push(response.url() + JSON.stringify(await response.allHeaders())));
      await pg.goto(${JSON.stringify(at("open.test", "/frame"))});
      await sleep(500);
      console.log((await snapshot(pg)).tree);
      console.log(headers.join("\\n"));
      for (const [method, params] of [["Network.getAllCookies", {}], ["Storage.getCookies", {}], ["Network.getCookies", { urls: ["https://github.com/"] }], ["Page.captureSnapshot", {}]]) {
        console.log(method + "=" + await pg._sendToTarget(method, params).then(JSON.stringify, () => "refused"));
      }
      console.log("DEFAULT=" + JSON.stringify(await pg._sendToTarget("Network.getCookies", {})));
    `;
    const result = await run(script);
    expect(result.error).toBeUndefined();
    expect(result.text).toContain("open text");
    expect(result.text).not.toContain("private text");
    expect(result.text).not.toContain("supersecret");
    expect(result.text.match(/=refused/g)).toHaveLength(4);
    await inExtension(`chrome.storage.local.set({ siteAccess: { locked: [], allowed: null } }).then(() => new Promise((r) => setTimeout(() => r(true), 100)))`);
    const unlocked = await run(script);
    expect(unlocked.text).toContain("private text");
    expect(unlocked.text).toContain("supersecret");
    await reset();
  }, 40000);

  it("never runs an installed page script on a locked site", async () => {
    await reset();
    seen.length = 0;
    const result = await run(`
      const pg = await openTab(${JSON.stringify(at("open.test"))});
      await installPageScript(pg, "new Image().src = '${at("open.test")}ran-on-' + parent.location.hostname");
      await pg.reload();
      await sleep(300);
      await pg.click("#go").catch(() => {});
      await sleep(700);
    `);
    expect(result.error).toBeUndefined();
    expect(seen).toContain("open.test/ran-on-open.test");
    expect(seen).toContain("github.com/clicked");
    expect(seen).not.toContain("open.test/ran-on-github.com");
  }, 40000);

  it("keeps out of a locked subdomain framed by its sibling", async () => {
    const script = `
      const pg = await openTab();
      await pg.goto(${JSON.stringify(at("docs.open.test", "/sibling"))}).catch((error) => console.log("GOTO=" + error.message));
      await sleep(500);
      for (const [name, read] of [
        ["snapshot", async () => (await snapshot(pg)).tree],
        ["frame", async () => pg.frameLocator("iframe").locator("h1").innerText()],
        ["dom", async () => JSON.stringify(await pg._sendToTarget("DOM.getDocument", { depth: -1, pierce: true }))],
      ]) console.log(name + "=" + await read().catch((error) => "failed: " + error.message));
    `;
    await reset();
    await inExtension(`chrome.storage.local.set({ siteAccess: { locked: ["mail.open.test"], allowed: null } }).then(() => new Promise((r) => setTimeout(() => r(true), 100)))`);
    const locked = await run(script);
    expect(locked.text).not.toContain("private text");
    expect(locked.text).toMatch(/mail\.open\.test is locked/);
    await inExtension(`chrome.storage.local.set({ siteAccess: { locked: [], allowed: null } }).then(() => new Promise((r) => setTimeout(() => r(true), 100)))`);
    expect((await run(script)).text).toContain("private text");
    await reset();
  }, 60000);

  it("cannot open or attach to apart's own pages", async () => {
    await reset();
    expect((await run(`await openTab("chrome-extension://${EXTENSION_ID}/popup.html");`)).error).toMatch(/apart's own pages/);
    const attach = await run(`const tab = (await listBrowserTabs()).find((item) => item.url.includes("${EXTENSION_ID}")); await attachBrowserTab(tab.targetId);`);
    expect(attach.error).toMatch(/apart's own pages/);
  }, 40000);

  it("opens a locked site after a click in the popup and shuts it again", async () => {
    await reset();
    await run(`await openTab(${JSON.stringify(at("github.com"))});`);
    const popup = await openExtensionPage("popup.html");
    await waitFor(`!!document.querySelector("[data-allow='github.com']")`, popup.sessionId);
    const click = async (selector: string) => {
      const { x, y } = await inExtension(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`, popup.sessionId);
      for (const type of ["mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, popup.sessionId);
    };
    if (process.env.APART_E2E_SHOTS) {
      await browser.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 600, deviceScaleFactor: 2, mobile: false }, popup.sessionId);
      writeFileSync(path.join(process.env.APART_E2E_SHOTS, "popup.png"), Buffer.from((await browser.send("Page.captureScreenshot", {}, popup.sessionId)).data, "base64"));
    }
    await click("[data-allow='github.com']");
    await waitFor(`!!document.querySelector("[data-lock='github.com']")`, popup.sessionId);
    const allowed = await run(`const pg = await openTab(${JSON.stringify(at("github.com"))}); console.log(await pg.locator("h1").innerText());`);
    expect(allowed.error).toBeUndefined();
    expect(allowed.text).toContain("private text");
    await click("[data-lock='github.com']");
    await waitFor(`chrome.storage.session.get("siteGrants").then((s) => !s.siteGrants["github.com"])`);
    expect((await run(`await openTab(${JSON.stringify(at("github.com"))});`)).error).toMatch(/locked/);
    await browser.send("Target.closeTarget", { targetId: popup.targetId });
  }, 60000);

  it("limits the browser to the sites saved in Settings", async () => {
    await reset();
    await browser.send("Page.reload", {}, page.sessionId);
    await waitFor(`!document.getElementById("sites-save")?.disabled`);
    await inExtension(`document.querySelector("input[name=allowed][value=only]").click(); document.getElementById("sites-save").click(); true`);
    await waitFor(`document.getElementById("allowed-sites-error").textContent.includes("Add at least one site")`);
    if (process.env.APART_E2E_SHOTS) {
      await inExtension(`document.getElementById("site-access-title").scrollIntoView(); true`);
      writeFileSync(path.join(process.env.APART_E2E_SHOTS, "settings.png"), Buffer.from((await browser.send("Page.captureScreenshot", {}, page.sessionId)).data, "base64"));
    }
    await inExtension(`document.getElementById("allowed-sites").value = "localhost"; document.getElementById("sites-save").click(); true`);
    await waitFor(`document.getElementById("sites-message").textContent.startsWith("Saved")`);
    expect((await run(`await openTab(${JSON.stringify(at("open.test"))});`)).error).toMatch(/not one of the sites/);
    expect((await run(`const pg = await openTab(${JSON.stringify(at("127.0.0.1"))}); console.log(await pg.title());`)).text).toContain("127.0.0.1");
    await reset();
  }, 40000);
});
