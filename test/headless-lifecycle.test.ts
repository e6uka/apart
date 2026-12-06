import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HeadlessBrowser } from "../src/daemon/headless";

const FAKE_CHROME = `#!/usr/bin/env node
const fs = require("node:fs");
const mode = process.env.FAKE_MODE || "ok";
const input = fs.createReadStream(null, { fd: 3 });
const output = fs.createWriteStream(null, { fd: 4 });
let buffer = "";
let targets = 0;
input.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  let end = buffer.indexOf("\\0");
  while (end >= 0) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    end = buffer.indexOf("\\0");
    const reply = (result) => output.write(JSON.stringify({ id: message.id, result }) + "\\0");
    if (message.method === "Target.setDiscoverTargets") {
      if (mode === "die") process.kill(process.pid, "SIGKILL");
      setTimeout(() => reply({}), mode === "slow" ? 300 : 0);
    } else if (message.method === "Target.getTargets") reply({ targetInfos: [] });
    else if (message.method === "Target.createTarget") reply({ targetId: "t" + ++targets });
    else if (message.method === "Browser.close") {
      reply({});
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 10);
    } else reply({});
  }
});
`;

function fakeChrome(): string {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "apart-fake-chrome-")), "chrome");
  writeFileSync(file, FAKE_CHROME);
  chmodSync(file, 0o755);
  return file;
}

describe.skipIf(process.platform === "win32")("headless Chrome lifecycle", () => {
  const browsers: HeadlessBrowser[] = [];

  afterEach(async () => {
    delete process.env.FAKE_MODE;
    for (const browser of browsers.splice(0)) {
      browser.kill();
      await browser.close().catch(() => undefined);
    }
  });

  function create(mode: string, log: string[] = []): HeadlessBrowser {
    process.env.FAKE_MODE = mode;
    const browser = new HeadlessBrowser({ profileDir: mkdtempSync(path.join(os.tmpdir(), "apart-fake-profile-")), executable: fakeChrome(), log: (message) => log.push(message) });
    browsers.push(browser);
    return browser;
  }

  it("is not connected until the launch handshake finishes, and a second acquire waits for it", async () => {
    const browser = create("slow");
    const first = browser.acquire();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(browser.connected).toBe(false);
    let secondDone = false;
    const second = browser.acquire().then(() => {
      secondDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(secondDone).toBe(false);
    await Promise.all([first, second]);
    expect(browser.connected).toBe(true);
    expect(await browser.request("tabs.list")).toEqual([]);
  });

  it("fails fast and ends up stopped when Chrome dies during startup", async () => {
    const browser = create("die");
    await expect(browser.acquire()).rejects.toThrow(/exited during startup/);
    expect(browser.connected).toBe(false);
    await expect(browser.request("tabs.list")).rejects.toThrow("not running");
  });

  it("keeps tab ids increasing across Chrome restarts", async () => {
    const browser = create("ok");
    await browser.acquire();
    const first = await browser.request<{ tabId: number }>("tabs.create", { url: "about:blank" });
    browser.release();
    await browser.close();
    expect(browser.connected).toBe(false);
    await browser.acquire();
    const second = await browser.request<{ tabId: number }>("tabs.create", { url: "about:blank" });
    expect(second.tabId).toBeGreaterThan(first.tabId);
  });

  it("sets the download folder for concurrent calls", async () => {
    const browser = create("ok");
    await browser.acquire();
    const calls = await Promise.all([1, 2, 3].map(() => browser.request("downloads.enable", { downloadPath: "/tmp/apart-downloads" })));
    expect(calls).toHaveLength(3);
  });
});
