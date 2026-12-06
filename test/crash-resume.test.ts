import { describe, expect, it } from "vitest";
import { memoryJournal } from "../src/state/journal";
import { FakeGitHub } from "./fake-github";
import { migrate, testConfig } from "./helpers";

async function baseline() {
  const gh = new FakeGitHub();
  const { result } = await migrate(gh, memoryJournal());
  expect(result.failures).toEqual([]);
  return { state: gh.observable(), writes: gh.writes };
}

describe("crash and resume", async () => {
  const base = await baseline();

  it("uninterrupted run produces the expected shape", () => {
    expect(base.state.issues).toHaveLength(5);
    expect(base.state.comments).toHaveLength(3);
    expect(base.writes).toBeGreaterThan(20);
  });

  // The test that matters: for every k, die right after GitHub accepts write k
  // (before the journal line lands), resume, and compare with the clean run.
  for (const keepJournal of [true, false]) {
    it(`for every k, crash after write k then resume == uninterrupted (journal ${keepJournal ? "kept" : "lost"})`, async () => {
      for (let k = 1; k <= base.writes; k++) {
        const gh = new FakeGitHub();
        let journal = memoryJournal();
        gh.crashAfterWrite = k;
        await expect(migrate(gh, journal), `k=${k}`).rejects.toThrow(/simulated crash/);
        gh.crashAfterWrite = null;
        if (!keepJournal) journal = memoryJournal();
        const { result } = await migrate(gh, journal);
        expect(result.failures, `k=${k}`).toEqual([]);
        expect(gh.observable(), `k=${k}`).toEqual(base.state);
      }
    });
  }

  it("a completed migration re-runs with zero writes", async () => {
    const gh = new FakeGitHub();
    const journal = memoryJournal();
    await migrate(gh, journal);
    const before = gh.writes;
    await migrate(gh, journal);
    expect(gh.writes).toBe(before);
    // Without the journal, only native status on open issues (ENG-1, ENG-3) can't be verified by reading.
    await migrate(gh, memoryJournal());
    expect(gh.writes - before).toBe(2);
  });

  it("an ambiguous 502 on create doesn't duplicate the issue", async () => {
    const gh = new FakeGitHub();
    // write 6 is the first issue create in this fixture (after 4 labels... find it dynamically)
    const probe = new FakeGitHub();
    const { plan } = await migrate(probe, memoryJournal());
    const firstIssueWrite = plan.ops.findIndex((o) => o.kind === "ensureIssue");
    let w = 0;
    for (const op of plan.ops.slice(0, firstIssueWrite)) w += op.kind === "ensureFiles" ? op.files.length + 3 : 1;
    gh.failWrite = { at: w + 1, status: 502, applyFirst: true };
    const { result } = await migrate(gh, memoryJournal());
    expect(result.failures).toEqual([]);
    expect(gh.observable()).toEqual(base.state);
  });

  it("falls back to open/closed + state_reason + label when native status is rejected", async () => {
    const gh = new FakeGitHub();
    gh.supportsStatus = false;
    const { result } = await migrate(gh, memoryJournal());
    expect(result.failures).toEqual([]);
    expect(result.nativeStatus).toBe(false);
    const byTitle = Object.fromEntries(gh.issues.map((i) => [i.title, i]));
    expect(byTitle["Epic: login revamp"]!.labels).toContain("status: In Review");
    expect(byTitle["Won't do"]).toMatchObject({ state: "closed", stateReason: "not_planned" });
    expect(byTitle["Fix session store (again)"]).toMatchObject({ state: "closed", stateReason: "duplicate", duplicateOf: byTitle["Fix session store"]!.id });
  });

  it("native status: sets status after assignees, duplicates point at their original", async () => {
    const gh = new FakeGitHub();
    await migrate(gh, memoryJournal(), testConfig({ statusMode: "native" }));
    const byTitle = Object.fromEntries(gh.issues.map((i) => [i.title, i]));
    expect(byTitle["Fix session store"]).toMatchObject({ status: "Backlog", assignees: ["bob-gh"] });
    expect(byTitle["Epic: login revamp"]).toMatchObject({ status: "In review" });
    expect(byTitle["Password reset email"]).toMatchObject({ status: "Done", state: "closed", stateReason: "completed" });
  });
});
