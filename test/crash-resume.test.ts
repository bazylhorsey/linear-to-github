import { describe, expect, it } from "vitest";
import type { Config } from "../src/config";
import { memoryJournal } from "../src/state/journal";
import { FakeGitHub } from "./fake-github";
import type { Snapshot } from "../src/snapshot";
import { manyFilesFixture, migrate, ORG_FIELDS, testConfig } from "./helpers";

interface Scenario {
  name: string;
  repos: string[];
  config: Config;
  snapshot?: Snapshot;
  setup?: (gh: FakeGitHub) => void;
}

const scenarios: Scenario[] = [
  { name: "single repo, native status", repos: ["app"], config: testConfig() },
  { name: "statuses unavailable (GitHub ignores status)", repos: ["app"], config: testConfig(), setup: (gh) => (gh.supportsStatus = false) },
  { name: "org issue fields", repos: ["app"], config: testConfig(), setup: (gh) => (gh.issueFields = ORG_FIELDS) },
  {
    // GitHub accepts the values but drops them: labels must be added after create, and a crash in between must heal.
    name: "org issue fields silently dropped",
    repos: ["app"],
    config: testConfig(),
    setup: (gh) => {
      gh.issueFields = ORG_FIELDS;
      gh.fieldsEnabled = false;
    },
  },
  { name: "fan-out: OPS team to its own repo", repos: ["app", "ops"], config: testConfig({ teamRepos: { OPS: "ops" } }) },
  // More files than fit in one commit, so a crash can land between attachment batches.
  { name: "many attachments (3 commits)", repos: ["app"], config: testConfig(), snapshot: manyFilesFixture(60) },
];

function fresh(s: Scenario) {
  const gh = new FakeGitHub("acme", s.repos);
  s.setup?.(gh);
  return gh;
}

describe.each(scenarios)("crash and resume: $name", async (s) => {
  const gh0 = fresh(s);
  const { result: r0 } = await migrate(gh0, memoryJournal(), s.config, s.snapshot);
  const base = { state: gh0.observable(), writes: gh0.writes };

  it("uninterrupted run succeeds", () => {
    expect(r0.failures).toEqual([]);
    expect(gh0.allIssues()).toHaveLength(6);
  });

  // The test that matters: for every k, die right after GitHub accepts write k
  // (before the journal line lands), resume, and compare with the clean run.
  for (const keepJournal of [true, false]) {
    it(`for every k, crash after write k then resume == uninterrupted (journal ${keepJournal ? "kept" : "lost"})`, async () => {
      for (let k = 1; k <= base.writes; k++) {
        const gh = fresh(s);
        let journal = memoryJournal();
        gh.crashAfterWrite = k;
        await expect(migrate(gh, journal, s.config, s.snapshot), `k=${k}`).rejects.toThrow(/simulated crash/);
        gh.crashAfterWrite = null;
        if (!keepJournal) journal = memoryJournal();
        const { result } = await migrate(gh, journal, s.config, s.snapshot);
        expect(result.failures, `k=${k}`).toEqual([]);
        expect(gh.observable(), `k=${k}`).toEqual(base.state);
      }
    });
  }

  it("a completed migration re-runs with zero writes, with or without the journal", async () => {
    const gh = fresh(s);
    const journal = memoryJournal();
    await migrate(gh, journal, s.config, s.snapshot);
    const before = gh.writes;
    await migrate(gh, journal, s.config, s.snapshot);
    expect(gh.writes).toBe(before);
    // Without the journal, only links remain in the plan (they can't be checked
    // without a read per link); apply checks each one with a read and writes nothing.
    const { plan } = await migrate(gh, memoryJournal(), s.config, s.snapshot);
    expect(new Set(plan.ops.map((o) => o.kind))).toEqual(new Set(["ensureSubIssue", "ensureBlockedBy"]));
    expect(gh.writes).toBe(before);
  });
});

