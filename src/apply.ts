import type { Config } from "./config";
import { renderTemplate, sameBody, parseMarker } from "./plan/markdown";
import type { Op, Plan } from "./plan/ops";
import { errorStatus, type GhError, type GhIssue, type GitHubReader, type GitHubWriter, type RepoState } from "./github/types";
import type { Journal, JournalEntry } from "./state/journal";

/**
 * Serial executor. One write at a time: the hourly write budget caps
 * throughput anyway, and serial execution keeps ordering trivially correct.
 *
 * Every op is an "ensure": it checks reconciled state first, and treats
 * "already exists" responses as success. Ops already in the journal are
 * skipped without a check.
 */

export interface ApplyOptions {
  plan: Plan;
  config: Config;
  state: RepoState;
  reader: GitHubReader;
  writer: GitHubWriter;
  journal: Journal;
  /** Bytes of a snapshot file by sha256. */
  readFile: (sha256: string) => Buffer;
  log?: (line: string) => void;
  now?: () => string;
}

export interface ApplyResult {
  completed: number;
  skipped: number;
  failures: { op: string; error: string }[];
  nativeStatus: boolean | null;
}

class OpError extends Error {}

export async function apply(o: ApplyOptions): Promise<ApplyResult> {
  const { plan, config, state, reader, writer, journal } = o;
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date().toISOString());
  const done = effectiveDone(journal, state);
  const result: ApplyResult = { completed: 0, skipped: 0, failures: [], nativeStatus: config.statusMode === "native" ? true : config.statusMode === "fallback" ? false : null };
  const htmlBase = `https://github.com/${config.owner}/${config.repo}/issues/`;
  /** Issues that existed before this run; links between them may already be in place. */
  const preexisting = new Set(state.issues.keys());

  const issueOf = (uuid: string, what: string): GhIssue => {
    const i = state.issues.get(uuid);
    if (!i) throw new OpError(`${what} has not been migrated (an earlier op failed?)`);
    return i;
  };
  const render = (template: string) =>
    renderTemplate(template, (uuid) => {
      const i = state.issues.get(uuid);
      return i && { number: i.number, htmlUrl: i.htmlUrl || htmlBase + i.number };
    });

  /** Run a create; if the outcome is ambiguous (5xx / network), look for our marker before retrying. */
  async function createVerified<T>(create: () => Promise<T>, find: () => Promise<T | undefined>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await create();
      } catch (err) {
        const status = errorStatus(err);
        if ((err as GhError).fatal || (status !== undefined && status < 500) || attempt >= 3) throw err;
        const found = await find();
        if (found) return found;
      }
    }
  }

  async function run(op: Op): Promise<Omit<JournalEntry, "op" | "at">> {
    switch (op.kind) {
      case "ensureLabel": {
        if (state.labels.has(op.name.toLowerCase())) return { writes: 0 };
        try {
          await writer.createLabel(op.name, op.color, op.description);
        } catch (err) {
          if (errorStatus(err) !== 422) throw err; // 422 = already_exists (case-insensitive match)
        }
        state.labels.add(op.name.toLowerCase());
        return { writes: 1 };
      }

      case "ensureMilestone": {
        if (state.milestones.has(op.title)) return { writes: 0 };
        try {
          const m = await writer.createMilestone({ title: op.title, description: op.description, due_on: op.dueOn ? new Date(op.dueOn).toISOString() : undefined, state: op.closed ? "closed" : "open" });
          state.milestones.set(op.title, m.number);
          return { writes: 1, result: { number: m.number } };
        } catch (err) {
          if (errorStatus(err) !== 422) throw err;
          const existing = (await reader.listMilestones()).find((m) => m.title === op.title);
          if (!existing) throw err;
          state.milestones.set(op.title, existing.number);
          return { writes: 1, result: { number: existing.number } };
        }
      }

      case "ensureAttachmentRepo": {
        if (state.attachmentPaths) return { writes: 0 };
        let paths = await reader.listRepoPaths(op.name);
        let writes = 0;
        if (!paths) {
          await writer.createRepo(op.name, { private: state.repo.private, visibility: state.repo.visibility, org: state.repo.ownerType === "Organization" });
          writes = 1;
          paths = (await reader.listRepoPaths(op.name)) ?? new Set();
        }
        state.attachmentPaths = paths;
        return { writes };
      }

      case "ensureFiles": {
        const paths = state.attachmentPaths;
        if (!paths) throw new OpError(`attachments repo ${config.attachmentsRepo} does not exist`);
        const missing = op.files.filter((f) => !paths.has(f.path));
        if (missing.length === 0) return { writes: 0 };
        await writer.commitFiles(
          config.attachmentsRepo,
          missing.map((f) => ({ path: f.path, content: o.readFile(f.sha256) })),
          `Add ${missing.length} attachment(s) migrated from Linear`,
        );
        for (const f of missing) paths.add(f.path);
        return { writes: missing.length + 3 };
      }

      case "ensureIssue": {
        const existing = state.issues.get(op.linearId);
        if (existing) return { writes: 0, result: { number: existing.number, id: existing.id } };
        let milestone: number | undefined;
        if (op.milestone) {
          milestone = state.milestones.get(op.milestone);
          if (milestone === undefined) throw new OpError(`milestone "${op.milestone}" does not exist`);
        }
        const issue = await createVerified(
          () => writer.createIssue({ title: op.title, body: render(op.body), labels: op.labels, assignees: op.assignees, milestone }),
          async () => (await reader.listRecentIssues(50)).find((i) => parseMarker(i.body) === op.linearId),
        );
        state.issues.set(op.linearId, issue);
        return { writes: 1, result: { number: issue.number, id: issue.id } };
      }

      case "ensureComment": {
        const existing = state.comments.get(op.linearId);
        if (existing) return { writes: 0, result: { id: existing.id } };
        const issue = issueOf(op.issue, "parent issue");
        const c = await createVerified(
          () => writer.createComment(issue.number, render(op.body)),
          async () => (await reader.listIssueComments(issue.number)).find((c) => parseMarker(c.body) === op.linearId),
        );
        state.comments.set(op.linearId, c);
        return { writes: 1, result: { id: c.id } };
      }

      case "ensureSubIssue": {
        const parent = issueOf(op.parent, "parent issue");
        const child = issueOf(op.child, "sub-issue");
        if (preexisting.has(op.parent) && preexisting.has(op.child) && (await reader.listSubIssueIds(parent.number)).includes(child.id)) return { writes: 0 };
        try {
          await writer.addSubIssue(parent.number, child.id);
        } catch (err) {
          if (errorStatus(err) !== 422 || !(await reader.listSubIssueIds(parent.number)).includes(child.id)) throw err;
        }
        return { writes: 1 };
      }

      case "ensureBlockedBy": {
        const issue = issueOf(op.issue, "blocked issue");
        const blocker = issueOf(op.blocker, "blocking issue");
        if (preexisting.has(op.issue) && preexisting.has(op.blocker) && (await reader.listBlockedByIds(issue.number)).includes(blocker.id)) return { writes: 0 };
        try {
          await writer.addBlockedBy(issue.number, blocker.id);
        } catch (err) {
          if (errorStatus(err) !== 422 || !(await reader.listBlockedByIds(issue.number)).includes(blocker.id)) throw err;
        }
        return { writes: 1 };
      }

      case "ensureIssueBody": {
        const issue = issueOf(op.issue, "issue");
        const body = render(op.body);
        if (sameBody(issue.body, body)) return { writes: 0 };
        state.issues.set(op.issue, await writer.updateIssue(issue.number, { body }));
        return { writes: 1 };
      }

      case "ensureCommentBody": {
        const c = state.comments.get(op.comment);
        if (!c) throw new OpError("comment has not been migrated");
        const body = render(op.body);
        if (sameBody(c.body, body)) return { writes: 0 };
        await writer.updateComment(c.id, body);
        c.body = body;
        return { writes: 1 };
      }

      case "ensureState":
        return ensureState(op);
    }
  }

  async function ensureState(op: Op & { kind: "ensureState" }): Promise<Omit<JournalEntry, "op" | "at">> {
    const issue = issueOf(op.issue, "issue");
    const t = op.target;
    const dup = t.duplicateOf ? issueOf(t.duplicateOf, "duplicate target") : null;
    const closing = t.state === "closed" ? { state: "closed" as const, state_reason: t.stateReason, ...(dup ? { duplicate_issue_id: dup.id } : {}) } : issue.state === "closed" ? { state: "open" as const } : {};

    if (result.nativeStatus !== false) {
      try {
        const updated = await writer.updateIssue(issue.number, { status: t.status, ...closing });
        state.issues.set(op.issue, updated);
        if (result.nativeStatus === null) log("Native issue status is supported by this repository.");
        result.nativeStatus = true;
        return { writes: 1 };
      } catch (err) {
        const s = errorStatus(err);
        // Only auto-detect on the first attempt; once native status has worked, errors are real errors.
        if (result.nativeStatus === true || (s !== 422 && s !== 400)) throw err;
        result.nativeStatus = false;
        log(`Native issue status rejected (${s}); falling back to open/closed + state_reason + label.`);
      }
    }

    const label = `status: ${t.linearStateName}`.slice(0, 50);
    const wantLabel = t.state === "open";
    const hasLabel = issue.labels.some((l) => l.toLowerCase() === label.toLowerCase());
    if (issue.state === t.state && (t.state === "open" || issue.stateReason === t.stateReason) && (!wantLabel || hasLabel)) return { writes: 0 };
    const patch = { ...closing, ...(wantLabel && !hasLabel ? { labels: [...issue.labels, label] } : {}) };
    state.issues.set(op.issue, await writer.updateIssue(issue.number, patch));
    return { writes: 1 };
  }

  const total = plan.ops.length;
  for (const [i, op] of plan.ops.entries()) {
    if (done.has(op.id)) {
      result.skipped++;
      continue;
    }
    try {
      const r = await run(op);
      journal.append({ op: op.id, at: now(), ...r });
      result.completed++;
      if (r.writes > 0) log(`[${i + 1}/${total}] ${describe(op)}`);
    } catch (err) {
      if ((err as GhError).fatal) throw err;
      const message = err instanceof Error ? err.message : String(err);
      result.failures.push({ op: op.id, error: message });
      log(`[${i + 1}/${total}] FAILED ${describe(op)}: ${message}`);
    }
  }
  return result;
}

function describe(op: Op): string {
  switch (op.kind) {
    case "ensureIssue":
      return `issue ${op.identifier}: ${op.title}`;
    case "ensureLabel":
      return `label ${op.name}`;
    case "ensureMilestone":
      return `milestone ${op.title}`;
    case "ensureFiles":
      return `${op.files.length} attachment(s)`;
    default:
      return op.id;
  }
}

/**
 * Journal entries whose GitHub object no longer exists (someone deleted the
 * issue) shouldn't count as done; reconcile is the source of truth.
 */
export function effectiveDone(journal: Journal, state: RepoState): Set<string> {
  const done = new Set<string>();
  for (const e of journal.entries()) {
    const [kind, uuid] = e.op.split(":");
    if (kind === "issue" && uuid && !state.issues.has(uuid)) continue;
    if (kind === "comment" && uuid && !state.comments.has(uuid)) continue;
    done.add(e.op);
  }
  return done;
}
