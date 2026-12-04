import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findChrome, HeadlessBrowser } from "../src/daemon/headless";
import { runScript } from "../src/daemon/runner";

const enabled = process.env.APART_E2E === "1";

function chromeForTesting(): string | null {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache).filter((name) => name.startsWith("chromium-")).sort().reverse()) {
      const candidate = path.join(cache, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
      if (existsSync(candidate)) return candidate;
    }
  }
  return findChrome();
}

const PAGES: Record<string, string> = {
  "/tall": `<!doctype html><body style="margin:0"><div style="height:1500px;background:rgb(0,0,255)"></div>
    <div id="red" style="width:120px;height:120px;background:rgb(255,0,0)"></div><div style="height:1500px;background:rgb(0,0,255)"></div>`,
  "/compose": `<!doctype html><body>
    <textarea id="draft" onfocus="setTimeout(() => this.setSelectionRange(this.value.length, this.value.length), 0)">we</textarea>
    <section id="a"><button onclick="document.getElementById('out').textContent = 'a'">Go</button></section>
    <section id="b"><button onclick="document.getElementById('out').textContent = 'b'">Go</button></section>
    <input id="typed"><p id="out">none</p>`,
  "/second": `<!doctype html><title>second</title><p>second page</p>`,
  "/lazy": `<!doctype html><title>waiting</title><script>addEventListener("load", () => fetch("/delay").then(() => { document.title = "done"; }));</script>`,
  "/form": `<!doctype html><body style="margin:0">
    <button id="shift" onclick="this.textContent = 'shift=' + event.shiftKey">Shift me</button>
    <input id="first" value="keep me"><input id="locked" disabled><input id="ro" readonly value="ro">
    <div id="plain">plain text</div>
    <input id="plus">
    <div id="inner" style="margin-top:200px;width:200px;height:100px;overflow:auto"><div style="height:1000px">scroll</div></div>
    <details><summary>More</summary><button>Hidden inside</button></details>`,
};

