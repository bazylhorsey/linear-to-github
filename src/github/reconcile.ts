import { parseMarker } from "../plan/markdown";
import type { GhComment, GhIssue, GitHubReader, MigrationState, RepoInfo } from "./types";

/**
 * Work out what already exists in the target repos. The repos are the source
 * of truth: issues and comments are matched by their hidden
 * <!-- linear:uuid --> marker, labels and milestones by name. Uses list
 * endpoints (not search, whose index lags behind writes).
 */
export async function reconcile(
  reader: GitHubReader,
  target: { repos: string[]; attachmentsRepo: string | null; issueFields: boolean },
): Promise<MigrationState> {
  const repos = new Map<string, RepoInfo>();
  const issues: GhIssue[] = [];
  const comments: GhComment[] = [];
  for (const name of target.repos) {
    const meta = await reader.getRepo(name);
    if (!meta) throw Object.assign(new Error(`Repository ${reader.owner}/${name} not found or not accessible`), { fatal: true });
    const [labels, milestones, repoIssues, repoComments] = await Promise.all([
      reader.listLabels(name),
      reader.listMilestones(name),
      reader.listIssues(name),
      reader.listComments(name),
    ]);
    repos.set(name, {
      name,
      meta,
      labels: new Set(labels.map((l) => l.name.toLowerCase())),
      milestones: new Map(milestones.map((m) => [m.title, m.number])),
    });
    issues.push(...repoIssues);
    comments.push(...repoComments);
  }

  const state: MigrationState = {
    owner: reader.owner,
    repos,
    issues: new Map(),
    comments: new Map(),
    attachmentPaths: target.attachmentsRepo ? await reader.listRepoPaths(target.attachmentsRepo) : null,
    attachmentsRepoMeta: target.attachmentsRepo ? await reader.getRepo(target.attachmentsRepo) : null,
    duplicateMarkers: [],
    // Any issue carrying a status proves the feature is on. Absence proves nothing.
    statusSupported: issues.some((i) => i.status !== null) ? true : null,
    issueFields: target.issueFields && [...repos.values()][0]?.meta.ownerType === "Organization" ? await reader.listIssueFields() : null,
  };

  // Oldest first, so if a crash ever did produce a duplicate we keep the original.
  for (const issue of [...issues].sort((a, b) => a.id - b.id)) {
    const uuid = parseMarker(issue.body);
    if (!uuid) continue;
    if (state.issues.has(uuid)) state.duplicateMarkers.push(uuid);
    else state.issues.set(uuid, issue);
  }
  for (const c of [...comments].sort((a, b) => a.id - b.id)) {
    const uuid = parseMarker(c.body);
    if (uuid && !state.comments.has(uuid)) state.comments.set(uuid, c);
  }
  return state;
}