describe("apply details", () => {
  it("re-creates a deleted issue with its status, links and references on the next run", async () => {
    const gh = new FakeGitHub();
    const journal = memoryJournal();
    await migrate(gh, journal);
    const app = gh.repos.get("app")!;
    const eng3 = app.issues.find((i) => i.title === "Fix session store")!;
    gh.deleteIssue("app", eng3.number); // someone deletes a migrated issue

    const { result } = await migrate(gh, journal);
    expect(result.failures).toEqual([]);
    const again = app.issues.find((i) => i.title === "Fix session store")!;
    expect(again.number).not.toBe(eng3.number);
    expect(again).toMatchObject({ status: "Backlog", assignees: ["bob-gh"] });
    expect(app.comments.filter((c) => c.issueNumber === again.number)).toHaveLength(1);
    const eng1 = app.issues.find((i) => i.title === "Epic: login revamp")!;
    expect(app.blockedBy.get(eng1.number)).toEqual([again.id]); // ENG-3 blocks ENG-1
    expect(eng1.body).toContain(`tracked in #${again.number}`);
    expect(eng1.body).not.toContain(`#${eng3.number} `);
    const dup = app.issues.find((i) => i.title === "Fix session store (again)")!;
    expect(dup.duplicateOf).toBe(again.id);
  });

  it("an ambiguous 502 on create doesn't duplicate the issue", async () => {
    const probe = new FakeGitHub();
    const { plan } = await migrate(probe, memoryJournal());
    const firstIssue = plan.ops.findIndex((o) => o.kind === "ensureIssue");
    const writesBefore = plan.ops.slice(0, firstIssue).reduce((n, op) => n + (op.kind === "ensureFiles" ? op.files.length + 3 : 1), 0);

    const gh = new FakeGitHub();
    gh.failWrite = { at: writesBefore + 1, status: 502, applyFirst: true };
    const { result } = await migrate(gh, memoryJournal());
    expect(result.failures).toEqual([]);
    expect(gh.observable()).toEqual(probe.observable());
  });

  it("native status is set after assignees, and duplicates point at their original", async () => {
    const gh = new FakeGitHub();
    const { result } = await migrate(gh, memoryJournal());
    expect(result.nativeStatus).toBe(true);
    const byTitle = Object.fromEntries(gh.allIssues().map((i) => [i.title, i]));
    // assigned on create (which bumps to Todo), then set back to Backlog
    expect(byTitle["Fix session store"]).toMatchObject({ status: "Backlog", assignees: ["bob-gh"] });
    expect(byTitle["Epic: login revamp"]).toMatchObject({ status: "In review" });
    expect(byTitle["Password reset email"]).toMatchObject({ status: "Done", state: "closed", stateReason: "completed" });
    expect(byTitle["Fix session store (again)"]).toMatchObject({ status: "Duplicate", stateReason: "duplicate", duplicateOf: byTitle["Fix session store"]!.id });
  });

  it("detects that GitHub ignored status and falls back to state_reason + label", async () => {
    const gh = new FakeGitHub();
    gh.supportsStatus = false;
    const { result } = await migrate(gh, memoryJournal());
    expect(result.failures).toEqual([]);
    expect(result.nativeStatus).toBe(false);
    const byTitle = Object.fromEntries(gh.allIssues().map((i) => [i.title, i]));
    expect(byTitle["Epic: login revamp"]!.labels).toContain("status: In Review");
    expect(byTitle["Fix session store"]!.labels).toContain("status: Backlog");
    expect(byTitle["Won't do"]).toMatchObject({ state: "closed", stateReason: "not_planned" });
    expect(byTitle["Fix session store (again)"]).toMatchObject({ state: "closed", stateReason: "duplicate" });
  });

  it("statusMode native fails loudly when statuses aren't available", async () => {
    const gh = new FakeGitHub();
    gh.supportsStatus = false;
    const { result } = await migrate(gh, memoryJournal(), testConfig({ statusMode: "native" }));
    expect(result.failures.length).toBe(6);
    expect(result.failures[0]!.error).toMatch(/aren't available/);
  });

  it("sets org issue fields instead of priority/estimate labels", async () => {
    const gh = new FakeGitHub();
    gh.issueFields = ORG_FIELDS;
    const { result } = await migrate(gh, memoryJournal());
    expect(result.issueFields).toBe(true);
    const eng1 = gh.allIssues().find((i) => i.title === "Epic: login revamp")!;
    expect(eng1.fields).toEqual({ 1: "High", 2: 5, 3: "2026-01-10", 4: "2026-12-01" });
    expect(eng1.labels.some((l) => l.startsWith("priority:") || l.startsWith("estimate:"))).toBe(false);
  });

  it("falls back to labels when GitHub silently drops field values", async () => {
    const gh = new FakeGitHub();
    gh.issueFields = ORG_FIELDS;
    gh.fieldsEnabled = false;
    const { result } = await migrate(gh, memoryJournal());
    expect(result.failures).toEqual([]);
    expect(result.issueFields).toBe(false);
    const byTitle = Object.fromEntries(gh.allIssues().map((i) => [i.title, i]));
    expect(byTitle["Epic: login revamp"]!.labels).toEqual(expect.arrayContaining(["priority: high", "estimate: 5"]));
    expect(byTitle["Won't do"]!.labels).toEqual(expect.arrayContaining(["priority: low", "estimate: 1"]));
  });

  it("falls back to labels for one issue when GitHub rejects a field value", async () => {
    const gh = new FakeGitHub();
    // Plan sees "High", GitHub only knows "Hi" by the time we write: 422 on create.
    gh.issueFields = ORG_FIELDS;
    const origCreate = gh.createIssue.bind(gh);
    let first = true;
    gh.createIssue = (repo, i) => {
      if (first && i.issue_field_values?.length) {
        first = false;
        gh.writes++;
        return Promise.reject(Object.assign(new Error("Invalid option"), { status: 422 }));
      }
      return origCreate(repo, i);
    };
    const { result } = await migrate(gh, memoryJournal());
    expect(result.failures).toEqual([]);
    const eng1 = gh.allIssues().find((i) => i.title === "Epic: login revamp")!;
    expect(eng1.labels).toEqual(expect.arrayContaining(["priority: high", "estimate: 5"]));
    expect(gh.allIssues()).toHaveLength(6);
  });

  it("fans out by team and writes cross-repo references as owner/repo#N", async () => {
    const gh = new FakeGitHub("acme", ["app", "ops"]);
    const { result } = await migrate(gh, memoryJournal(), testConfig({ teamRepos: { OPS: "ops" } }));
    expect(result.failures).toEqual([]);
    const ops = gh.repos.get("ops")!;
    expect(ops.issues.map((i) => i.title)).toEqual(["Rotate prod credentials"]);
    // OPS-1 is a sub-issue of ENG-1 (cross-repo, same owner) and mentions ENG-3
    const eng1 = gh.repos.get("app")!.issues.find((i) => i.title === "Epic: login revamp")!;
    expect(gh.repos.get("app")!.subIssues.get(eng1.number)).toContain(ops.issues[0]!.id);
    expect(ops.issues[0]!.body).toMatch(/acme\/app#3/);
    expect(eng1.body).toMatch(/acme\/ops#1/);
    // labels/milestones are created in the repo that uses them
    expect(ops.labels.map((l) => l.name)).toContain("priority: urgent");
  });
});
