/**
 * Regression tests for the findings of the 0.1.0 audit. Each one failed (or
 * would have) against 0.1.0.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoMappingConflicts } from "../src/apply";
import { mergeConfig, targetRepos } from "../src/config";
import { WriteBudget } from "../src/github/write-budget";
import { safeDecode, snapshotCovers } from "../src/linear/extract";
import { LinearClient } from "../src/linear/client";
import { parseMarker, marker } from "../src/plan/markdown";
import { plan } from "../src/plan/planner";
import { memoryJournal } from "../src/state/journal";
import { acquireLock, releaseLock } from "../src/state/lock";
import { FakeGitHub } from "./fake-github";
import { fixture, migrate, ORG_FIELDS, testConfig } from "./helpers";

const now = "2026-12-01T00:00:00.000Z";
const byTitle = (gh: FakeGitHub) => Object.fromEntries(gh.allIssues().map((i) => [i.title, i]));

/** Make the first create of the issue titled `title` fail with `status`. */
function failCreateOnce(gh: FakeGitHub, title: string, status = 422) {
  const orig = gh.createIssue.bind(gh);
  let failed = false;
  gh.createIssue = (repo, i) => {
    if (!failed && i.title === title) {
      failed = true;
      gh.writes++;
      return Promise.reject(Object.assign(new Error(`HTTP ${status}`), { status }));
    }
    return orig(repo, i);
  };
}

describe("journal and resume", () => {
  it("keeps a cross-reference rewrite pending until the referenced issue exists", async () => {
    const gh = new FakeGitHub();
    failCreateOnce(gh, "Fix session store"); // ENG-3
    const journal = memoryJournal();
    const r1 = await migrate(gh, journal);
    expect(r1.result.failures.map((f) => f.op)).toEqual(expect.arrayContaining(["issue:00000000-0000-4000-8000-000000000003", "body:00000000-0000-4000-8000-000000000001"]));

    const r2 = await migrate(gh, journal);
    expect(r2.result.failures).toEqual([]);
    const issues = byTitle(gh);
    const eng3 = issues["Fix session store"]!;
    expect(issues["Epic: login revamp"]!.body).toContain(`tracked in #${eng3.number}`);
    expect(issues["Rotate prod credentials"]!.body).toContain(`before #${eng3.number} ships`);
  });

  it("propagates a Linear state change picked up by --refresh, even with the journal kept", async () => {
    for (const supportsStatus of [true, false]) {
      const gh = new FakeGitHub();
      gh.supportsStatus = supportsStatus;
      const journal = memoryJournal();
      await migrate(gh, journal);
      expect(byTitle(gh)["Won't do"]).toMatchObject({ state: "closed", stateReason: "not_planned" });

      const refreshed = fixture();
      refreshed.issues[4]!.state = { name: "Done", type: "completed" }; // ENG-5: canceled → done
      const { result } = await migrate(gh, journal, testConfig(), refreshed);
      expect(result.failures).toEqual([]);
      // Fallback mode needs reopen + close: GitHub ignores state_reason unless the state changes.
      expect(byTitle(gh)["Won't do"], `statuses ${supportsStatus}`).toMatchObject({ state: "closed", stateReason: "completed" });
    }
  });

  it("refuses to resume when the team → repo mapping changed", async () => {
    const gh = new FakeGitHub("acme", ["app", "ops"]);
    const journal = memoryJournal();
    await migrate(gh, journal, testConfig({ teamRepos: { OPS: "ops" } }));
    expect(repoMappingConflicts(journal, fixture(), testConfig({ teamRepos: { OPS: "ops" } }))).toEqual([]);
    expect(repoMappingConflicts(journal, fixture(), testConfig())).toEqual(["OPS-1 was migrated to acme/ops but would now go to acme/app"]);
    // Excluding the team from this run is fine.
    expect(repoMappingConflicts(journal, fixture(), testConfig({ teams: ["ENG"] }))).toEqual([]);
  });
});

describe("edits made on GitHub", () => {
  it("doesn't overwrite a body someone edited; still rewrites untouched ones", async () => {
    const gh = new FakeGitHub();
    failCreateOnce(gh, "Fix session store");
    const journal = memoryJournal();
    await migrate(gh, journal);

    const eng1 = byTitle(gh)["Epic: login revamp"]!;
    eng1.body = eng1.body.replace("cc Bob Roe", "cc Bob Roe (done!)"); // a teammate's edit

    const { result } = await migrate(gh, journal);
    expect(result.failures).toEqual([]);
    expect(result.edited).toEqual([eng1.htmlUrl]);
    expect(eng1.body).toContain("(done!)");
    expect(eng1.body).toContain("tracked in ENG-3"); // left alone
    const eng3 = byTitle(gh)["Fix session store"]!;
    expect(byTitle(gh)["Rotate prod credentials"]!.body).toContain(`before #${eng3.number} ships`);
  });

  it("adds the fallback status label without dropping labels added after create", async () => {
    const gh = new FakeGitHub();
    gh.supportsStatus = false;
    gh.afterCreate = (_repo, issue) => issue.labels.push("needs-triage"); // e.g. a labelling workflow
    await migrate(gh, memoryJournal());
    const issues = byTitle(gh);
    expect(issues["Fix session store"]!.labels).toEqual(expect.arrayContaining(["needs-triage", "status: Backlog"]));
    expect(issues["Epic: login revamp"]!.labels).toEqual(expect.arrayContaining(["needs-triage", "status: In Review"]));
  });
});

