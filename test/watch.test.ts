import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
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

function page(body: string): { type: string; body: string } {
  return { type: "text/html", body: `<!doctype html><title>watch</title>${body}` };
}

function routes(port: number): Record<string, { type: string; body: string; status?: number; headers?: Record<string, string | string[]> }> {
  return {
    "/console": page(`<script>
      console.log("loaded", 42, { a: 1, b: [1, 2] });
      console.warn("careful %s", "now");
      </script><img src="/missing.png">`),
    "/blank": page("<p>blank</p>"),
    "/frames": page(`<script>
      window.worker = new Worker("/worker.js");
      window.poke = () => new Promise((resolve) => { addEventListener("message", (e) => resolve(e.data), { once: true }); document.getElementById("cross").contentWindow.postMessage("go", "*"); });
      window.ask = () => new Promise((resolve) => { worker.onmessage = (e) => resolve(e.data); worker.postMessage("go"); });
      </script><iframe id="cross" src="http://localhost:${port}/child"></iframe>`),
    "/child": page(`<p>child</p><script>addEventListener("message", async () => { console.log("from child"); parent.postMessage(await (await fetch("/child-data")).text(), "*"); });</script>`),
    "/worker.js": { type: "text/javascript", body: `onmessage = async () => { console.log("from worker"); postMessage(await (await fetch("/worker-data")).text()); };` },
    "/child-data": { type: "text/plain", body: "child" },
    "/worker-data": { type: "text/plain", body: "worker" },
    "/data": { type: "text/plain", body: "pong" },
    "/redirect": { type: "text/plain", body: "", status: 302, headers: { location: "/data" } },
    "/missing.png": { type: "text/plain", body: "nope", status: 404 },
    "/favicon.ico": { type: "image/x-icon", body: "", status: 204 },
  };
}

function handle(port: number, req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/api") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.setHeader("set-cookie", "sid=abc123; Path=/; HttpOnly");
      res.end(JSON.stringify({ echoed: body ? JSON.parse(body) : null, cookie: req.headers.cookie ?? null }));
    });
    return;
  }
  const route = routes(port)[url.pathname];
  if (!route) {
    res.statusCode = 404;
    res.end();
    return;
  }
  res.statusCode = route.status ?? 200;
  for (const [name, value] of Object.entries(route.headers ?? {})) res.setHeader(name, value);
  res.setHeader("content-type", route.type);
  res.setHeader("access-control-allow-origin", "*");
  res.end(route.body);
}

