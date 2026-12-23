import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { encodeFrame, FrameReader, runNativeHost } from "../src/cli/native-host";
import { ExtensionBridge } from "../src/daemon/bridge";
import { launcherText, registerIn, writeLauncher } from "../src/daemon/native-install";
import { NativeLink } from "../src/daemon/native-link";
import { FrameJoiner, frames, HOST_CHUNK_CHARS, LineSplitter, NATIVE_HOST, type NativeFrame } from "../src/shared/native";
import { IS_WINDOWS, newPipeName } from "../src/shared/paths";
import { EXTENSION_ORIGIN, PROTOCOL_VERSION } from "../src/shared/protocol";

const temp = () => mkdtempSync(path.join(os.tmpdir(), "apart-native-"));

describe("private connection", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

  it("keeps every message to the browser under 1 MB and puts it back together", () => {
    for (const text of ["", "x".repeat(HOST_CHUNK_CHARS), "\u0001\"\\".repeat(200_000), "😀".repeat(200_000), "é".repeat(HOST_CHUNK_CHARS + 1)]) {
      const joiner = new FrameJoiner();
      let joined: string | null = null;
      for (const frame of frames(text, HOST_CHUNK_CHARS)) {
        const encoded = encodeFrame(frame);
        expect(encoded.length).toBeLessThan(1024 * 1024);
        joined = joiner.push(new FrameReader().push(encoded)[0] as { d: string; more?: true });
      }
      expect(joined === text).toBe(true);
    }
  });

  it("reads frames and lines however they are cut up", () => {
    const bytes = Buffer.concat([encodeFrame({ d: "one" }), encodeFrame({ d: "é two" })]);
    const reader = new FrameReader();
    const seen: NativeFrame[] = [];
    for (const byte of bytes) seen.push(...reader.push(Buffer.from([byte])));
    expect(seen).toEqual([{ d: "one" }, { d: "é two" }]);
    const splitter = new LineSplitter();
    expect(["ab", "c\nd", "\n\nef\n", "g"].flatMap((chunk) => splitter.push(chunk))).toEqual(["abc", "d", "ef"]);
  });

  async function start(origin = EXTENSION_ORIGIN) {
    const bridge = new ExtensionBridge(0, EXTENSION_ORIGIN);
    const endpoint = IS_WINDOWS ? newPipeName() : path.join(temp(), "d.sock");
    const server = net.createServer((socket) => {
      socket.setEncoding("utf8");
      const splitter = new LineSplitter();
      let link: NativeLink | null = null;
      socket.on("data", (chunk: string) => {
        if (link) return link.receive(chunk);
        const [first, ...rest] = splitter.push(chunk);
        if (!first) return;
        const request = JSON.parse(first);
        link = new NativeLink(socket);
        bridge.acceptNative(link, request.origin, undefined);
        for (const line of rest) link.receive(`${line}\n`);
      });
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new FrameReader();
    const got: any[] = [];
    const joiner = new FrameJoiner();
    output.on("data", (chunk: Buffer) => {
      for (const frame of reader.push(chunk)) {
        if (!("d" in frame)) got.push(frame);
        else {
          const text = joiner.push(frame);
          if (text !== null) got.push(JSON.parse(text));
        }
      }
    });
    const host = runNativeHost({ origin: `${origin}/`, browserPid: 0, endpoint: async () => endpoint, input, output });
    cleanups.push(() => { input.end(); bridge.close(); server.close(); });
    const until = async (check: (item: any) => boolean) => {
      for (let i = 0; i < 300; i++) {
        const found = got.find(check);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`never arrived; got ${JSON.stringify(got).slice(0, 300)}`);
    };
    const say = (message: unknown) => { for (const frame of frames(JSON.stringify(message), 1000)) input.write(encodeFrame(frame)); };
    return { bridge, server, endpoint, host, input, until, say };
  }

  it("waits for apart to start, then carries large messages both ways", async () => {
    const link = await start();
    await link.until((item) => item.s === "waiting");
    await new Promise<void>((resolve) => link.server.listen(link.endpoint, resolve));
    await link.until((item) => item.s === "up");
    link.say({ type: "hello", version: PROTOCOL_VERSION, extensionVersion: "1", brands: ["Google Chrome"] });
    expect((await link.until((item) => item.type === "welcome")).browser).toBe("chrome");
    const big = "é\n".repeat(1_000_000);
    const reply = link.bridge.request<string>("tabs.list", { big });
    const request = await link.until((item) => item.method === "tabs.list");
    expect(request.params.big === big).toBe(true);
    link.say({ id: request.id, ok: true, result: big.slice(0, 200_000) });
    expect((await reply) === big.slice(0, 200_000)).toBe(true);
    link.input.end();
    await link.host;
    for (let i = 0; i < 100 && link.bridge.connected; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(link.bridge.connected).toBe(false);
  });

  it("turns away an extension that is not apart's, and says why", async () => {
    const link = await start("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    await new Promise<void>((resolve) => link.server.listen(link.endpoint, resolve));
    expect(await link.until((item) => item.s === "down")).toMatchObject({ code: 4003, reason: "origin not allowed" });
    await link.host;
  });

  it.skipIf(process.platform === "win32")("installs a launcher only its owner can change, with paths quoted", async () => {
    const home = path.join(temp(), "it's here");
    const script = path.join(temp(), "a 'b'.mjs");
    writeFileSync(script, "console.log(JSON.stringify([process.env.APART_HOME, ...process.argv.slice(2)]))");
    const launcher = await writeLauncher({ script, home });
    expect(statSync(launcher).mode & 0o077).toBe(0);
    expect(JSON.parse(execFileSync(launcher, ["chrome-extension://x/"], { env: {}, encoding: "utf8" }))).toEqual([home, "native-host", "chrome-extension://x/"]);
    const profile = temp();
    await registerIn(profile, launcher);
    const manifest = JSON.parse(readFileSync(path.join(profile, "NativeMessagingHosts", `${NATIVE_HOST}.json`), "utf8"));
    expect(manifest).toMatchObject({ name: NATIVE_HOST, path: launcher, type: "stdio" });
    expect(manifest.allowed_origins).toContain(`${EXTENSION_ORIGIN}/`);
  });

  it("writes a Windows launcher", () => {
    expect(launcherText("C:\\n\\node.exe", "C:\\a b\\apart.js", undefined, true)).toBe('@echo off\r\n"C:\\n\\node.exe" "C:\\a b\\apart.js" native-host %*\r\n');
  });
});
