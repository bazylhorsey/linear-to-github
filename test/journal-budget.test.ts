import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WriteBudget, type Clock } from "../src/github/write-budget";
import { openJournal } from "../src/state/journal";

describe("journal", () => {
  it("survives a torn final line and keeps appending cleanly", () => {
    const path = join(mkdtempSync(join(tmpdir(), "l2g-")), "journal.jsonl");
    const j = openJournal(path);
    j.append({ op: "issue:a", at: "t", writes: 1 });
    j.close();
    appendFileSync(path, '{"op":"issue:b","at":"t","wri');
    const j2 = openJournal(path);
    expect([...j2.done()]).toEqual(["issue:a"]);
    j2.append({ op: "issue:c", at: "t", writes: 1 });
    j2.close();
    expect([...openJournal(path).done()]).toEqual(["issue:a", "issue:c"]);
    expect(readFileSync(path, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
  });
});

describe("write budget", () => {
  function fakeClock(): Clock & { t: number } {
    const c = { t: 0, now: () => c.t, sleep: async (ms: number) => void (c.t += ms) };
    return c;
  }

  it("never exceeds the per-minute or per-hour budget", async () => {
    const clock = fakeClock();
    const b = new WriteBudget({ perMinute: 80, perHour: 500 }, clock);
    const stamps: number[] = [];
    for (let i = 0; i < 1100; i++) {
      await b.take();
      stamps.push(clock.t);
    }
    for (const [i, t] of stamps.entries()) {
      expect(stamps.filter((s) => s > t - 60_000 && s <= t).length, `minute ending write ${i}`).toBeLessThanOrEqual(80);
      expect(stamps.filter((s) => s > t - 3_600_000 && s <= t).length).toBeLessThanOrEqual(500);
    }
    // 1,100 writes at 500/hour: the 1,001st write can't start before 2 hours
    expect(stamps[1000]).toBeGreaterThanOrEqual(2 * 3_600_000);
  });

  it("counts writes from a previous run", async () => {
    const clock = fakeClock();
    clock.t = 10 * 60_000;
    const b = new WriteBudget({ perMinute: 80, perHour: 500 }, clock, Array.from({ length: 500 }, (_, i) => i * 1000));
    await b.take();
    expect(clock.t).toBeGreaterThanOrEqual(3_600_000);
  });
});
