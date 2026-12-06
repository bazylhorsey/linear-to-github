import type { Plan } from "./plan/ops";
import type { MigrationState } from "./github/types";
import type { Snapshot } from "./snapshot";

function csvCell(s: string | number): string {
  const v = String(s);
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Linear identifier → GitHub URL, for redirects. Built from the repo itself (reconciled markers). */
export function mappingCsv(snapshot: Snapshot, state: MigrationState): string {
  const rows = [["linear_id", "linear_url", "github_repo", "github_number", "github_url"]];
  for (const i of snapshot.issues) {
    const gh = state.issues.get(i.id);
    if (gh) rows.push([i.identifier, i.url, `${state.owner}/${gh.repo}`, String(gh.number), gh.htmlUrl]);
  }
  return rows.map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

export function formatDuration(hours: number): string {
  if (hours < 1 / 60) return "under a minute";
  if (hours < 1) return `~${Math.ceil(hours * 60)} min`;
  return `~${hours.toFixed(1)} h`;
}

export function planSummary(plan: Plan): string {
  const labels: Record<string, string> = {
    ensureLabel: "labels",
    ensureMilestone: "milestones",
    ensureAttachmentRepo: "attachments repo",
    ensureFiles: "attachment commits",
    ensureIssue: "issues",
    ensureComment: "comments",
    ensureSubIssue: "sub-issue links",
    ensureBlockedBy: "blocked-by links",
    ensureIssueBody: "issue cross-reference rewrites (up to)",
    ensureCommentBody: "comment cross-reference rewrites (up to)",
    ensureState: "status updates",
  };
  const files = plan.ops.reduce((n, o) => n + (o.kind === "ensureFiles" ? o.files.length : 0), 0);
  const lines = [`Plan for ${plan.target.repos.map((r) => `${plan.target.owner}/${r}`).join(", ")}:`];
  for (const [kind, label] of Object.entries(labels)) {
    const n = plan.counts[kind];
    if (n) lines.push(`  ${String(n).padStart(6)}  ${label}${kind === "ensureFiles" ? ` (${files} files)` : ""}`);
  }
  if (plan.ops.length === 0) lines.push("  Nothing to do: the repository is up to date.");
  lines.push("");
  lines.push(`Writes: ~${plan.writes} at ${plan.eta.perHour}/hour and ${plan.eta.perMinute}/min → ETA ${formatDuration(plan.eta.hours)}`);
  if (plan.eta.hours > 1) lines.push("  The run is resumable: interrupt it any time and re-run `apply` to continue.");
  if (plan.warnings.length) {
    lines.push("", `Warnings (${plan.warnings.length}):`);
    for (const w of plan.warnings) lines.push(`  [${w.code}] ${w.message}`);
  }
  return lines.join("\n");
}
