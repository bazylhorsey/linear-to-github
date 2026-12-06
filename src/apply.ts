import { repoForTeam, type Config } from "./config";
import { renderIn } from "./github/refs";
import {
  errorStatus,
  hasLabel,
  mostRestrictive,
  type GhError,
  type GhIssue,
  type GitHubReader,
  type GitHubWriter,
  type IssuePatch,
  type MigrationState,
  type NewIssue,
  type RepoInfo,
} from "./github/types";
import { missingFallbackLabels } from "./plan/fields";
import { matchesTemplate, parseMarker, sameBody, tokenTargets } from "./plan/markdown";
import { isDone, opHash, type DoneIndex, type Op, type Plan, type TargetState } from "./plan/ops";
import { stateSatisfied, statusLabel } from "./plan/status";
import type { Snapshot } from "./snapshot";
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
  /** Bodies whose references were left alone because someone edited them on GitHub. */
  edited: string[];
  /** Whether native issue status was used (null = no status was written). */
  nativeStatus: boolean | null;
  /** Whether org issue fields stuck (null = none were sent). */
  issueFields: boolean | null;
}

type OpResult = Omit<JournalEntry, "op" | "at" | "hash">;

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
    edited: [],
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
  /**
   * A cross-reference rewrite is only final once every issue it references
   * exists; journaling it earlier would leave "ENG-3" in place for good.
   */
  const requireRefs = (template: string) => {
    const missing = tokenTargets(template).filter((u) => !state.issues.has(u));
    if (missing.length) throw new OpError(`${missing.length} referenced issue(s) haven't been migrated yet (an earlier op failed?); will retry next run`);
  };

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
        // GitHub keeps a milestone's due date in US Pacific time, so midnight UTC
        // would land on the previous day. Noon UTC is the same date everywhere it matters.
        const due_on = op.dueOn ? `${op.dueOn.slice(0, 10)}T12:00:00Z` : undefined;
        try {
          const m = await writer.createMilestone(op.repo, { title: op.title, description: op.description, due_on, state: op.closed ? "closed" : "open" });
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
          const metas = [...state.repos.values()].map((r) => r.meta);
          const org = metas[0]?.ownerType === "Organization";
          if (!org) {
            // POST /user/repos creates under the token's user, whoever the target owner is.
            const login = await reader.authenticatedLogin();
            if (login.toLowerCase() !== state.owner.toLowerCase()) {
              throw new OpError(`can't create ${state.owner}/${op.name}: the token belongs to ${login}. Create the repo yourself, or run with --attachments none`);
            }
          }
          await writer.createRepo(op.name, { ...mostRestrictive(metas), org });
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
        if (existing) return { writes: 0, result: { id: existing.id, repo: existing.repo } };
        const issue = issueOf(op.issue, "parent issue");
        const c = await createVerified(
          () => writer.createComment(issue.repo, issue.number, render(op.body, issue.repo)),
          async () => (await reader.listIssueComments(issue.repo, issue.number)).find((c) => parseMarker(c.body) === op.linearId),
        );
        state.comments.set(op.linearId, c);
        return { writes: 1, result: { id: c.id, repo: c.repo } };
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
        requireRefs(op.body);
        const body = render(op.body, issue.repo);
        if (sameBody(issue.body, body)) return { writes: 0 };
        // Our copy may be hours old: re-read, and leave the body alone if someone edited it.
        const fresh = await reader.getIssue(issue.repo, issue.number);
        if (!fresh) throw new OpError(`issue #${issue.number} no longer exists`);
        state.issues.set(op.issue, fresh);
        if (sameBody(fresh.body, body)) return { writes: 0 };
        if (!matchesTemplate(op.body, fresh.body)) {
          result.edited.push(fresh.htmlUrl);
          log(`  ${fresh.htmlUrl} was edited on GitHub since migration; leaving its references as they are`);
          return { writes: 0 };
        }
        state.issues.set(op.issue, await writer.updateIssue(issue.repo, issue.number, { body }));
        return { writes: 1 };
      }

      case "ensureCommentBody": {
        const c = state.comments.get(op.comment);
        if (!c) throw new OpError("comment has not been migrated");
        requireRefs(op.body);
        const body = render(op.body, c.repo);
        if (sameBody(c.body, body)) return { writes: 0 };
        const fresh = await reader.getComment(c.repo, c.id);
        if (!fresh) throw new OpError(`comment ${c.id} no longer exists`);
        c.body = fresh.body;
        if (sameBody(fresh.body, body)) return { writes: 0 };
        if (!matchesTemplate(op.body, fresh.body)) {
          result.edited.push(`comment ${c.id} on ${c.repo}#${c.issueNumber}`);
          log(`  comment ${c.id} on ${c.repo}#${c.issueNumber} was edited on GitHub since migration; leaving its references as they are`);
          return { writes: 0 };
        }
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
    if (existing) {
      // A run may have stopped between creating the issue and adding the
      // labels for field values GitHub dropped; finish that now.
      const missing = missingFallbackLabels(existing, op.fields);
      if (missing.length === 0) return { writes: 0, result: { number: existing.number, id: existing.id, repo: existing.repo } };
      state.issues.set(op.linearId, { ...existing, labels: await writer.addLabels(existing.repo, existing.number, missing) });
      return { writes: 1, result: { number: existing.number, id: existing.id, repo: existing.repo } };
    }

    const repo = repoInfo(op.repo);
    let milestone: number | undefined;
    if (op.milestone) {
      milestone = repo.milestones.get(op.milestone);
      if (milestone === undefined) throw new OpError(`milestone "${op.milestone}" does not exist in ${op.repo}`);
    }
    const allFallback = op.fields.flatMap((f) => (f.fallbackLabel ? [f.fallbackLabel] : []));
    const base: NewIssue = { title: op.title, body: render(op.body, op.repo), labels: op.labels, assignees: op.assignees, milestone };
    const asLabels: NewIssue = { ...base, labels: [...op.labels, ...allFallback] };
    const create = (i: NewIssue) =>
      createVerified(
        () => writer.createIssue(op.repo, i),
        async () => (await reader.listRecentIssues(op.repo, 50)).find((x) => parseMarker(x.body) === op.linearId),
      );

    let issue: GhIssue;
    let writes = 1;
    // Once GitHub has silently dropped field values in this run, don't keep sending them.
    let sentFields = op.fields.length > 0 && result.issueFields !== false;
    try {
      issue = await create(sentFields ? { ...base, issue_field_values: op.fields.map((f) => ({ field_id: f.fieldId, value: f.value })) } : asLabels);
    } catch (err) {
      // A rejected value (e.g. a renamed option) is about this issue only: use labels for it, keep fields on for the rest.
      if (!sentFields || errorStatus(err) !== 422) throw err;
      log(`  ${op.identifier}: GitHub rejected its issue field values (${(err as Error).message}); using labels for this issue`);
      issue = await create(asLabels);
      writes++;
      sentFields = false;
    }

    if (sentFields) {
      // GitHub silently drops field values where fields aren't enabled; check what came back.
      const missing = missingFallbackLabels({ ...issue, fieldIds: issue.fieldIds ?? [] }, op.fields);
      const dropped = op.fields.some((f) => !(issue.fieldIds ?? []).includes(f.fieldId));
      if (dropped && result.issueFields !== true) {
        if (result.issueFields === null) log("Issue fields were not saved by GitHub; using labels for priority/estimate instead.");
        result.issueFields = false;
      } else if (!dropped) result.issueFields = true;
      if (missing.length) {
        issue = { ...issue, labels: await writer.addLabels(op.repo, issue.number, missing) };
        writes++;
      }
    }
    state.issues.set(op.linearId, issue);
    return { writes, result: { number: issue.number, id: issue.id, repo: issue.repo } };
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
    const closing = (current: GhIssue): IssuePatch =>
      t.state === "closed"
        ? { state: "closed", state_reason: t.stateReason, ...(dup ? { duplicate_issue_id: dup.id } : {}) }
        : current.state === "closed"
          ? { state: "open" }
          : {};
    let writes = 0;

    if (result.nativeStatus !== false) {
      // Setting a status also sets state/state_reason, so this one write covers reason changes too.
      issue = await writer.updateIssue(issue.repo, issue.number, { status: t.status, ...closing(issue) });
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

    return { writes: writes + (await fallbackState(op.issue, issue, t, closing)) };
  }

  /** open/closed + state_reason + a "status: …" label. Returns the number of writes. */
  async function fallbackState(uuid: string, issue: GhIssue, t: TargetState, closing: (i: GhIssue) => IssuePatch): Promise<number> {
    if (stateSatisfied(issue, t, false)) return 0;
    let writes = 0;
    if (t.state === "closed" && issue.state === "closed" && issue.stateReason !== t.stateReason) {
      // GitHub ignores state_reason unless the state changes: reopen, then close with the right reason.
      issue = await writer.updateIssue(issue.repo, issue.number, { state: "open" });
      writes++;
    }
    if (issue.state !== t.state) {
      issue = await writer.updateIssue(issue.repo, issue.number, closing(issue));
      writes++;
    }
    const label = statusLabel(t);
    if (t.state === "open" && !hasLabel(issue, label)) {
      // Add, don't replace: labels people added on GitHub since we cached the issue must survive.
      issue = { ...issue, labels: await writer.addLabels(issue.repo, issue.number, [label]) };
      writes++;
    }
    state.issues.set(uuid, issue);
    return writes;
  }

  const total = plan.ops.length;
  for (const [i, op] of plan.ops.entries()) {
    if (isDone(done, op)) {
      result.skipped++;
      continue;
    }
    try {
      const r = await run(op);
      journal.append({ op: op.id, at: now(), hash: opHash(op), ...r });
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
 * as done if what it created still exists in the reconciled repos (and, via
 * its hash, only while the planned op is unchanged).
 *
 * If a migrated issue or comment has been deleted since, it will be created
 * again with a new number, so every link, cross-reference rewrite and status
 * that pointed at the old one is stale too. In that case those ops are all
 * re-verified (each is an idempotent "ensure"; ones already satisfied cost no
 * writes). The same goes for attachment batches if the attachments repo is gone.
 */
export function effectiveDone(journal: Journal, state: MigrationState): DoneIndex {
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

  const entries = journal.entries();
  const gone = entries.filter((e) => !stillExists(e.op)).map((e) => e.op);
  const objectsGone = gone.some((id) => kindOf(id) === "issue" || kindOf(id) === "comment");
  const attachmentsGone = gone.includes("attachments:repo");
  const dependsOnObjects = new Set(["subissue", "blockedby", "body", "commentbody", "state"]);

  const done = new Map<string, string | null>();
  for (const e of entries) {
    if (!stillExists(e.op)) continue;
    if (objectsGone && dependsOnObjects.has(kindOf(e.op))) continue;
    if (attachmentsGone && kindOf(e.op) === "files") continue;
    done.set(e.op, e.hash ?? null); // later entries for the same op win
  }
  return done;
}

/**
 * Issues the journal recorded in a different repo than the current mapping
 * would put them. Reconcile only reads the current target repos, so resuming
 * with a changed --team-repo mapping would otherwise re-create them.
 */
export function repoMappingConflicts(journal: Journal, snapshot: Snapshot, config: Config): string[] {
  const issues = new Map(snapshot.issues.map((i) => [i.id, i]));
  const teams = new Set(config.teams);
  const conflicts = new Map<string, string>(); // "journaled→now" → example
  for (const e of journal.entries()) {
    if (!e.op.startsWith("issue:") || !e.result?.repo) continue;
    const issue = issues.get(e.op.slice("issue:".length));
    if (!issue || (teams.size > 0 && !teams.has(issue.teamKey))) continue;
    const now = repoForTeam(config, issue.teamKey);
    if (now !== e.result.repo) conflicts.set(`${e.result.repo}→${now}`, `${issue.identifier} was migrated to ${config.owner}/${e.result.repo} but would now go to ${config.owner}/${now}`);
  }
  return [...conflicts.values()];
}