describe("issue fields", () => {
  it("a rejected value only affects that issue", async () => {
    const gh = new FakeGitHub();
    gh.issueFields = ORG_FIELDS;
    failCreateOnce(gh, "Epic: login revamp");
    const { result } = await migrate(gh, memoryJournal());
    expect(result.failures).toEqual([]);
    expect(result.issueFields).toBe(true);
    const issues = byTitle(gh);
    expect(issues["Epic: login revamp"]!.labels).toEqual(expect.arrayContaining(["priority: high", "estimate: 5"]));
    expect(issues["Fix session store"]!.fields).toEqual({ 1: "Urgent" });
    expect(issues["Fix session store"]!.labels).not.toContain("priority: urgent");
  });
});

describe("attachments", () => {
  it("creates the attachments repo as private when any target repo is private", async () => {
    const gh = new FakeGitHub("acme", []);
    gh.addRepo("app", false, "public");
    gh.addRepo("secops", false, "private");
    const { result } = await migrate(gh, memoryJournal(), testConfig({ teamRepos: { OPS: "secops" } }));
    expect(result.failures).toEqual([]);
    expect(gh.createdRepos).toEqual([{ name: "app-attachments", private: true, visibility: "private" }]);
  });

  it("won't upload into an existing attachments repo that's more visible than a target repo", async () => {
    const gh = new FakeGitHub("acme", ["app"]); // private
    gh.addRepo("app-attachments", true, "public");
    const { plan: p } = await migrate(gh, memoryJournal());
    expect(p.warnings.map((w) => w.code)).toContain("attachments-visibility");
    expect(p.ops.some((o) => o.kind === "ensureFiles")).toBe(false);
    expect(byTitle(gh)["Epic: login revamp"]!.body).toContain("https://uploads.linear.app/aaaa/bbbb/screen.png");
  });

  it("won't create the attachments repo under the token's user when the owner is someone else", async () => {
    const gh = new FakeGitHub("alice", ["app"], "User");
    gh.login = "migrator";
    const { result } = await migrate(gh, memoryJournal(), { ...testConfig(), owner: "alice" });
    expect(result.failures.find((f) => f.op === "attachments:repo")?.error).toMatch(/token belongs to migrator/);
    expect(gh.createdRepos).toEqual([]);

    const own = new FakeGitHub("alice", ["app"], "User");
    own.login = "alice";
    const r2 = await migrate(own, memoryJournal(), { ...testConfig(), owner: "alice" });
    expect(r2.result.failures).toEqual([]);
    expect(own.createdRepos).toHaveLength(1);
  });

  it("uploads into a different, existing attachments repo after attachmentsRepo is changed", async () => {
    const gh = new FakeGitHub();
    const journal = memoryJournal();
    await migrate(gh, journal);
    gh.addRepo("shared-files", true); // already exists, e.g. created by an admin
    const s = fixture();
    s.issues.push({ ...s.issues[1]!, id: "20000000-0000-4000-8000-000000000001", identifier: "ENG-9", number: 9, title: "Added after the switch", description: "![x](https://uploads.linear.app/aaaa/bbbb/screen.png)", parentId: null, labelIds: [], comments: [], createdAt: "2026-03-01T00:00:00.000Z" });

    const { result } = await migrate(gh, journal, testConfig({ attachmentsRepo: "shared-files" }), s);
    expect(result.failures).toEqual([]);
    expect(byTitle(gh)["Added after the switch"]!.body).toContain("/shared-files/blob/HEAD/1111");
    expect([...gh.repos.get("shared-files")!.files!.keys()]).toContain(`${"1".repeat(64)}/screen.png`);
  });

  it("keeps emoji filenames intact when shortening them", () => {
    const s = fixture();
    s.files[0]!.filename = "😀".repeat(200) + ".png";
    const p = plan({ snapshot: s, config: testConfig(), state: null, done: new Map(), assignable: null, now });
    const files = p.ops.flatMap((o) => (o.kind === "ensureFiles" ? o.files : []));
    const emoji = files.find((f) => f.path.includes("😀"))!;
    expect([...emoji.path.split("/")[1]!].length).toBe(120);
    expect(() => encodeURIComponent(emoji.path)).not.toThrow();
  });

  it("decodes filenames with a literal %", () => {
    expect(safeDecode("100%.png")).toBe("100%.png");
    expect(safeDecode("a%20b.png")).toBe("a b.png");
  });
});

