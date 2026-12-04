import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_SOCKET_PATH_BYTES = 100;

export const IS_WINDOWS = process.platform === "win32";

export const APART_HOME = process.env.APART_HOME
  ? path.resolve(process.env.APART_HOME)
  : path.join(os.homedir(), ".apart");
export const PID_PATH = path.join(APART_HOME, "daemon.pid");
export const PIPE_RECORD_PATH = path.join(APART_HOME, "daemon.pipe");
export const PROFILES_PATH = path.join(APART_HOME, "profiles.json");
export const LOG_DIR = path.join(APART_HOME, "logs");
export const RUNS_DIR = path.join(APART_HOME, "runs");
export const HISTORY_PATH = path.join(APART_HOME, "history.json");
export const HEADLESS_PROFILE_DIR = path.join(APART_HOME, "headless-profile");

export function unixSocketPath(home: string, uid: number | string = process.getuid?.() ?? "user"): string {
  const preferred = path.posix.join(home, "daemon.sock");
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) return preferred;
  const digest = createHash("sha256").update(home).digest("hex").slice(0, 16);
  return path.posix.join("/tmp", `apart-${uid}`, `${digest}.sock`);
}

export const SOCKET_PATH = unixSocketPath(APART_HOME);
export const SOCKET_DIR = path.posix.dirname(SOCKET_PATH);

export function newPipeName(random: string = randomBytes(16).toString("hex")): string {
  return `\\\\.\\pipe\\apart-${random}`;
}

export interface PipeRecord {
  pipe: string;
  pid: number;
}

export function parsePipeRecord(text: string): PipeRecord | null {
  try {
    const parsed = JSON.parse(text) as Partial<PipeRecord>;
    if (typeof parsed.pipe !== "string" || !/^\\\\\.\\pipe\\apart-[0-9a-f]{32}$/.test(parsed.pipe)) return null;
    if (!Number.isInteger(parsed.pid) || (parsed.pid as number) <= 0) return null;
    return { pipe: parsed.pipe, pid: parsed.pid as number };
  } catch {
    return null;
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function livePipe(text: string, isAlive: (pid: number) => boolean = processAlive): string | null {
  const record = parsePipeRecord(text);
  return record && isAlive(record.pid) ? record.pipe : null;
}

export async function daemonEndpoint(): Promise<string | null> {
  if (!IS_WINDOWS) return SOCKET_PATH;
  return livePipe(await fs.readFile(PIPE_RECORD_PATH, "utf8").catch(() => ""));
}