describe.skipIf(!enabled)("regressions", () => {
  let browser: HeadlessBrowser;
  let server: Server;
  let base = "";

  const run = async (code: string) => {
    await browser.acquire();
    const out: string[] = [];
    const result = await runScript({ bridge: browser, runDir: mkdtempSync(path.join(os.tmpdir(), "apart-regress-run-")), timeoutMs: 60000, emit: (text) => out.push(text), code });
    browser.release();
    return { result, text: out.join("\n") };
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const route = new URL(req.url ?? "/", "http://x").pathname;
      if (route === "/slow") {
        setTimeout(() => res.end("<!doctype html>late"), 5000);
        return;
      }
      if (route === "/delay") {
        setTimeout(() => res.end("ok"), 1500);
        return;
      }
      if (route === "/moved") {
        res.writeHead(302, { location: "/second" });
        res.end();
        return;
      }
      if (route === "/referer") {
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><body>${req.headers.referer ?? "none"}</body>`);
        return;
      }
      const body = PAGES[route];
      res.statusCode = body ? 200 : 404;
      res.setHeader("content-type", "text/html");
      res.end(body ?? "");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    browser = new HeadlessBrowser({ profileDir: mkdtempSync(path.join(os.tmpdir(), "apart-regress-profile-")), executable: chromeForTesting(), idleMs: 1000 });
  });

  afterAll(async () => {
    await browser?.close();
    server?.closeAllConnections();
    server?.close();
  });

  it("screenshots an element below the fold, not the area where it would be unscrolled", async () => {
    const { result, text } = await run(`
      const pg = await openTab(${JSON.stringify(`${base}/tall`)});
      await pg.setViewportSize({ width: 400, height: 400 });
      const shot = await pg.locator("#red").screenshot({ margin: 0 });
      const pixel = await pg.evaluate(async (b64) => {
        const img = new Image();
        img.src = "data:image/png;base64," + b64;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        return Array.from(ctx.getImageData(img.width / 2, img.height / 2, 1, 1).data.slice(0, 3)).join(",");
      }, shot.toString("base64"));
      console.log("PIXEL=" + pixel);
      await closeTab(pg);
    `);
    expect(result.error).toBeUndefined();
    expect(text).toContain("PIXEL=255,0,0");
  }, 60000);

  it("shift-clicks, refuses to fill locked fields or type into unfocusable ones, scrolls under the pointer and presses plus", async () => {
    const { result, text } = await run(`
      const pg = await openTab(${JSON.stringify(`${base}/form`)});
      await pg.locator("#shift").click({ modifiers: ["Shift"] });
      console.log("SHIFT=" + (await pg.locator("#shift").textContent()));
      await pg.locator("#first").focus();
      for (const sel of ["#locked", "#ro"]) {
        try { await pg.locator(sel).fill("oops"); console.log("FILLED " + sel); } catch (error) { console.log("REFUSED " + sel + ": " + error.message); }
      }
      try { await pg.locator("#plain").type("oops"); console.log("TYPED"); } catch (error) { console.log("REFUSED plain: " + error.message); }
      console.log("FIRST=" + (await pg.locator("#first").inputValue()));
      await pg.locator("#plus").press("+");
      await pg.locator("#plus").press("Shift+1");
      console.log("PLUS=" + (await pg.locator("#plus").inputValue()));
      const box = await pg.locator("#inner").boundingBox();
      await pg.mouse.move(box.x + 50, box.y + 50);
      await pg.mouse.wheel(0, 300);
      await pg.waitForTimeout(300);
      console.log("INNER=" + ((await pg.evaluate(() => document.getElementById("inner").scrollTop)) > 0));
      const tree = (await snapshot(pg, { interactive: true })).tree;
      console.log("DETAILS_HIDDEN=" + !tree.includes("Hidden inside"));
      try { await pg.locator("div[").waitFor({ state: "detached", timeout: 500 }); console.log("DETACHED=returned"); } catch (error) { console.log("DETACHED=threw"); }
      await closeTab(pg);
    `);
    expect(result.error).toBeUndefined();
    expect(text).toContain("SHIFT=shift=true");
    expect(text).toMatch(/REFUSED #locked: .*disabled or read-only/);
    expect(text).toMatch(/REFUSED #ro: .*disabled or read-only/);
    expect(text).toMatch(/REFUSED plain: .*did not take focus/);
    expect(text).toContain("FIRST=keep me");
    expect(text).toContain("PLUS=+!");
    expect(text).toContain("INNER=true");
    expect(text).toContain("DETAILS_HIDDEN=true");
    expect(text).toContain("DETACHED=threw");
  }, 60000);

  it("starts a fresh Chrome when a run arrives while the idle one is closing", async () => {
    await browser.acquire();
    browser.release();
    const closing = browser.close();
    await browser.acquire();
    expect(browser.connected).toBe(true);
    await closing;
    expect(browser.connected).toBe(true);
    browser.release();
  }, 60000);

  it("keeps waiting for a function while the page navigates", async () => {
    const { result, text } = await run(`
      const pg = await openTab(${JSON.stringify(`${base}/form`)});
      const waiting = pg.waitForFunction(() => document.title === "second", undefined, { timeout: 10000, polling: 5 });
      await pg.goto(${JSON.stringify(`${base}/second`)});
      console.log("WAITED=" + (await waiting));
      await closeTab(pg);
    `);
    expect(result.error).toBeUndefined();
    expect(text).toContain("WAITED=true");
  }, 60000);

  it("returns the page's response from navigation, sends a referer and waits for domcontentloaded or networkidle", async () => {
    const { result, text } = await run(`
      const pg = await openTab();
      const ok = await pg.goto(${JSON.stringify(`${base}/second`)});
      console.log("OK=" + ok.status() + " " + ok.ok());
      const missing = await pg.goto(${JSON.stringify(`${base}/nope`)});
      console.log("MISSING=" + missing.status() + " " + missing.ok());
      const moved = await pg.goto(${JSON.stringify(`${base}/moved`)});
      console.log("MOVED=" + moved.status() + " " + moved.url() + " from " + (await moved.request().redirectedFrom().response()).status());
      console.log("HASH=" + (await pg.goto(${JSON.stringify(`${base}/second#part`)})));
      console.log("RELOAD=" + (await pg.reload()).status());
      await pg.goto(${JSON.stringify(`${base}/referer`)}, { referer: "http://example.com/from" });
      console.log("REFERER=" + (await pg.locator("body").textContent()));
      await pg.goto(${JSON.stringify(`${base}/lazy`)}, { waitUntil: "domcontentloaded" });
      console.log("DCL=" + (await pg.title()));
      await pg.goto(${JSON.stringify(`${base}/lazy`)}, { waitUntil: "networkidle" });
      console.log("IDLE=" + (await pg.title()));
      await pg.reload({ waitUntil: "domcontentloaded" });
      await pg.waitForLoadState("networkidle");
      console.log("STATE=" + (await pg.title()));
      try { await pg.goto(${JSON.stringify(`${base}/second`)}, { waitUntil: "idle" }); } catch (error) { console.log("BAD=" + error.message); }
      await closeTab(pg);
    `);
    expect(result.error).toBeUndefined();
    expect(text).toContain("OK=200 true");
    expect(text).toContain("MISSING=404 false");
    expect(text).toContain(`MOVED=200 ${base}/second from 302`);
    expect(text).toContain("HASH=null");
    expect(text).toContain("RELOAD=200");
    expect(text).toContain("REFERER=http://example.com/");
    expect(text).toContain("DCL=waiting");
    expect(text).toContain("IDLE=done");
    expect(text).toContain("STATE=done");
    expect(text).toMatch(/BAD=waitUntil must be one of/);
  }, 60000);

  it("fails a navigation that is still loading when the tab closes", async () => {
    const { result, text } = await run(`
      const pg = await openTab(${JSON.stringify(`${base}/form`)});
      const going = pg.goto(${JSON.stringify(`${base}/slow`)}).then(() => "resolved", (error) => "rejected: " + error.message);
      await pg.waitForTimeout(300);
      await closeTab(pg);
      console.log("GOTO=" + (await going));
    `);
    expect(result.error).toBeUndefined();
    expect(text).toMatch(/GOTO=rejected: .*closed/);
  }, 60000);

  it("replaces a field's text when the page moves the caret on focus, scopes finders to a locator, and names regex finders", async () => {
    const { result, text } = await run(`
      const pg = await openTab(${JSON.stringify(`${base}/compose`)});
      await pg.locator("#draft").fill("hello there");
      console.log("DRAFT=" + await pg.locator("#draft").inputValue());
      await pg.locator("#b").getByRole("button", { name: "Go" }).click();
      console.log("OUT=" + await pg.locator("#out").textContent());
      console.log("SCOPED=" + await pg.locator("#a").getByText("Go").count() + "," + await pg.locator("#missing").getByRole("button").count());
      await pg.locator("#typed").focus();
      await pg.keyboard.insertText("inserted");
      console.log("TYPED=" + await pg.locator("#typed").inputValue());
      try { await pg.getByRole("button", { name: /^nothing$/i }).click({ timeout: 300 }); } catch (error) { console.log("ERR=" + error.message); }
      try { await pg.locator("#a").getByText(/^nope$/).click({ timeout: 300 }); } catch (error) { console.log("ERR2=" + error.message); }
    `);
    expect(result.ok, text).toBe(true);
    expect(text).toContain("DRAFT=hello there\n");
    expect(text).toContain("OUT=b");
    expect(text).toContain("SCOPED=1,0");
    expect(text).toContain("TYPED=inserted");
    expect(text).toContain('ERR=Timeout 300ms exceeded waiting for locator(role=button /^nothing$/i)');
    expect(text).toContain("ERR2=Timeout 300ms exceeded waiting for locator(css=#a).locator(text=/^nope$/)");
  }, 30000);
});