describe("planner limits and details", () => {
  it("links at most 100 sub-issues per parent and notes the rest in their footers", () => {
    const s = fixture();
    const parent = s.issues[0]!;
    for (let i = 0; i < 101; i++) {
      s.issues.push({ ...s.issues[1]!, id: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`, identifier: `ENG-${100 + i}`, number: 100 + i, parentId: parent.id, createdAt: `2026-02-01T00:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`, comments: [] });
    }
    const p = plan({ snapshot: s, config: testConfig(), state: null, done: new Map(), assignable: null, now });
    expect(p.ops.filter((o) => o.kind === "ensureSubIssue" && o.parent === parent.id)).toHaveLength(100);
    expect(p.warnings.filter((w) => w.code === "sub-issue-limit")).toHaveLength(1);
    const over = p.ops.filter((o) => o.kind === "ensureIssue" && o.body.includes("sub-issue of"));
    expect(over).toHaveLength(3); // ENG-2 + OPS-1 + 101 new = 103 children → 3 over the limit
  });

  it("warns about a truncated label once, not once per issue", () => {
    const s = fixture();
    s.labels[0]!.name = "x".repeat(60);
    s.issues[2]!.labelIds = ["l-bug"];
    const p = plan({ snapshot: s, config: testConfig(), state: null, done: new Map(), assignable: null, now });
    expect(p.warnings.filter((w) => w.code === "label-truncated")).toHaveLength(1);
  });

  it("sends milestone due dates at noon UTC so GitHub (Pacific time) keeps the date", async () => {
    const gh = new FakeGitHub();
    await migrate(gh, memoryJournal());
    expect(gh.repos.get("app")!.milestones[0]).toMatchObject({ title: "Launch", dueOn: "2026-12-01T12:00:00Z" });
  });

  it("uses the last marker in a body (ours), not one quoted in the description", () => {
    const a = "00000000-0000-4000-8000-00000000000a";
    const b = "00000000-0000-4000-8000-00000000000b";
    expect(parseMarker(`quoting: ${marker(a)}\n\n${marker(b)}`)).toBe(b);
  });
});

describe("config and CLI helpers", () => {
  it("merges a partial writeBudget instead of dropping the other limit", () => {
    expect(mergeConfig("o", "r", { writeBudget: { perMinute: 30 } as never }).writeBudget).toEqual({ perMinute: 30, perHour: 500 });
    expect(() => mergeConfig("o", "r", { writeBudget: { perMinute: 0, perHour: 5 } })).toThrow(/positive/);
  });

  it("only reconciles team repos for teams in this run", () => {
    expect(targetRepos(testConfig({ teamRepos: { OPS: "ops" }, teams: ["ENG"] }))).toEqual(["app"]);
    expect(targetRepos(testConfig({ teamRepos: { OPS: "ops" } }))).toEqual(["app", "ops"]);
  });

  it("re-extracts when the cached snapshot doesn't cover the requested teams", () => {
    const s = fixture();
    expect(snapshotCovers({ ...s, teams: null }, ["OPS"])).toBe(true);
    expect(snapshotCovers({ ...s, teams: ["ENG"] }, ["ENG"])).toBe(true);
    expect(snapshotCovers({ ...s, teams: ["ENG"] }, ["OPS"])).toBe(false);
    expect(snapshotCovers({ ...s, teams: ["ENG"] }, [])).toBe(false); // all teams wanted
    expect(snapshotCovers({ ...s, teams: undefined }, [])).toBe(false); // 0.1.0 snapshot: unknown
  });

  it("lets only one apply hold the lock; a dead holder's lock is taken over", () => {
    const path = join(mkdtempSync(join(tmpdir(), "l2g-lock-")), "apply.lock");
    expect(acquireLock(path, process.pid)).toBeNull();
    expect(acquireLock(path, 1234567)).toBe(process.pid); // we're alive
    releaseLock(path, process.pid);
    expect(acquireLock(path, 2_147_483_646)).toBeNull(); // free again
    expect(acquireLock(path, process.pid)).toBeNull(); // holder 2147483646 isn't running: stale
    releaseLock(path, process.pid);
  });

  it("reports every write to the budget's log hook", async () => {
    const t = { now: 0 };
    const seen: number[] = [];
    const b = new WriteBudget({ perMinute: 10, perHour: 100 }, { now: () => t.now, sleep: async (ms) => void (t.now += ms) }, [], (ts) => seen.push(ts));
    await b.take();
    await b.take();
    expect(seen).toEqual([0, 0]);
  });

  it("retries Linear requests after a network error", async () => {
    let calls = 0;
    const client = new LinearClient({
      apiKey: "k",
      clock: { now: () => 0, sleep: async () => {} },
      fetch: (async () => {
        if (++calls === 1) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await client.query("{ ok }")).toEqual({ ok: true });
    expect(calls).toBe(2);
  });
});
