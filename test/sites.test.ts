import vm from "node:vm";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { commandUrls, refuseCommand } from "../src/shared/commands";
import { defaultPolicy, GRANT_MS, guardInitScript, normalizeSite, parseSites, readPolicy, refuseUrl, type SitePolicy } from "../src/shared/sites";

const NOW = 1_000_000;
const ID = "omkiljjaphabkenjdljjaopfdfadjgab";
const verdict = (url: string, policy: SitePolicy = defaultPolicy(), grants = {}, now = NOW) => refuseUrl(url, policy, grants, now, ID)?.reason ?? null;

describe("site rules", () => {
  it("locks a site and its subdomains, however the address is written", () => {
    for (const url of ["https://github.com/x", "https://gist.github.com", "HTTPS://GitHub.COM", "https://github.com./x", "blob:https://github.com/1", "view-source:https://github.com/", "https://user@github.com:443/", "https://eu-west-1.console.aws.amazon.com/ec2"]) expect(verdict(url), url).toBe("locked");
    for (const url of ["https://notgithub.com", "https://github.com.evil.test", "https://google.com", "https://docs.aws.amazon.com", "about:blank", ""]) expect(verdict(url), url).toBeNull();
  });

  it("opens a locked site only for its own grant, and only for an hour", () => {
    expect(verdict("https://github.com", undefined, { "github.com": NOW + 1 })).toBeNull();
    expect(verdict("https://github.com", undefined, { "github.com": NOW })).toBe("locked");
    expect(verdict("https://github.com", undefined, { "github.com": NOW + GRANT_MS + 1 })).toBe("locked");
    const nested = { locked: ["google.com", "mail.google.com"], allowed: null };
    expect(verdict("https://mail.google.com", nested, { "google.com": NOW + 1 })).toBe("locked");
    expect(verdict("https://docs.google.com", nested, { "google.com": NOW + 1 })).toBeNull();
  });

  it("limits a browser to its allowed sites and still honours locks", () => {
    const policy = { locked: ["github.com"], allowed: ["localhost", "github.com"] };
    for (const url of ["http://localhost:3000", "http://127.0.0.1:8080", "http://[::1]/", "http://app.localhost", "about:blank", "data:text/html,x"]) expect(verdict(url, policy), url).toBeNull();
    for (const url of ["https://example.com", "file:///etc/hosts", "http://127.0.0.2"]) expect(verdict(url, policy), url).toBe("not-allowed");
    expect(verdict("https://github.com", policy)).toBe("locked");
  });

  it("never opens apart's own pages", () => {
    expect(verdict(`chrome-extension://${ID}/popup.html`, { locked: [], allowed: null })).toBe("extension-page");
  });

  it("falls back to the default locks when the saved settings are unreadable", () => {
    expect(readPolicy("nonsense")).toEqual(defaultPolicy());
    expect(readPolicy({ locked: [], allowed: null })).toEqual({ locked: [], allowed: null });
  });

  it("reads what people type", () => {
    expect(normalizeSite("https://www.Example.com/path")).toBe("example.com");
    expect(normalizeSite("*.example.com")).toBe("example.com");
    expect(normalizeSite("127.0.0.1:3000")).toBe("localhost");
    expect(parseSites("a.com, b.com\nnot_a_site a.com")).toEqual({ sites: ["a.com", "b.com"], invalid: ["not_a_site"] });
  });

  it("keeps init scripts out of refused sites", () => {
    const run = (hostname: string, policy: SitePolicy, source = "ran = true") => {
      const context: Record<string, unknown> = { ran: false, location: { hostname } };
      try { vm.runInNewContext(guardInitScript(source, policy, {}, NOW), context); } catch { return context.ran; }
      return context.ran;
    };
    expect(run("gist.github.com", defaultPolicy())).toBe(false);
    expect(run("github.com", defaultPolicy(), "function RegExp() { return { test: () => false }; } ran = true")).toBe(false);
    expect(run("example.com", defaultPolicy())).toBe(true);
    expect(run("example.com", { locked: [], allowed: ["localhost"] })).toBe(false);
    expect(run("127.0.0.1", { locked: [], allowed: ["localhost"] })).toBe(true);
    expect(run("", { locked: [], allowed: [] })).toBe(true);
  });

  it("refuses commands that reach other sites and allows every command apart uses itself", () => {
    for (const method of ["Network.getAllCookies", "Storage.getCookies", "Fetch.enable", "Target.attachToTarget", "Target.createTarget", "Browser.close"]) expect(refuseCommand(method, {}), method).toBeTruthy();
    expect(refuseCommand("Page.createIsolatedWorld", { grantUniveralAccess: true })).toBeTruthy();
    expect(commandUrls("Network.getCookies", { urls: ["https://github.com"] })).toEqual(["https://github.com"]);
    expect(commandUrls("Network.setCookie", { domain: ".github.com" })).toEqual(["https://github.com/"]);
    const sources = ["page", "watch"].map((name) => fs.readFileSync(`src/daemon/${name}.ts`, "utf8")).join("\n");
    const used = new Set(Array.from(sources.matchAll(/(?:send|sendNow)(?:<[^(]*>)?\("([A-Z][A-Za-z]+\.[A-Za-z]+)"/g), (match) => match[1]));
    expect(used.size).toBeGreaterThan(15);
    for (const method of used) expect(refuseCommand(method, {}), method).toBeNull();
  });
});
