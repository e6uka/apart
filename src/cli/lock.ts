import fs from "node:fs/promises";

export interface Lock {
  release: () => Promise<void>;
}

export interface LockOptions {
  staleMs?: number;
  isAlive?: (pid: number) => boolean;
  pid?: number;
  now?: () => number;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function acquireLock(file: string, options: LockOptions = {}): Promise<Lock | null> {
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? processAlive;
  const staleMs = options.staleMs ?? 30_000;
  const now = options.now ?? Date.now;
  for (let round = 0; round < 2; round++) {
    try {
      const handle = await fs.open(file, "wx");
      await handle.writeFile(String(pid));
      await handle.close();
      return {
        release: async () => {
          const owner = await fs.readFile(file, "utf8").catch(() => null);
          if (owner === String(pid)) await fs.rm(file, { force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const [owner, stat] = await Promise.all([fs.readFile(file, "utf8").catch(() => null), fs.stat(file).catch(() => null)]);
    if (!stat) continue;
    const ownerPid = Number(owner);
    const aged = now() - stat.mtimeMs > staleMs;
    const stale = Number.isInteger(ownerPid) && ownerPid > 0 ? !isAlive(ownerPid) || aged : aged;
    if (!stale) return null;
    if ((await fs.readFile(file, "utf8").catch(() => null)) !== owner) return null;
    await fs.rm(file, { force: true });
  }
  return null;
}
