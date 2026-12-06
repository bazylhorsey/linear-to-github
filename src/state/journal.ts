import { closeSync, existsSync, fsyncSync, openSync, readFileSync, truncateSync, writeSync } from "node:fs";

/**
 * Append-only JSONL: one line per completed op, fsynced before the next write.
 * It's the fast path for "already done". It is *not* the only defence against
 * duplicates. A crash between a GitHub write and the append is covered by the
 * hidden markers that reconcile finds.
 */

export interface JournalEntry {
  op: string;
  at: string; // ISO time
  /** Number of GitHub writes the op performed. */
  writes: number;
  /** opHash() of the op as applied; a changed op (e.g. after --refresh) runs again. */
  hash?: string;
  result?: { number?: number; id?: number; repo?: string };
}

export interface Journal {
  entries(): readonly JournalEntry[];
  done(): Set<string>;
  append(e: JournalEntry): void;
  close(): void;
}

export function openJournal(path: string): Journal {
  const entries: JournalEntry[] = [];
  let raw = existsSync(path) ? readFileSync(path, "utf8") : "";
  // Every complete entry ends in "\n". Anything after the last newline is a
  // write torn by a crash: drop it from the file so it can't end up mid-journal.
  const torn = raw.slice(raw.lastIndexOf("\n") + 1);
  if (torn) {
    raw = raw.slice(0, raw.length - torn.length);
    truncateSync(path, Buffer.byteLength(raw));
  }
  for (const [i, line] of raw.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as JournalEntry);
    } catch (err) {
      throw new Error(`Corrupt journal ${path} at line ${i + 1}: ${(err as Error).message}`);
    }
  }
  const fd = openSync(path, "a");
  return {
    entries: () => entries,
    done: () => new Set(entries.map((e) => e.op)),
    append(e) {
      writeSync(fd, JSON.stringify(e) + "\n");
      fsyncSync(fd);
      entries.push(e);
    },
    close: () => closeSync(fd),
  };
}

/** In-memory journal for tests and dry runs. */
export function memoryJournal(initial: JournalEntry[] = []): Journal {
  const entries = [...initial];
  return {
    entries: () => entries,
    done: () => new Set(entries.map((e) => e.op)),
    append: (e) => void entries.push(e),
    close: () => {},
  };
}
