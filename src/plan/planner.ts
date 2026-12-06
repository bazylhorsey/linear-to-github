import { createHash } from "node:crypto";
import { repoForTeam, targetRepos, type Config } from "../config";
import { renderIn } from "../github/refs";
import { moreVisible, mostRestrictive, type MigrationState } from "../github/types";
import type { LinearIssue, LinearUser, Snapshot } from "../snapshot";
import {
  findUploadUrls,
  hasTokens,
  marker,
  sameBody,
  tokenTargets,
  MAX_BODY,
  refToken,
  transformMarkdown,
  type TransformContext,
} from "./markdown";
import { estimateLabel, fieldMapper, fieldsSatisfied, priorityLabel } from "./fields";
import { stateSatisfied } from "./status";
import { isDone, writesFor, type DoneIndex, type NativeStatus, type Op, type Plan, type PlanWarning, type PlannedFile, type TargetState } from "./ops";

/** GitHub refuses files over 100 MB in a repository. */
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const FILES_PER_COMMIT = 25;
const BYTES_PER_COMMIT = 40 * 1024 * 1024;
/** GitHub: "You can add up to 100 sub-issues per parent issue." */
export const MAX_SUB_ISSUES = 100;

export interface PlanInput {
  snapshot: Snapshot;
  config: Config;
  /** Reconciled target repos; null means "assume empty" (offline planning). */
  state: MigrationState | null;
  /** Ops the journal already records as done (see effectiveDone). */
  done: DoneIndex;
  /** Per repo, GitHub logins (lowercase) that can be assigned there; null = not checked. */
  assignable: ReadonlyMap<string, ReadonlySet<string>> | null;
  now: string;
}

const PRIORITY_COLOR: Record<number, string> = { 1: "b60205", 2: "d93f0b", 3: "fbca04", 4: "c5def5" };

