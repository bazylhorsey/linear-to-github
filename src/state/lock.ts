import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";

/**
 * One apply per working directory at a time: two concurrent runs would both
 * see an issue as missing and both create it. Returns null once the lock is
 * held (released when the process exits), or the pid of the run holding it.
 * A lock left by a run that crashed (dead pid) is taken over.
 */
export function acquireLock(path: string, pid = process.pid): number | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(pid));
      closeSync(fd);
      process.once("exit", () => releaseLock(path, pid));
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const holder = Number(readFileSync(path, "utf8"));
      if (holder && holder !== pid && pidAlive(holder)) return holder;
      unlinkSync(path); // stale
    }
  }
  throw new Error(`couldn't lock ${path}`);
}

export function releaseLock(path: string, pid = process.pid): void {
  try {
    if (readFileSync(path, "utf8") === String(pid)) unlinkSync(path);
  } catch {
    // already gone
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
