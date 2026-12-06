import { describe, expect, it } from "vitest";
import { etaHours, plan } from "../src/plan/planner";
import { planSummary } from "../src/report";
import { fixture, testConfig } from "./helpers";

const now = "2026-12-01T00:00:00.000Z";

describe("planner", () => {
  it("matches the golden plan for an empty repo", async () => {
    const p = plan({ snapshot: fixture(), config: testConfig(), state: null, done: new Set(), assignable: null, now });
    await expect(JSON.stringify(p, null, 2) + "\n").toMatchFileSnapshot("./golden/plan.empty-repo.json");
  });

  it("matches the golden plan with cycles as milestones and @-mentions", async () => {
    const p = plan({ snapshot: fixture(), config: testConfig({ milestoneSource: "cycle", mentions: "at", titlePrefix: true, attachments: "none" }), state: null, done: new Set(), assignable: new Set(["alice-gh"]), now });
    await expect(JSON.stringify(p, null, 2) + "\n").toMatchFileSnapshot("./golden/plan.cycles.json");
  });

  it("is deterministic and orders ops by phase", () => {
    const input = { snapshot: fixture(), config: testConfig(), state: null, done: new Set<string>(), assignable: null, now };
    const p = plan(input);
    expect(plan(input)).toEqual(p);
    const phase = (k: string) => ["ensureLabel", "ensureMilestone", "ensureAttachmentRepo", "ensureFiles", "ensureIssue|ensureComment", "ensureSubIssue|ensureBlockedBy", "ensureIssueBody|ensureCommentBody", "ensureState"].findIndex((g) => g.split("|").includes(k));
    const phases = p.ops.map((o) => phase(o.kind));
    expect(phases).toEqual([...phases].sort((a, b) => a - b));
    // duplicate's state op comes last
    expect(p.ops.at(-1)).toMatchObject({ kind: "ensureState", target: { status: "Duplicate" } });
  });

  it("skips journaled ops and reports the ETA", () => {
    const full = plan({ snapshot: fixture(), config: testConfig(), state: null, done: new Set(), assignable: null, now });
    const p = plan({ snapshot: fixture(), config: testConfig(), state: null, done: new Set(full.ops.slice(0, 5).map((o) => o.id)), assignable: null, now });
    expect(p.ops).toEqual(full.ops.slice(5));
    expect(p.eta.hours).toBe(0); // well under both windows
  });

  it("estimates wall-clock time from the sliding windows", () => {
    expect(etaHours(80, 80, 500)).toBe(0);
    expect(etaHours(81, 80, 500)).toBeCloseTo(1 / 60);
    expect(etaHours(500, 80, 500)).toBeCloseTo(6 / 60);
    // the 1,000-issue example: ~11,000 writes ≈ 22 hours
    expect(etaHours(11_000, 80, 500)).toBeCloseTo(21 + 6 / 60);
  });

  it("warns about unmapped and unassignable users and oversized files", () => {
    const s = fixture();
    s.files[0]!.size = 200 * 1024 * 1024;
    const p = plan({ snapshot: s, config: testConfig(), state: null, done: new Set(), assignable: new Set(["alice-gh"]), now });
    const codes = p.warnings.map((w) => w.code);
    expect(codes).toContain("unmapped-user"); // carol
    expect(codes).toContain("unassignable-user"); // bob-gh
    expect(codes).toContain("oversized-file");
    const eng1 = p.ops.find((o) => o.kind === "ensureIssue" && o.identifier === "ENG-1");
    expect(eng1 && "body" in eng1 && eng1.body).toContain("https://uploads.linear.app/aaaa/bbbb/screen.png");
  });
});

describe("dry-run summary", () => {
  it("shows counts, warnings and the ETA", async () => {
    const p = plan({ snapshot: fixture(), config: testConfig(), state: null, done: new Set(), assignable: new Set(["alice-gh"]), now });
    await expect(planSummary(p) + "\n").toMatchFileSnapshot("./golden/summary.txt");
  });
});
