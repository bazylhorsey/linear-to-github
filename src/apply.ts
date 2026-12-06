import type { Config } from "./config";
import { errorStatus, type GhError, type GhIssue, type GitHubReader, type GitHubWriter, type MigrationState, type NewIssue, type RepoInfo } from "./github/types";
import { renderIn } from "./github/refs";
import { parseMarker, sameBody } from "./plan/markdown";
import type { Op, Plan } from "./plan/ops";
import { stateSatisfied, statusLabel } from "./plan/status";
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
  state: MigrationState;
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
  /** Whether native issue status was used (null = no status was written). */
  nativeStatus: boolean | null;
  /** Whether org issue fields stuck (null = none were sent). */
  issueFields: boolean | null;
}

type OpResult = Omit<JournalEntry, "op" | "at">;

class OpError extends Error {}

export async function apply(o: ApplyOptions): Promise<ApplyResult> {
  const { plan, config, state, reader, writer, journal } = o;
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date().toISOString());
  const done = effectiveDone(journal, state);
  const result: ApplyResult = {
    completed: 0,
    skipped: 0,
    failures: [],
    nativeStatus: config.statusMode === "native" ? true : config.statusMode === "fallback" ? false : state.statusSupported,
    issueFields: null,
  };
  /** Issues that existed before this run; links between them may already be in place. */
  const preexisting = new Set(state.issues.keys());

  const repoInfo = (name: string): RepoInfo => {
    const r = state.repos.get(name);
    if (!r) throw new OpError(`target repo ${state.owner}/${name} was not reconciled`);
    return r;
  };
  const issueOf = (uuid: string, what: string): GhIssue => {
    const i = state.issues.get(uuid);
    if (!i) throw new OpError(`${what} has not been migrated (an earlier op failed?)`);
    return i;
  };
  const render = (template: string, here: string) => renderIn(state, template, here);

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

  async function run(op: Op): Promise<OpResult> {
    switch (op.kind) {
      case "ensureLabel": {
        const repo = repoInfo(op.repo);
        if (repo.labels.has(op.name.toLowerCase())) return { writes: 0 };
        try {
          await writer.createLabel(op.repo, op.name, op.color, op.description);
        } catch (err) {
          if (errorStatus(err) !== 422) throw err; // 422 = already_exists (case-insensitive match)
        }
        repo.labels.add(op.name.toLowerCase());
        return { writes: 1 };
      }

      case "ensureMilestone": {
        const repo = repoInfo(op.repo);
        if (repo.milestones.has(op.title)) return { writes: 0 };
        try {
          const m = await writer.createMilestone(op.repo, { title: op.title, description: op.description, due_on: op.dueOn ? new Date(op.dueOn).toISOString() : undefined, state: op.closed ? "closed" : "open" });
          repo.milestones.set(op.title, m.number);
          return { writes: 1, result: { number: m.number } };
        } catch (err) {
          if (errorStatus(err) !== 422) throw err;
          const existing = (await reader.listMilestones(op.repo)).find((m) => m.title === op.title);
          if (!existing) throw err;
          repo.milestones.set(op.title, existing.number);
          return { writes: 1, result: { number: existing.number } };
        }
      }

      case "ensureAttachmentRepo": {
        if (state.attachmentPaths) return { writes: 0 };
        let paths = await reader.listRepoPaths(op.name);
        let writes = 0;
        if (!paths) {
          const main = repoInfo(config.repo).meta;
          await writer.createRepo(op.name, { private: main.private, visibility: main.visibility, org: main.ownerType === "Organization" });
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

      case "ensureIssue":
        return ensureIssue(op);

      case "ensureComment": {
        const existing = state.comments.get(op.linearId);
        if (existing) return { writes: 0, result: { id: existing.id } };
        const issue = issueOf(op.issue, "parent issue");
        const c = await createVerified(
          () => writer.createComment(issue.repo, issue.number, render(op.body, issue.repo)),
          async () => (await reader.listIssueComments(issue.repo, issue.number)).find((c) => parseMarker(c.body) === op.linearId),
        );
        state.comments.set(op.linearId, c);
        return { writes: 1, result: { id: c.id } };
      }

      case "ensureSubIssue": {
        const parent = issueOf(op.parent, "parent issue");
        const child = issueOf(op.child, "sub-issue");
        const linked = async () => (await reader.listSubIssueIds(parent.repo, parent.number)).includes(child.id);
        if (preexisting.has(op.parent) && preexisting.has(op.child) && (await linked())) return { writes: 0 };
        try {
          await writer.addSubIssue(parent.repo, parent.number, child.id);
        } catch (err) {
          if (errorStatus(err) !== 422 || !(await linked())) throw err;
        }
        return { writes: 1 };
      }

      case "ensureBlockedBy": {
        const issue = issueOf(op.issue, "blocked issue");
        const blocker = issueOf(op.blocker, "blocking issue");
        const linked = async () => (await reader.listBlockedByIds(issue.repo, issue.number)).includes(blocker.id);
        if (preexisting.has(op.issue) && preexisting.has(op.blocker) && (await linked())) return { writes: 0 };
        try {
          await writer.addBlockedBy(issue.repo, issue.number, blocker.id);
        } catch (err) {
          if (errorStatus(err) !== 422 || !(await linked())) throw err;
        }
        return { writes: 1 };
      }

      case "ensureIssueBody": {
        const issue = issueOf(op.issue, "issue");
        const body = render(op.body, issue.repo);
        if (sameBody(issue.body, body)) return { writes: 0 };
        state.issues.set(op.issue, await writer.updateIssue(issue.repo, issue.number, { body }));
        return { writes: 1 };
      }

      case "ensureCommentBody": {
        const c = state.comments.get(op.comment);
        if (!c) throw new OpError("comment has not been migrated");
        const body = render(op.body, c.repo);
        if (sameBody(c.body, body)) return { writes: 0 };
        await writer.updateComment(c.repo, c.id, body);
        c.body = body;
        return { writes: 1 };
      }

      case "ensureState":
        return ensureState(op);
    }
  }

  async function ensureIssue(op: Op & { kind: "ensureIssue" }): Promise<OpResult> {
    const existing = state.issues.get(op.linearId);
    if (existing) return { writes: 0, result: { number: existing.number, id: existing.id } };
    const repo = repoInfo(op.repo);
    let milestone: number | undefined;
    if (op.milestone) {
      milestone = repo.milestones.get(op.milestone);
      if (milestone === undefined) throw new OpError(`milestone "${op.milestone}" does not exist in ${op.repo}`);
    }
    const sendFields = op.fields.length > 0 && result.issueFields !== false;
    const base: NewIssue = { title: op.title, body: render(op.body, op.repo), labels: op.labels, assignees: op.assignees, milestone };
    const withFields: NewIssue = sendFields
      ? { ...base, issue_field_values: op.fields.map((f) => ({ field_id: f.fieldId, value: f.value })) }
      : { ...base, labels: [...op.labels, ...op.fieldFallbackLabels] };
    const create = (i: NewIssue) =>
      createVerified(
        () => writer.createIssue(op.repo, i),
        async () => (await reader.listRecentIssues(op.repo, 50)).find((x) => parseMarker(x.body) === op.linearId),
      );

    let issue: GhIssue;
    let writes = 1;
    try {
      issue = await create(withFields);
    } catch (err) {
      // A rejected field value (e.g. an option that was renamed) shouldn't lose the issue.
      if (!sendFields || errorStatus(err) !== 422) throw err;
      log(`  ${op.identifier}: GitHub rejected the issue field values (${(err as Error).message}); using labels instead`);
      issue = await create({ ...base, labels: [...op.labels, ...op.fieldFallbackLabels] });
      writes++;
    }

    if (sendFields) {
      // GitHub silently drops field values where fields aren't enabled; check the response.
      const stuck = issue.fieldIds !== undefined && op.fields.every((f) => issue.fieldIds!.includes(f.fieldId));
      if (!stuck && result.issueFields !== true) {
        if (result.issueFields === null) log("Issue fields were not saved by GitHub; using labels for priority/estimate instead.");
        result.issueFields = false;
        if (op.fieldFallbackLabels.length) {
          issue = await writer.updateIssue(op.repo, issue.number, { labels: [...issue.labels, ...op.fieldFallbackLabels] });
          writes++;
        }
      } else if (stuck) result.issueFields = true;
    }
    state.issues.set(op.linearId, issue);
    return { writes, result: { number: issue.number, id: issue.id } };
  }

  async function ensureState(op: Op & { kind: "ensureState" }): Promise<OpResult> {
    let issue = issueOf(op.issue, "issue");
    const t = op.target;
    const dup = t.duplicateOf ? issueOf(t.duplicateOf, "duplicate target") : null;
    // An existing duplicate whose original was (re)created in this run still points at
    // the old original; "closed as duplicate" alone can't show that, so re-send it.
    // (Native status only: without it, GitHub ignores duplicate_issue_id unless the
    // state changes, and reopening + re-closing would notify watchers.)
    const retarget = !!dup && preexisting.has(op.issue) && !preexisting.has(t.duplicateOf!);
    if (!(retarget && result.nativeStatus !== false) && stateSatisfied(issue, t, result.nativeStatus === true)) return { writes: 0 };
    const closing =
      t.state === "closed"
        ? { state: "closed" as const, state_reason: t.stateReason, ...(dup ? { duplicate_issue_id: dup.id } : {}) }
        : issue.state === "closed"
          ? { state: "open" as const }
          : {};
    let writes = 0;

    if (result.nativeStatus !== false) {
      issue = await writer.updateIssue(issue.repo, issue.number, { status: t.status, ...closing });
      state.issues.set(op.issue, issue);
      writes++;
      // GitHub ignores `status` (no error) where statuses aren't available, so check what came back.
      if (issue.status === t.status) {
        if (result.nativeStatus === null) log("Native issue status is available; using it.");
        result.nativeStatus = true;
        state.statusSupported = true;
        return { writes };
      }
      if (config.statusMode === "native") throw new OpError(`GitHub ignored status "${t.status}": issue statuses aren't available in ${state.owner}/${issue.repo}`);
      if (result.nativeStatus === true) throw new OpError(`GitHub returned status "${issue.status}" after setting "${t.status}"`);
      log("Native issue status isn't available here (GitHub ignored it); using open/closed + state_reason + a status label.");
      result.nativeStatus = false;
    }

    if (stateSatisfied(issue, t, false)) return { writes };
    const label = statusLabel(t);
    const needsLabel = t.state === "open" && !issue.labels.some((l) => l.toLowerCase() === label.toLowerCase());
    const patch = { ...(issue.state !== t.state || (t.state === "closed" && issue.stateReason !== t.stateReason) ? closing : {}), ...(needsLabel ? { labels: [...issue.labels, label] } : {}) };
    state.issues.set(op.issue, await writer.updateIssue(issue.repo, issue.number, patch));
    return { writes: writes + 1 };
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
      return `issue ${op.identifier} → ${op.repo}: ${op.title}`;
    case "ensureLabel":
      return `label ${op.name} (${op.repo})`;
    case "ensureMilestone":
      return `milestone ${op.title} (${op.repo})`;
    case "ensureFiles":
      return `${op.files.length} attachment(s)`;
    default:
      return op.id;
  }
}

/**
 * The journal is a fast path, not the source of truth: an entry only counts
 * as done if what it created still exists in the reconciled repos.
 *
 * If a migrated issue or comment has been deleted since, it will be created
 * again with a new number, so every link, cross-reference rewrite and status
 * that pointed at the old one is stale too. In that case those ops are all
 * re-verified (each is an idempotent "ensure"; ones already satisfied cost no
 * writes). The same goes for attachment batches if the attachments repo is gone.
 */
export function effectiveDone(journal: Journal, state: MigrationState): Set<string> {
  const kindOf = (id: string) => id.slice(0, id.indexOf(":"));
  const splitRepo = (rest: string): [string, string] => {
    const i = rest.indexOf(":");
    return [rest.slice(0, i), rest.slice(i + 1)];
  };
  const stillExists = (id: string): boolean => {
    const rest = id.slice(id.indexOf(":") + 1);
    switch (kindOf(id)) {
      case "issue":
        return state.issues.has(rest);
      case "comment":
        return state.comments.has(rest);
      case "label": {
        const [repo, key] = splitRepo(rest);
        return !!state.repos.get(repo)?.labels.has(key);
      }
      case "milestone": {
        const [repo, title] = splitRepo(rest);
        return !!state.repos.get(repo)?.milestones.has(title);
      }
      case "attachments":
        return state.attachmentPaths !== null;
      default:
        return true;
    }
  };

  const ids = journal.entries().map((e) => e.op);
  const gone = ids.filter((id) => !stillExists(id));
  const objectsGone = gone.some((id) => kindOf(id) === "issue" || kindOf(id) === "comment");
  const attachmentsGone = gone.includes("attachments:repo");
  const dependsOnObjects = new Set(["subissue", "blockedby", "body", "commentbody", "state"]);

  const done = new Set<string>();
  for (const id of ids) {
    if (!stillExists(id)) continue;
    if (objectsGone && dependsOnObjects.has(kindOf(id))) continue;
    if (attachmentsGone && kindOf(id) === "files") continue;
    done.add(id);
  }
  return done;
}
