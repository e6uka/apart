import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { NATIVE_HOST } from "../shared/native";
import { APART_HOME, IS_WINDOWS } from "../shared/paths";
import { allowedExtensionOrigins } from "../shared/protocol";
import { defaultUserDataDir } from "./profiles";

const HOST_BROWSERS = ["chrome", "chrome-beta", "chrome-canary", "chrome-for-testing", "chromium", "arc", "dia", "brave", "edge", "vivaldi"];
const WINDOWS_KEYS: Record<string, string> = {
  chrome: "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
  chromium: "HKCU\\Software\\Chromium\\NativeMessagingHosts",
  edge: "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
};

export interface NativeInstallOptions {
  script: string;
  node?: string;
  home?: string;
}

function hostDir(home: string): string {
  return path.join(home, "native-host");
}

function launcherPath(home: string): string {
  return path.join(hostDir(home), IS_WINDOWS ? "apart-host.bat" : "apart-host");
}

function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

export function launcherText(node: string, script: string, home: string | undefined, windows = IS_WINDOWS): string {
  if (windows) return `@echo off\r\n${home ? `set "APART_HOME=${home}"\r\n` : ""}"${node}" "${script}" native-host %*\r\n`;
  return `#!/bin/sh\n${home ? `export APART_HOME=${quote(home)}\n` : ""}exec ${quote(node)} ${quote(script)} native-host "$@"\n`;
}

async function writeFile(file: string, text: string, mode: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, text, { mode });
  await fs.chmod(temp, mode);
  await fs.rename(temp, file);
}

export async function writeLauncher({ script, node = process.execPath, home = APART_HOME }: NativeInstallOptions): Promise<string> {
  const launcher = launcherPath(home);
  await writeFile(launcher, launcherText(node, script, process.env.APART_HOME || home !== APART_HOME ? home : undefined), 0o700);
  return launcher;
}

export async function refreshLauncher(options: NativeInstallOptions): Promise<void> {
  if (existsSync(launcherPath(options.home ?? APART_HOME))) await writeLauncher(options);
}

export function hostManifest(launcher: string): string {
  return `${JSON.stringify({
    name: NATIVE_HOST,
    description: "Connects the apart extension to apart on this computer",
    path: launcher,
    type: "stdio",
    allowed_origins: allowedExtensionOrigins().map((origin) => `${origin}/`),
  }, null, 2)}\n`;
}

export async function registerIn(userDataDir: string, launcher: string): Promise<void> {
  await writeFile(path.join(userDataDir, "NativeMessagingHosts", `${NATIVE_HOST}.json`), hostManifest(launcher), 0o600);
}

export async function installNativeHost(options: NativeInstallOptions): Promise<string[]> {
  const launcher = await writeLauncher(options);
  const found = HOST_BROWSERS.map((browser) => ({ browser, dir: defaultUserDataDir(browser) })).filter((item): item is { browser: string; dir: string } => item.dir !== null && existsSync(item.dir));
  if (IS_WINDOWS) {
    const manifest = path.join(path.dirname(launcher), `${NATIVE_HOST}.json`);
    await writeFile(manifest, hostManifest(launcher), 0o600);
    const supported = found.filter((item) => WINDOWS_KEYS[item.browser]);
    await Promise.all(supported.map((item) => new Promise<void>((resolve, reject) => {
      execFile("reg", ["add", `${WINDOWS_KEYS[item.browser]}\\${NATIVE_HOST}`, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"], { windowsHide: true }, (error) => (error ? reject(error) : resolve()));
    })));
    return supported.map((item) => item.browser);
  }
  await Promise.all(found.map((item) => registerIn(item.dir, launcher)));
  return found.map((item) => item.browser);
}

export function nativeHostInstalled(home = APART_HOME): boolean {
  return existsSync(launcherPath(home));
}
