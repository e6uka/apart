import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import type { BrowserBackend } from "./backend";
import { ExtensionBridge, type ExtensionConnection } from "./bridge";
import { NativeLink } from "./native-link";
import { refreshLauncher } from "./native-install";
import { openBrowser, profileOpen, ProfileNames } from "./profiles";
import { HeadlessBrowser } from "./headless";
import { SingleFlight } from "../shared/async";
import { RunHistory } from "./history";
import { runScript } from "./runner";
import { browserLabel } from "../shared/browsers";
import { isBrowser, isHeadless, readConfig, writeConfig } from "../shared/config";
import { refreshUpdateCheck } from "../shared/update";
import { APART_HOME, HEADLESS_PROFILE_DIR, HISTORY_PATH, IS_WINDOWS, LOG_DIR, PID_PATH, PIPE_RECORD_PATH, PROFILES_PATH, RUNS_DIR, SOCKET_DIR, SOCKET_PATH, daemonEndpoint, newPipeName, parsePipeRecord } from "../shared/paths";
import { allowedExtensionOrigins, cleanAgent, STORE_URL, cleanPid, type CliMessage, type CliRequest, type DaemonStatus, type ExtHello, type RunRecord } from "../shared/protocol";

const EXTENSION_WAIT_MS = 20000;
const OPEN_PROFILE_GRACE_MS = 5000;
const DEFAULT_SCRIPT_TIMEOUT_MS = 120000;
const MAX_SCRIPT_TIMEOUT_MS = 10 * 60 * 1000;
const KEEP_RUNS = 50;
const UPDATE_POLL_MS = 60 * 60 * 1000;

