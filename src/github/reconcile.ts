import { parseMarker } from "../plan/markdown";
import type { GitHubReader, RepoState } from "./types";

/**
 * Work out what already exists in the target repo. The repo is the source of
 * truth: issues and comments are matched by their hidden <!-- linear:uuid -->
 * marker, labels and milestones by name. Uses list endpoints (not search,
 * whose index lags behind writes).
 */
export async function reconcile(
  reader: GitHubReader,
  target: { owner: string; repo: string; attachmentsRepo: string | null },
): Promise<RepoState> {
  const repo = await reader.getRepo(target.owner, target.repo);
  if (!repo) throw Object.assign(new Error(`Repository ${target.owner}/${target.repo} not found or not accessible`), { fatal: true });

  const [labels, milestones, issues, comments, attachmentPaths] = await Promise.all([
    reader.listLabels(),
    reader.listMilestones(),
    reader.listIssues(),
    reader.listComments(),
    target.attachmentsRepo ? reader.listRepoPaths(target.attachmentsRepo) : Promise.resolve(null),
  ]);

  const state: RepoState = {
    repo,
    labels: new Set(labels.map((l) => l.name.toLowerCase())),
    milestones: new Map(milestones.map((m) => [m.title, m.number])),
    issues: new Map(),
    comments: new Map(),
    attachmentPaths,
    duplicateMarkers: [],
  };

  // Oldest first, so if a crash ever did produce a duplicate we keep the original.
  for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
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