/** Pure: same input, same plan. */
export function plan(input: PlanInput): Plan {
  const { snapshot, config, state, done } = input;
  const warnings: PlanWarning[] = [];
  const ops: Op[] = [];
  const push = (op: Op) => {
    if (!isDone(done, op)) ops.push(op);
  };

  const teams = new Set(config.teams);
  const issues = snapshot.issues
    .filter((i) => teams.size === 0 || teams.has(i.teamKey))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.identifier.localeCompare(b.identifier));
  const included = new Map(issues.map((i) => [i.id, i]));
  const byIdentifier = new Map(issues.map((i) => [i.identifier, i]));
  const repoOf = (i: LinearIssue) => repoForTeam(config, i.teamKey);

  // ── Users ──────────────────────────────────────────────────────────────────
  const users = new Map(snapshot.users.map((u) => [u.id, u]));
  const loginFor = (u: LinearUser): string | undefined =>
    (u.email ? config.userMap[u.email] : undefined) ?? config.userMap[u.id] ?? config.userMap[u.displayName];
  const nameOf = (id: string | null) => (id ? users.get(id)?.name ?? "Unknown user" : "Unknown user");
  const warnedUsers = new Set<string>();

  // ── Labels ─────────────────────────────────────────────────────────────────
  const labelOps = new Map<string, Op & { kind: "ensureLabel" }>();
  const warnedLabels = new Set<string>();
  const wantLabel = (repo: string, rawName: string, color: string, description = ""): string => {
    let name = rawName.trim();
    if ([...name].length > 50) {
      if (!warnedLabels.has(name)) {
        warnedLabels.add(name);
        warnings.push({ code: "label-truncated", message: `Label "${name}" truncated to 50 characters` });
      }
      name = [...name].slice(0, 50).join("");
    }
    const key = `${repo}:${name.toLowerCase()}`;
    if (!labelOps.has(key) && !state?.repos.get(repo)?.labels.has(name.toLowerCase())) {
      labelOps.set(key, { kind: "ensureLabel", id: `label:${key}`, repo, name, color: color.replace(/^#/, "").toLowerCase(), description: description.slice(0, 100) });
    }
    return name;
  };
  const linearLabels = new Map(snapshot.labels.map((l) => [l.id, l]));
  const labelName = (repo: string, id: string): string | null => {
    const l = linearLabels.get(id);
    if (!l) return null;
    return wantLabel(repo, l.parentName ? `${l.parentName}/${l.name}` : l.name, l.color, l.description ?? "");
  };

  // ── Milestones (one per issue: projects OR cycles; the other becomes labels) ──
  const milestoneOps = new Map<string, Op & { kind: "ensureMilestone" }>();
  const projects = new Map(snapshot.projects.map((p) => [p.name, p]));
  const cycles = new Map(snapshot.cycles.map((c) => [`${c.teamKey}:${c.number}`, c]));
  const cycleTitle = (i: LinearIssue) => `${i.teamKey} Cycle ${i.cycle!.number}${i.cycle!.name ? `: ${i.cycle!.name}` : ""}`;
  const wantMilestone = (repo: string, title: string, description: string, dueOn: string | null, closed: boolean) => {
    const key = `${repo}:${title}`;
    if (!milestoneOps.has(key) && !state?.repos.get(repo)?.milestones.has(title)) {
      milestoneOps.set(key, { kind: "ensureMilestone", id: `milestone:${key}`, repo, title, description, dueOn, closed });
    }
    return title;
  };
  const milestoneFor = (i: LinearIssue): string | null => {
    if (config.milestoneSource === "project" && i.projectName) {
      const p = projects.get(i.projectName);
      return wantMilestone(repoOf(i), i.projectName, p?.description ?? "", p?.targetDate ?? null, p?.state === "completed" || p?.state === "canceled");
    }
    if (config.milestoneSource === "cycle" && i.cycle) {
      const c = cycles.get(`${i.teamKey}:${i.cycle.number}`);
      return wantMilestone(repoOf(i), cycleTitle(i), "", c?.endsAt ?? null, !!c?.endsAt && c.endsAt < snapshot.extractedAt);
    }
    return null;
  };

  // ── Attachments ────────────────────────────────────────────────────────────
  // Files from every target repo share one attachments repo, so it must be at
  // least as private as the most private of them.
  const targetMetas = state ? [...state.repos.values()].map((r) => r.meta) : [];
  const needed = targetMetas.length ? mostRestrictive(targetMetas) : null;
  const existingAttachments = state?.attachmentsRepoMeta ?? null;
  let attachmentsMode = config.attachments;
  if (attachmentsMode === "repo" && existingAttachments && needed && moreVisible(existingAttachments.visibility, needed.visibility)) {
    warnings.push({
      code: "attachments-visibility",
      message: `${config.owner}/${config.attachmentsRepo} is ${existingAttachments.visibility} but a target repo is ${needed.visibility}; not uploading attachments there (links stay pointing at Linear). Make it ${needed.visibility}, or set attachmentsRepo to another repo.`,
    });
    attachmentsMode = "none";
  }
  const files = new Map(snapshot.files.map((f) => [f.url, f]));
  const uploadUrls = new Map<string, string>();
  const neededFiles = new Map<string, PlannedFile>(); // by path
  const referenced = issues.flatMap((i) => [i.description, ...i.comments.map((c) => c.body)].flatMap(findUploadUrls));
  for (const url of new Set(referenced)) {
    const f = files.get(url);
    if (!f) {
      warnings.push({ code: "missing-file", message: `Attachment was not downloaded, link left pointing at Linear: ${url}` });
      continue;
    }
    if (attachmentsMode === "none") continue;
    if (f.size > MAX_FILE_BYTES) {
      warnings.push({ code: "oversized-file", message: `${f.filename} is ${(f.size / 1e6).toFixed(1)} MB, over GitHub's 100 MB limit; link left pointing at Linear` });
      continue;
    }
    const path = `${f.sha256}/${safeFilename(f.filename)}`;
    uploadUrls.set(url, `https://github.com/${config.owner}/${config.attachmentsRepo}/blob/HEAD/${path.split("/").map(encodeURIComponent).join("/")}?raw=true`);
    if (!state?.attachmentPaths?.has(path)) neededFiles.set(path, { sha256: f.sha256, path, size: f.size });
  }
  const attachmentOps: Op[] = [];
  if (uploadUrls.size > 0 && !state?.attachmentPaths) {
    attachmentOps.push({ kind: "ensureAttachmentRepo", id: "attachments:repo", name: config.attachmentsRepo });
    warnings.push({
      code: "attachments-access",
      message: `Will create ${config.owner}/${config.attachmentsRepo} as ${needed?.visibility ?? "private"} (the most restrictive of the target repos). Collaborator/team access is not copied; grant it to match the target repos.`,
    });
  }
  let batch: PlannedFile[] = [];
  let batchBytes = 0;
  const flush = () => {
    if (batch.length) {
      const digest = createHash("sha256").update(batch.map((f) => f.path).join("\n")).digest("hex").slice(0, 16);
      attachmentOps.push({ kind: "ensureFiles", id: `files:${digest}`, repo: config.attachmentsRepo, files: batch });
    }
    batch = [];
    batchBytes = 0;
  };
  for (const f of [...neededFiles.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (batch.length >= FILES_PER_COMMIT || (batch.length > 0 && batchBytes + f.size > BYTES_PER_COMMIT)) flush();
    batch.push(f);
    batchBytes += f.size;
  }
  flush();

  // ── Markdown context ───────────────────────────────────────────────────────
  const mentions = new Map<string, string>();
  for (const u of snapshot.users) {
    const login = loginFor(u);
    mentions.set(u.displayName, config.mentions === "at" && login ? `@${login}` : u.name);
  }
  const ctx: TransformContext = {
    issuesByIdentifier: new Map(issues.map((i) => [i.identifier, { uuid: i.id, url: i.url }])),
    teamKeys: new Set(issues.map((i) => i.teamKey)),
    uploadUrls,
    mentions,
  };
  const fit = (body: string, linear: string): string => {
    // Leave headroom: tokens render to "#123"/URLs, which can be longer than the token.
    const limit = MAX_BODY - 2_000;
    if (body.length <= limit) return body;
    warnings.push({ code: "body-truncated", linear, message: `${linear}: body is ${body.length} characters; truncated to fit GitHub's 65,536 limit` });
    return `${truncate(body, limit)}\n\n_…truncated during migration; see the original in Linear._`;
  };

  /**
   * A rewrite is only provably done when every referenced issue exists (else
   * both renders fall back to "ENG-1" and would compare equal) and the body
   * already matches the full render.
   */
  const fullyRendered = (template: string, current: string, here: string) =>
    !!state && tokenTargets(template).every((t) => state.issues.has(t)) && sameBody(current, renderIn(state, template, here));

  // ── Sub-issue limit ────────────────────────────────────────────────────────
  // Children past GitHub's per-parent limit get a footer note instead of a link.
  const overLimit = new Set<string>();
  const childCount = new Map<string, number>();
  for (const issue of issues) {
    if (!issue.parentId || !included.has(issue.parentId)) continue;
    const n = (childCount.get(issue.parentId) ?? 0) + 1;
    childCount.set(issue.parentId, n);
    if (n > MAX_SUB_ISSUES) overLimit.add(issue.id);
  }
  for (const [parentId, n] of childCount) {
    if (n > MAX_SUB_ISSUES) {
      const parent = included.get(parentId)!;
      warnings.push({ code: "sub-issue-limit", linear: parent.identifier, message: `${parent.identifier} has ${n} sub-issues; GitHub allows ${MAX_SUB_ISSUES} per parent, so ${n - MAX_SUB_ISSUES} are noted in their footers instead of linked` });
    }
  }

  // ── Issue fields ───────────────────────────────────────────────────────────
  const fields = fieldMapper(state?.issueFields ?? null, config.issueFields);

  // ── Issues and comments ────────────────────────────────────────────────────
  const issueOps: Op[] = [];
  const bodyOps: Op[] = [];
  for (const issue of issues) {
    const repo = repoOf(issue);
    const labels: string[] = [];
    for (const id of issue.labelIds) {
      const n = labelName(repo, id);
      if (n) labels.push(n);
    }
    const mapped = fields.map(issue);
    // Priority/estimate become labels unless an org issue field carries them.
    const pLabel = priorityLabel(issue);
    const eLabel = estimateLabel(issue);
    if (pLabel && !mapped.replaced.priority) labels.push(wantLabel(repo, pLabel, PRIORITY_COLOR[issue.priority]!));
    if (eLabel && !mapped.replaced.estimate) labels.push(wantLabel(repo, eLabel, "ededed"));
    if (config.milestoneSource !== "project" && issue.projectName) labels.push(wantLabel(repo, `project: ${issue.projectName}`, "5319e7"));
    if (config.milestoneSource !== "cycle" && issue.cycle) labels.push(wantLabel(repo, `cycle: ${issue.teamKey} ${issue.cycle.number}`, "0e8a16"));

    const assignees: string[] = [];
    if (issue.assigneeId) {
      const u = users.get(issue.assigneeId);
      const login = u && loginFor(u);
      if (!login) {
        if (!warnedUsers.has(issue.assigneeId)) {
          warnedUsers.add(issue.assigneeId);
          warnings.push({ code: "unmapped-user", message: `Linear user "${u?.name ?? issue.assigneeId}" (${u?.email ?? "no email"}) has no GitHub login in userMap; their issues will be unassigned` });
        }
      } else if (input.assignable && !input.assignable.get(repo)?.has(login.toLowerCase())) {
        const key = `${repo}:${issue.assigneeId}`;
        if (!warnedUsers.has(key)) {
          warnedUsers.add(key);
          warnings.push({ code: "unassignable-user", message: `GitHub user "${login}" can't be assigned in ${config.owner}/${repo}; their issues there will be unassigned` });
        }
      } else assignees.push(login);
    }

    const footer = [`Migrated from Linear [${issue.identifier}](${issue.url})`, `opened by ${nameOf(issue.creatorId)} on ${issue.createdAt.slice(0, 10)}`];
    if (issue.dueDate) footer.push(`due ${issue.dueDate}`);
    const related = issue.relations
      .filter((r) => r.type === "related")
      .map((r) => byIdentifier.get(r.relatedIssueId))
      .filter((r): r is LinearIssue => !!r)
      .map((r) => refToken(r.id, r.identifier));
    if (related.length) footer.push(`related: ${related.join(", ")}`);
    if (overLimit.has(issue.id)) {
      const parent = included.get(issue.parentId!)!;
      footer.push(`sub-issue of ${refToken(parent.id, parent.identifier)}`);
    }

    const description = issue.description ? transformMarkdown(issue.description, ctx) : "";
    const body = fit([description, "---", `<sub>${footer.join(" · ")}</sub>`].filter(Boolean).join("\n\n"), issue.identifier) + `\n\n${marker(issue.id)}`;
    const title = (config.titlePrefix ? `[${issue.identifier}] ${issue.title}` : issue.title).slice(0, 256);

    const existingIssue = state?.issues.get(issue.id);
    const issueOp: Op = { kind: "ensureIssue", id: `issue:${issue.id}`, repo, linearId: issue.id, identifier: issue.identifier, title, body, labels: [...new Set(labels)], assignees, milestone: milestoneFor(issue), fields: mapped.fields };
    // Existing issues only need this op if a run stopped between creating the
    // issue and adding the labels for field values GitHub dropped.
    if (!existingIssue || !fieldsSatisfied(existingIssue, mapped.fields)) issueOps.push(issueOp);
    if (hasTokens(body) && !(existingIssue && fullyRendered(body, existingIssue.body, existingIssue.repo))) {
      bodyOps.push({ kind: "ensureIssueBody", id: `body:${issue.id}`, issue: issue.id, body });
    }

    const comments = [...issue.comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const c of comments) {
      const author = c.userId ? nameOf(c.userId) : c.externalAuthor ?? "Linear integration";
      const head = `<sub>${author} commented on Linear on ${c.createdAt.slice(0, 10)}${c.parentId ? " (thread reply)" : ""}</sub>`;
      const cbody = fit(`${head}\n\n${transformMarkdown(c.body, ctx)}`, `${issue.identifier} comment`) + `\n\n${marker(c.id)}`;
      if (!state?.comments.has(c.id)) issueOps.push({ kind: "ensureComment", id: `comment:${c.id}`, linearId: c.id, issue: issue.id, body: cbody });
      const existingComment = state?.comments.get(c.id);
      if (hasTokens(cbody) && !(existingComment && fullyRendered(cbody, existingComment.body, existingComment.repo))) {
        bodyOps.push({ kind: "ensureCommentBody", id: `commentbody:${c.id}`, comment: c.id, body: cbody });
      }
    }
  }

  // ── Relationships ──────────────────────────────────────────────────────────
  const linkOps: Op[] = [];
  for (const issue of issues) {
    if (issue.parentId && included.has(issue.parentId) && !overLimit.has(issue.id)) {
      linkOps.push({ kind: "ensureSubIssue", id: `subissue:${issue.id}`, parent: issue.parentId, child: issue.id });
    }
    for (const r of issue.relations) {
      const other = byIdentifier.get(r.relatedIssueId);
      if (r.type === "blocks" && other) {
        linkOps.push({ kind: "ensureBlockedBy", id: `blockedby:${other.id}:${issue.id}`, issue: other.id, blocker: issue.id });
      }
    }
  }

  // ── Status: last, after assignees (which bump Backlog → Todo); duplicates after everything else ──
  const stateOps: Op[] = [];
  const dupOps: Op[] = [];
  const nativeExpected = config.statusMode === "native" || (config.statusMode === "auto" && state?.statusSupported === true);
  for (const issue of issues) {
    const target = targetState(issue, byIdentifier);
    const op: Op = { kind: "ensureState", id: `state:${issue.id}`, issue: issue.id, target };
    const existing = state?.issues.get(issue.id);
    // If the issue it duplicates is about to be (re)created, the existing duplicate link is stale.
    const originalPending = !!target.duplicateOf && !state?.issues.has(target.duplicateOf);
    if (existing && !originalPending && stateSatisfied(existing, target, nativeExpected)) continue;
    (target.duplicateOf ? dupOps : stateOps).push(op);
  }

  for (const op of [
    ...labelOps.values(),
    ...milestoneOps.values(),
    ...attachmentOps,
    ...issueOps,
    ...linkOps,
    ...bodyOps,
    ...stateOps,
    ...dupOps,
  ]) push(op);

  warnings.push(...fields.warnings);
  if (config.statusMode === "auto" && state?.statusSupported !== true && ops.some((o) => o.kind === "ensureState")) {
    warnings.push({ code: "status-detection", message: "Couldn't confirm native issue status (public preview) from existing issues; it will be tried on the first status write, falling back to open/closed + state_reason + a label if GitHub ignores it" });
  }

  const counts: Record<string, number> = {};
  for (const op of ops) counts[op.kind] = (counts[op.kind] ?? 0) + 1;
  const writes = ops.reduce((n, op) => n + writesFor(op), 0);
  const { perHour, perMinute } = config.writeBudget;
  return {
    version: 1,
    createdAt: input.now,
    target: { owner: config.owner, repo: config.repo, repos: targetRepos(config) },
    ops,
    warnings,
    counts,
    writes,
    eta: { hours: etaHours(writes, perMinute, perHour), perHour, perMinute },
  };
}

export function targetState(issue: LinearIssue, byIdentifier: Map<string, LinearIssue>): TargetState {
  const dup = issue.relations.find((r) => r.type === "duplicate" && byIdentifier.has(r.relatedIssueId));
  const base = { linearStateName: issue.state.name, duplicateOf: null as string | null };
  if (dup && (issue.state.type === "canceled" || issue.state.type === "completed")) {
    return { ...base, state: "closed", stateReason: "duplicate", status: "Duplicate", duplicateOf: byIdentifier.get(dup.relatedIssueId)!.id };
  }
  const t = issue.state.type;
  const open = (status: NativeStatus): TargetState => ({ ...base, state: "open", stateReason: null, status });
  switch (t) {
    case "triage":
    case "backlog":
      return open("Backlog");
    case "unstarted":
      return open("Todo");
    case "started":
      return open(/review/i.test(issue.state.name) ? "In review" : "In progress");
    case "completed":
      return { ...base, state: "closed", stateReason: "completed", status: "Done" };
    case "canceled":
      return { ...base, state: "closed", stateReason: "not_planned", status: "Not planned" };
  }
}

/** Cut at `limit` without leaving half a reference token or half a surrogate pair. */
export function truncate(s: string, limit: number): string {
  let out = s.slice(0, limit);
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return out.replace(/\{\{l2g:[^}]*\}?$/, "");
}

function safeFilename(name: string): string {
  // Code points, not UTF-16 units: slicing through an emoji leaves a lone
  // surrogate, which encodeURIComponent rejects.
  const cleaned = [...name.replace(/[\u0000-\u001f/\\:*?"<>|]+/g, "_").replace(/^\.+/, "_")].slice(0, 120).join("");
  return cleaned || "file";
}

/**
 * Lower bound on wall-clock time under sliding per-minute and per-hour windows:
 * each hour's batch of `perHour` writes drains at `perMinute`. (Request latency
 * and any rate limiting GitHub imposes on top come on top of this.)
 */
export function etaHours(writes: number, perMinute: number, perHour: number): number {
  if (writes <= 0) return 0;
  const fullHours = Math.floor((writes - 1) / perHour);
  const lastBatch = writes - fullHours * perHour;
  return fullHours + Math.ceil(lastBatch / perMinute - 1) / 60;
}
