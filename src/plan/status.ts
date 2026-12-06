import type { GhIssue } from "../github/types";
import type { TargetState } from "./ops";

/** Label used for the workflow state when native issue status isn't available. */
export function statusLabel(t: TargetState): string {
  return `status: ${t.linearStateName}`.slice(0, 50);
}

/** Does this issue already show the target state? Used by both planner and apply. */
export function stateSatisfied(issue: GhIssue, t: TargetState, native: boolean): boolean {
  if (issue.state !== t.state) return false;
  if (t.state === "closed" && issue.stateReason !== t.stateReason) return false;
  if (native) return issue.status === t.status;
  return t.state === "closed" || issue.labels.some((l) => l.toLowerCase() === statusLabel(t).toLowerCase());
}