describe.skipIf(!enabled)("console and network watching", () => {
  let browser: HeadlessBrowser;
  let server: Server;
  let sockets: WebSocketServer;
  let base = "";
  let closedPort = 0;

  const run = async (code: string) => {
    await browser.acquire();
    const out: string[] = [];
    const result = await runScript({ bridge: browser, runDir: mkdtempSync(path.join(os.tmpdir(), "apart-watch-run-")), timeoutMs: 60000, emit: (text) => out.push(text), code });
    browser.release();
    return { result, text: out.join("\n") };
  };

  beforeAll(async () => {
    let port = 0;
    server = createServer((req, res) => handle(port, req, res));
    sockets = new WebSocketServer({ server });
    sockets.on("connection", (socket) => socket.on("message", (data) => socket.send(`echo:${String(data)}`)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    port = typeof address === "object" && address ? address.port : 0;
    base = `http://127.0.0.1:${port}`;
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const probeAddress = probe.address();
    closedPort = typeof probeAddress === "object" && probeAddress ? probeAddress.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    browser = new HeadlessBrowser({
      profileDir: mkdtempSync(path.join(os.tmpdir(), "apart-watch-profile-")),
      executable: chromeForTesting(),
      idleMs: 1000,
    });
  });

  afterAll(async () => {
    await browser?.close();
    sockets?.close();
    server?.close();
  });

  it("reads console history, live messages, browser log entries and page errors", async () => {
    const { result, text } = await run(`
      const pg = await openTab(${JSON.stringify(`${base}/console`)});
      await pg.waitForTimeout(200);
      const history = await pg.consoleMessages();
      console.log("HISTORY=" + JSON.stringify(history.map((m) => [m.type(), m.text(), m.source()])));
      console.log("ARGS=" + JSON.stringify(history[0].args()));
      console.log("LOCATION=" + history[0].location().url);
      const live = [];
      const errors = [];
      const onConsole = (m) => live.push(m.type() + ":" + m.text());
      pg.on("console", onConsole);
      pg.on("pageerror", (e) => errors.push(e.name + ":" + e.message));
      await pg.evaluate(() => {
        console.error("live error", { flat: true, n: 2 });
        console.info("count %d", 7);
        setTimeout(() => { throw new TypeError("kaboom"); });
        Promise.reject(new RangeError("nope"));
      });
      await pg.waitForTimeout(300);
      console.log("LIVE=" + JSON.stringify(live));
      console.log("ERRORS=" + JSON.stringify(errors.sort()));
      console.log("BUFFERED_ERRORS=" + (await pg.pageErrors()).length);
      const waited = pg.waitForEvent("console", { predicate: (m) => m.text() === "awaited" });
      await pg.evaluate(() => console.log("awaited"));
      console.log("WAITED=" + (await waited).text());
      pg.off("console", onConsole);
      await snapshot(pg);
      console.log("TOTAL=" + (await pg.consoleMessages()).length);
      await closeTab(pg);
    `);
    expect(result.error).toBeUndefined();
    expect(text).toContain('["log","loaded 42 {\\"a\\":1,\\"b\\":[1,2]}","console"]');
    expect(text).toContain('["warning","careful now","console"]');
    expect(text).toMatch(/\["error","Failed to load resource[^"]*404[^"]*","network"\]/);
    expect(text).toContain('ARGS=["loaded",42,{"a":1,"b":[1,2]}]');
    expect(text).toContain(`LOCATION=${base}/console`);
    expect(text).toContain('LIVE=["error:live error {\\"flat\\":true,\\"n\\":2}","info:count 7"]');
    expect(text).toContain('ERRORS=["RangeError:nope","TypeError:kaboom"]');
    expect(text).toContain("BUFFERED_ERRORS=2");
    expect(text).toContain("WAITED=awaited");
    expect(text).toContain("TOTAL=6");
  }, 90000);

  it("captures requests, responses, headers, payloads, bodies, redirects and failures", async () => {
    const { result, text } = await run(`
      const pg = await openTab(${JSON.stringify(`${base}/blank`)});
      const seen = [];
      const failed = [];
      pg.on("request", (r) => seen.push(r));
      pg.on("requestfailed", (r) => failed.push(r.url() + " " + r.failure().errorText));
      await pg.goto(${JSON.stringify(`${base}/blank?again`)});
      const nav = seen.find((r) => r.url().endsWith("/blank?again"));
      console.log("NAV=" + (nav ? nav.isNavigationRequest() + "|" + nav.resourceType() : "missing"));

      const post = () => pg.evaluate(() => fetch("/api", { method: "POST", headers: { "content-type": "application/json", "x-trace": "t1" }, body: JSON.stringify({ q: 1 }) }).then((r) => r.text()));
      const [first] = await Promise.all([pg.waitForResponse("**/api"), post()]);
      console.log("STATUS=" + first.status() + "|" + first.ok() + "|" + first.headers()["content-type"]);
      console.log("PAYLOAD=" + JSON.stringify(first.request().postDataJSON()) + "|" + first.request().method() + "|" + first.request().headers()["x-trace"]);
      console.log("SETCOOKIE=" + (await first.allHeaders())["set-cookie"]);
      console.log("BODY=" + JSON.stringify(await first.json()));
      console.log("TIMING=" + (first.request().timing().responseEnd >= 0));

      const [second] = await Promise.all([pg.waitForRequest((r) => r.url().endsWith("/api")), post()]);
      console.log("COOKIE=" + (await second.allHeaders()).cookie);
      console.log("ECHO=" + JSON.stringify(await (await second.response()).json()));

      await pg.setOffline(true);
      await pg.setOffline(false);
      const [landed] = await Promise.all([pg.waitForResponse(/\\/data$/), pg.evaluate(() => fetch("/redirect").then((r) => r.text()))]);
      console.log("REDIRECT=" + landed.request().redirectedFrom().url().endsWith("/redirect") + "|" + (await landed.text()));
      const redirectResponse = await landed.request().redirectedFrom().response();
      console.log("HOP=" + redirectResponse.status() + "|" + redirectResponse.headers().location);

      const [lost] = await Promise.all([pg.waitForEvent("requestfailed"), pg.evaluate(() => fetch(${JSON.stringify(`http://127.0.0.1:${closedPort}/nothing`)}).catch(() => "refused"))]);
      console.log("FAILED=" + lost.failure().errorText);
      console.log("FAILED_LISTENER=" + failed.some((line) => line.includes("/nothing")));
      try { await lost.response().then((r) => r.body()); } catch (error) { console.log("NOBODY=" + error.message); }
      await closeTab(pg);
    `);
    expect(result.error).toBeUndefined();
    expect(text).toContain("NAV=true|document");
    expect(text).toContain("STATUS=200|true|application/json");
    expect(text).toContain('PAYLOAD={"q":1}|POST|t1');
    expect(text).toContain("SETCOOKIE=sid=abc123; Path=/; HttpOnly");
    expect(text).toContain('BODY={"echoed":{"q":1},"cookie":null}');
    expect(text).toContain("TIMING=true");
    expect(text).toContain("COOKIE=sid=abc123");
    expect(text).toContain('ECHO={"echoed":{"q":1},"cookie":"sid=abc123"}');
    expect(text).toContain("REDIRECT=true|pong");
    expect(text).toContain("HOP=302|/data");
    expect(text).toContain("FAILED=net::ERR_CONNECTION_REFUSED");
    expect(text).toContain("FAILED_LISTENER=true");
  }, 90000);

  it("watches cross-origin frames, workers and websockets", async () => {
    const { result, text } = await run(`
      const pg = await openTab(${JSON.stringify(`${base}/frames`)});
      const frame = pg.frameLocator("#cross");
      await frame.locator("p").waitFor();
      const urls = [];
      const logs = [];
      const frames = [];
      pg.on("response", (r) => urls.push(r.url().replace(/^https?:\\/\\/[^/]+/, "")));
      pg.on("console", (m) => logs.push(m.text()));
      pg.on("websocket", (ws) => {
        frames.push("open " + ws.url().replace(/:\\d+/, ""));
        ws.on("framesent", (f) => frames.push("sent " + f.payload));
        ws.on("framereceived", (f) => frames.push("got " + f.payload));
        ws.on("close", () => frames.push("closed"));
      });
      await pg.waitForTimeout(200);
      console.log("CHILD=" + (await pg.evaluate(() => poke())));
      console.log("WORKER=" + (await pg.evaluate(() => ask())));
      await pg.evaluate((url) => new Promise((resolve) => {
        const ws = new WebSocket(url);
        ws.onopen = () => ws.send("ping");
        ws.onmessage = () => { ws.close(); resolve(); };
      }), ${JSON.stringify(base.replace("http", "ws"))});
      await pg.waitForTimeout(300);
      console.log("URLS=" + urls.filter((u) => u.endsWith("-data")).sort().join(","));
      console.log("LOGS=" + logs.sort().join(","));
      console.log("FRAMES=" + frames.join(","));
      await closeTab(pg);
    `);
    expect(result.error).toBeUndefined();
    expect(text).toContain("CHILD=child");
    expect(text).toContain("WORKER=worker");
    expect(text).toContain("URLS=/child-data,/worker-data");
    expect(text).toContain("LOGS=from child,from worker");
    expect(text).toContain("FRAMES=open ws://127.0.0.1/,sent ping,got echo:ping,closed");
  }, 90000);
});