function log(message: string): void {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`);
}

async function socketIsLive(): Promise<boolean> {
  const endpoint = await daemonEndpoint();
  if (!endpoint) return false;
  return new Promise((resolve) => {
    const client = net.connect(endpoint);
    client.once("connect", () => {
      client.end();
      resolve(true);
    });
    client.once("error", () => resolve(false));
  });
}

async function pruneRuns(): Promise<void> {
  const entries = await fs.readdir(RUNS_DIR).catch(() => [] as string[]);
  const stale = entries.sort().slice(0, Math.max(0, entries.length - KEEP_RUNS));
  await Promise.allSettled(stale.map((name) => fs.rm(path.join(RUNS_DIR, name), { recursive: true, force: true })));
}

async function prepareSocketDir(): Promise<void> {
  if (IS_WINDOWS) return;
  await fs.mkdir(SOCKET_DIR, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(SOCKET_DIR);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error(`${SOCKET_DIR} must be a directory owned by you with mode 0700`);
  }
}

async function writePrivate(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(temp, text, { mode: 0o600 });
  await fs.rename(temp, file);
}

async function removeEndpoint(endpoint: string): Promise<void> {
  if (!IS_WINDOWS) {
    await fs.rm(endpoint, { force: true });
    return;
  }
  const record = parsePipeRecord(await fs.readFile(PIPE_RECORD_PATH, "utf8").catch(() => ""));
  if (record?.pipe === endpoint) await fs.rm(PIPE_RECORD_PATH, { force: true });
}

function write(socket: net.Socket, message: CliMessage): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

type DaemonPhase = "starting" | "running" | "stopping";

export async function runDaemon(options: { port: number; version: string; checkUpdates?: boolean }): Promise<void> {
  const startedAt = Date.now();
  await fs.mkdir(APART_HOME, { recursive: true, mode: 0o700 });
  await fs.mkdir(LOG_DIR, { recursive: true });
  await fs.mkdir(RUNS_DIR, { recursive: true });
  if (!IS_WINDOWS) await fs.chmod(APART_HOME, 0o700);
  await prepareSocketDir();
  if (await socketIsLive()) {
    log("another daemon already owns the socket; exiting");
    return;
  }
  const endpoint = IS_WINDOWS ? newPipeName() : SOCKET_PATH;
  if (!IS_WINDOWS) await fs.rm(SOCKET_PATH, { force: true });

  process.on("unhandledRejection", (reason) => log(`unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`));
  process.on("uncaughtException", (error) => log(`uncaught exception: ${error.stack ?? error.message}`));

  const profiles = new ProfileNames(PROFILES_PATH);
  const bridge = new ExtensionBridge(options.port, allowedExtensionOrigins(), { version: options.version, pid: process.pid, port: options.port }, { profiles, log });
  const history = new RunHistory(HISTORY_PATH);
  let config = await readConfig();
  const headless = new HeadlessBrowser({ profileDir: HEADLESS_PROFILE_DIR, log });
  let latestVersion: string | null = null;
  let phase: DaemonPhase = "starting";
  let server: net.Server | null = null;
  let wroteEndpoint = false;
  let wrotePid = false;
  const cleanupFlight = new SingleFlight<"cleanup", void>();
  const cleanup = () => cleanupFlight.run("cleanup", async (): Promise<void> => {
    phase = "stopping";
    log("shutting down");
    if (wroteEndpoint) await removeEndpoint(endpoint).catch(() => undefined);
    if (server?.listening) server.close();
    bridge.close();
    await headless.close().catch(() => undefined);
    if (wrotePid) await fs.rm(PID_PATH, { force: true }).catch(() => undefined);
  });
  const shutdown = async (code = 0): Promise<void> => {
    await cleanup();
    process.exit(code);
  };
  process.on("exit", () => headless.kill());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  const configMessage = () => ({ type: "config" as const, defaultBrowser: config.defaultBrowser, keepTabs: config.keepTabs, overlay: config.overlay, browsers: bridge.browsers().map((item) => item.name), families: Array.from(new Set(bridge.browsers().map((item) => item.family))), latestVersion });
  const announceConfig = async (): Promise<void> => {
    config = await readConfig();
    bridge.notify(configMessage());
  };
  bridge.on("connected", (connection: ExtensionConnection, hello: ExtHello) => {
    log(`${browserLabel(connection.name)} connected (extension ${connection.version})`);
    void (async () => {
      await announceConfig();
      if (typeof hello.historyClearedAt === "number") await history.clearBefore(hello.historyClearedAt);
      connection.send({ type: "history", runs: await history.list() });
    })().catch((error) => log(`could not send run history: ${error instanceof Error ? error.message : String(error)}`));
  });
  bridge.on("disconnected", (connection: ExtensionConnection) => {
    log(`${browserLabel(connection.name)} disconnected`);
    bridge.notify(configMessage());
  });
  bridge.on("set-keep-tabs", (keep: unknown) => {
    if (typeof keep !== "boolean") return;
    void writeConfig({ keepTabs: keep })
      .then(announceConfig)
      .then(() => log(`keep tabs open set to ${keep} from the extension`))
      .catch((error) => log(`could not save the tab setting: ${error instanceof Error ? error.message : String(error)}`));
  });
  bridge.on("set-overlay", (show: unknown) => {
    if (typeof show !== "boolean") return;
    void writeConfig({ overlay: show })
      .then(announceConfig)
      .then(() => log(`overlay set to ${show} from the extension`))
      .catch((error) => log(`could not save the overlay setting: ${error instanceof Error ? error.message : String(error)}`));
  });
  bridge.on("set-default-browser", (browser: unknown) => {
    if (!isBrowser(browser)) return;
    void writeConfig({ defaultBrowser: browser })
      .then(announceConfig)
      .then(() => log(`default browser set to ${browser} from the extension`))
      .catch((error) => log(`could not save the default browser: ${error instanceof Error ? error.message : String(error)}`));
  });
  bridge.on("clear-history", (before: number) => {
    void history.clearBefore(before).then(() => log("run history cleared from the extension"), () => undefined);
  });
  try {
    await bridge.listen();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code === "EADDRINUSE"
      ? `port ${options.port} is already in use, by another apart daemon or another program; stop it or start this one with --port <number>`
      : `could not listen on port ${options.port}: ${error instanceof Error ? error.message : String(error)}`;
    log(`startup failed: ${reason}`);
    await shutdown(1);
  }
  log(`listening for the extension on ws://127.0.0.1:${options.port}/ext`);
  if (options.checkUpdates) {
    const checkForUpdate = async (): Promise<void> => {
      const latest = (await refreshUpdateCheck())?.latest ?? null;
      if (latest === latestVersion) return;
      latestVersion = latest;
      log(`latest apart on npm: ${latest}`);
      bridge.notify(configMessage());
    };
    void checkForUpdate().catch(() => undefined);
    setInterval(() => void checkForUpdate().catch(() => undefined), UPDATE_POLL_MS).unref();
  }

  let admission: Promise<void> = Promise.resolve();
  const queues = new Map<string, Promise<void>>();
  let running = 0;

  const status = (): DaemonStatus => ({
    type: "status",
    version: options.version,
    pid: process.pid,
    port: options.port,
    uptimeMs: Date.now() - startedAt,
    extensionConnected: bridge.connected,
    extensionVersion: bridge.extensionVersion,
    browsers: bridge.browsers(),
    running: running > 0,
    headlessRunning: headless.connected,
    defaultBrowser: config.defaultBrowser,
    keepTabs: config.keepTabs,
    overlay: config.overlay,
  });

  const handleRun = async (socket: net.Socket, request: Extract<CliRequest, { type: "run" }>, browser: string, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return;
    if (refuseUnlessRunning(socket, "")) return;
    const runDir = path.join(RUNS_DIR, `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`);
    await fs.mkdir(runDir, { recursive: true });
    config = await readConfig();
    let backend: BrowserBackend;
    let target: ExtensionConnection | undefined;
    if (isHeadless(browser)) {
      try {
        if (refuseUnlessRunning(socket, runDir)) return;
        await headless.acquire();
      } catch (error) {
        write(socket, { type: "done", ok: false, error: error instanceof Error ? error.message : String(error), elapsedMs: 0, runDir });
        return;
      }
      backend = headless;
    } else {
      let opened = false;
      if (!bridge.connection(browser)) {
        const launch = await profiles.launchTarget(browser).catch(() => null);
        if (launch && !(await bridge.waitForConnection(OPEN_PROFILE_GRACE_MS, browser)) && !(await profileOpen(launch))) {
          opened = await openBrowser(launch);
          log(opened ? `opened ${browser} (${launch.app} ${launch.args.join(" ")})` : `could not open ${browser} with ${launch.app}`);
        }
      }
      target = (await bridge.waitForConnection(EXTENSION_WAIT_MS, browser)) ? bridge.connection(browser) : undefined;
      if (!target && opened) {
        write(socket, { type: "done", ok: false, error: `apart opened ${browserLabel(browser)}, but its extension did not connect. Make sure the apart extension is added to that profile and turned on.`, elapsedMs: 0, runDir });
        return;
      }
      if (!target) {
        const others = bridge.browsers().map((item) => item.name);
        const hint = others.length
          ? ` Connected: ${others.join(", ")}. Run with --browser ${others[0]}, or make it the default with apart config default-browser ${others[0]}.`
          : ` Add the apart extension to it from the Chrome Web Store (${STORE_URL}) and keep it open, or run with --headless.`;
        write(socket, { type: "done", ok: false, error: `${browserLabel(browser)} is not connected.${hint}`, elapsedMs: 0, runDir });
        return;
      }
      backend = target;
    }
    running += 1;
    const runId = path.basename(runDir);
    const startedAt = Date.now();
    target?.send({ type: "run-started", run: { id: runId, startedAt } });
    const timeoutMs = Math.min(Math.max(request.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS, 1000), MAX_SCRIPT_TIMEOUT_MS);
    log(`${browser} run started (${request.code.length} chars, ${timeoutMs}ms budget) in ${runDir}`);
    try {
      const result = await runScript({
        code: request.code,
        runDir,
        timeoutMs,
        bridge: backend,
        keepTabs: Boolean(target) && config.keepTabs,
        overlay: config.overlay,
        agent: cleanAgent(request.agent),
        agentPid: cleanAgent(request.agent) ? cleanPid(request.agentPid) : undefined,
        signal,
        emit: (text) => write(socket, { type: "out", text }),
      });
      write(socket, { type: "done", ok: result.ok, error: result.error, elapsedMs: result.elapsedMs, runDir });
      const trivial = result.ok && result.urls.length === 0 && result.tabsOpened === 0;
      if (!trivial) {
        const record: RunRecord = { id: runId, browser, startedAt, elapsedMs: result.elapsedMs, ok: result.ok, error: result.error, urls: result.urls, tabsOpened: result.tabsOpened };
        await history.add(record).catch((error) => log(`could not save run history: ${error instanceof Error ? error.message : String(error)}`));
        bridge.notify({ type: "run-finished", run: record });
      } else target?.send({ type: "run-ended", id: runId });
      log(`run finished ok=${result.ok} in ${result.elapsedMs}ms${result.error ? `: ${result.error}` : ""}`);
    } finally {
      running -= 1;
      if (isHeadless(browser)) headless.release();
      void pruneRuns();
    }
  };

  const refuseUnlessRunning = (socket: net.Socket, runDir: string): boolean => {
    if (phase === "running") return false;
    write(socket, { type: "done", ok: false, error: phase === "stopping" ? "The apart daemon is shutting down. Run the script again in a moment." : "The apart daemon is still starting. Run the script again in a moment.", elapsedMs: 0, runDir });
    return true;
  };

  const connections = net.createServer((socket) => {
    const gone = new AbortController();
    socket.on("close", () => gone.abort());
    let buffer = "";
    socket.setEncoding("utf8");
    let native: NativeLink | null = null;
    socket.on("data", (chunk: string) => {
      if (native) {
        native.receive(chunk);
        return;
      }
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line.trim()) continue;
        let request: CliRequest;
        try {
          request = JSON.parse(line) as CliRequest;
        } catch {
          socket.destroy();
          return;
        }
        if (!request || typeof request !== "object") {
          socket.destroy();
          return;
        }
        if (request.type === "extension") {
          native = new NativeLink(socket);
          bridge.acceptNative(native, request.origin, request.pid);
          const rest = buffer;
          buffer = "";
          if (rest) native.receive(rest);
          return;
        }
        if (request.type === "status") write(socket, status());
        else if (request.type === "config-changed") {
          void announceConfig().then(() => write(socket, { type: "ok" }), () => write(socket, { type: "ok" }));
        }
        else if (request.type === "stop") {
          if (request.pid !== undefined && request.pid !== process.pid) {
            write(socket, { type: "ok" });
            continue;
          }
          write(socket, { type: "stopping" });
          socket.end();
          void shutdown();
        } else if (request.type === "run") {
          admission = admission.then(async () => {
            if (phase !== "running") {
              refuseUnlessRunning(socket, "");
              return;
            }
            const browser = isBrowser(request.browser) ? request.browser : (await readConfig()).defaultBrowser;
            const next = (queues.get(browser) ?? Promise.resolve())
              .then(() => handleRun(socket, request, browser, gone.signal))
              .catch((error) => {
                write(socket, { type: "done", ok: false, error: error instanceof Error ? error.message : String(error), elapsedMs: 0, runDir: "" });
              });
            queues.set(browser, next);
            void next.then(() => {
              if (queues.get(browser) === next) queues.delete(browser);
            });
          }).catch((error) => {
            write(socket, { type: "done", ok: false, error: error instanceof Error ? error.message : String(error), elapsedMs: 0, runDir: "" });
          });
        }
      }
    });
    socket.on("error", () => undefined);
  });

  server = connections;
  try {
    await new Promise<void>((resolve, reject) => {
      connections.once("error", reject);
      connections.listen(endpoint, () => resolve());
    });
    wroteEndpoint = true;
    if (IS_WINDOWS) await writePrivate(PIPE_RECORD_PATH, JSON.stringify({ pipe: endpoint, pid: process.pid }));
    else await fs.chmod(SOCKET_PATH, 0o600);
    await fs.writeFile(PID_PATH, String(process.pid));
    wrotePid = true;
  } catch (error) {
    log(`startup failed: ${error instanceof Error ? error.message : String(error)}`);
    await cleanup();
    throw error;
  }
  phase = "running";
  void refreshLauncher({ script: process.argv[1] }).catch((error) => log(`could not refresh the private connection helper: ${error instanceof Error ? error.message : String(error)}`));
  log(`accepting CLI connections on ${endpoint}`);
  void pruneRuns();
}
