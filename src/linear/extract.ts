import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { findUploadUrls } from "../plan/markdown";
import type { DownloadedFile, LinearComment, LinearIssue, LinearRelationType, Snapshot } from "../snapshot";
import type { LinearClient } from "./client";
import * as Q from "./queries";

type Json = any;

export interface ExtractOptions {
  client: LinearClient;
  dir: string; // snapshot directory
  teams: string[];
  log?: (line: string) => void;
}

export function snapshotPath(dir: string) {
  return join(dir, "snapshot.json");
}
export function filePath(dir: string, sha256: string) {
  return join(dir, "files", sha256);
}

/** decodeURIComponent that keeps the raw text when it isn't valid %-encoding (a literal "%" in a filename). */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Does a cached snapshot hold every team this run wants? */
export function snapshotCovers(snapshot: Snapshot, teams: string[]): boolean {
  if (snapshot.teams === undefined) return false; // 0.1.0 snapshot: unknown, re-extract
  if (snapshot.teams === null) return true; // all teams
  return teams.length > 0 && teams.every((t) => snapshot.teams!.includes(t));
}

export function loadSnapshot(dir: string): Snapshot | null {
  const p = snapshotPath(dir);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Snapshot) : null;
}

/** Read everything once and cache it locally. Re-running reuses already-downloaded files. */
export async function extract(o: ExtractOptions): Promise<Snapshot> {
  const { client, dir } = o;
  const log = o.log ?? (() => {});
  mkdirSync(join(dir, "files"), { recursive: true });
  const previous = loadSnapshot(dir);

  const organization = (await client.query<Json>(Q.ORGANIZATION)).organization;
  const collect = async <T>(q: string, key: string, map: (n: Json) => T) => {
    const out: T[] = [];
    for await (const n of client.paginate<Json>(q, (d) => d[key])) out.push(map(n));
    return out;
  };
  const users = await collect(Q.USERS, "users", (u) => ({ id: u.id, name: u.name, displayName: u.displayName, email: u.email ?? null }));
  const labels = await collect(Q.LABELS, "issueLabels", (l) => ({ id: l.id, name: l.name, color: l.color, description: l.description ?? null, parentName: l.parent?.name ?? null }));
  const projects = await collect(Q.PROJECTS, "projects", (p) => ({ name: p.name, description: p.description ?? null, targetDate: p.targetDate ?? null, state: p.status?.type ?? "" }));
  const cycles = await collect(Q.CYCLES, "cycles", (c) => ({ teamKey: c.team.key, number: c.number, name: c.name ?? null, endsAt: c.endsAt ?? null }));
  log(`Linear: ${users.length} users, ${labels.length} labels, ${projects.length} projects, ${cycles.length} cycles`);

  const filter = o.teams.length ? { team: { key: { in: o.teams } } } : undefined;
  const issues: LinearIssue[] = [];
  let trashed = 0;
  for await (const n of client.paginate<Json>(Q.ISSUES, (d) => d.issues, { filter })) {
    // Deleted in Linear (still in the 30-day trash): don't resurrect it on GitHub.
    if (n.trashed) {
      trashed++;
      continue;
    }
    let comments: Json[] = n.comments.nodes;
    for (let page = n.comments.pageInfo; page.hasNextPage; ) {
      const more = (await client.query<Json>(Q.ISSUE_COMMENTS, { id: n.id, after: page.endCursor })).issue.comments;
      comments = comments.concat(more.nodes);
      page = more.pageInfo;
    }
    let labelNodes: Json[] = n.labels.nodes;
    let relationNodes: Json[] = n.relations.nodes;
    if (n.labels.pageInfo.hasNextPage || n.relations.pageInfo.hasNextPage) {
      const extra = (await client.query<Json>(Q.ISSUE_LABELS_AND_RELATIONS, { id: n.id })).issue;
      labelNodes = extra.labels.nodes;
      relationNodes = extra.relations.nodes;
    }
    issues.push({
      id: n.id,
      identifier: n.identifier,
      number: n.number,
      teamKey: n.team.key,
      title: n.title,
      description: n.description ?? null,
      url: n.url,
      createdAt: n.createdAt,
      startedAt: n.startedAt ?? null,
      completedAt: n.completedAt ?? null,
      canceledAt: n.canceledAt ?? null,
      archivedAt: n.archivedAt ?? null,
      priority: n.priority ?? 0,
      estimate: n.estimate ?? null,
      dueDate: n.dueDate ?? null,
      state: { name: n.state.name, type: n.state.type },
      creatorId: n.creator?.id ?? null,
      assigneeId: n.assignee?.id ?? null,
      labelIds: labelNodes.map((l) => l.id),
      parentId: n.parent?.id ?? null,
      projectName: n.project?.name ?? null,
      cycle: n.cycle ? { number: n.cycle.number, name: n.cycle.name ?? null } : null,
      relations: relationNodes
        .filter((r) => ["blocks", "duplicate", "related"].includes(r.type) && r.relatedIssue)
        .map((r) => ({ type: r.type as LinearRelationType, relatedIssueId: r.relatedIssue.identifier })),
      comments: comments.map(
        (c): LinearComment => ({ id: c.id, body: c.body ?? "", createdAt: c.createdAt, userId: c.user?.id ?? null, externalAuthor: c.botActor?.name ?? null, parentId: c.parent?.id ?? null }),
      ),
    });
    if (issues.length % 250 === 0) log(`Linear: ${issues.length} issues read…`);
  }
  log(`Linear: ${issues.length} issues (including archived; ${trashed} deleted ones skipped), ${client.requests} requests`);

  // Files: everything on uploads.linear.app referenced from bodies or comments.
  const known = new Map((previous?.files ?? []).map((f) => [f.url, f]));
  const urls = new Set(issues.flatMap((i) => [i.description, ...i.comments.map((c) => c.body)].flatMap(findUploadUrls)));
  const files: DownloadedFile[] = [];
  let downloaded = 0;
  for (const url of urls) {
    const cached = known.get(url);
    if (cached && existsSync(filePath(dir, cached.sha256))) {
      files.push(cached);
      continue;
    }
    try {
      const { bytes, contentType, filename } = await client.download(url);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      writeFileSync(filePath(dir, sha256), bytes);
      files.push({ url, sha256, filename: filename ?? (safeDecode(basename(new URL(url).pathname)) || "file"), size: bytes.length, contentType });
      downloaded++;
    } catch (err) {
      log(`warning: ${(err as Error).message}`);
    }
  }
  log(`Linear: ${urls.size} attachments (${downloaded} downloaded, ${files.length - downloaded} cached)`);

  const snapshot: Snapshot = { version: 1, extractedAt: new Date().toISOString(), teams: o.teams.length ? [...o.teams].sort() : null, organization, users, labels, projects, cycles, issues, files };
  const tmp = snapshotPath(dir) + ".tmp";
  writeFileSync(tmp, JSON.stringify(snapshot));
  renameSync(tmp, snapshotPath(dir));
  return snapshot;
}
