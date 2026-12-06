/**
 * The plan: an ordered list of idempotent "ensure" operations. Each op has a
 * stable id derived from Linear ids, so the journal and plan.json line up
 * across runs. Linear references are uuids; the executor resolves them to
 * GitHub numbers/ids from reconciled state + its own results.
 */

export type NativeStatus =
  | "Backlog"
  | "Todo"
  | "In progress"
  | "In review"
  | "Done"
  | "Not planned"
  | "Duplicate";

export interface TargetState {
  state: "open" | "closed";
  stateReason: "completed" | "not_planned" | "duplicate" | null;
  status: NativeStatus;
  /** Linear workflow state name, used as a label when native status isn't available. */
  linearStateName: string;
  /** Linear uuid of the issue this one duplicates. */
  duplicateOf: string | null;
}

export interface PlannedFile {
  sha256: string;
  path: string; // "<sha256>/<filename>" inside the attachments repo
  size: number;
}

export type Op =
  | { kind: "ensureAttachmentRepo"; id: "attachments:repo"; name: string }
  /** id is derived from the batch's paths: batches are re-cut on every plan (only missing files), so a positional id would be reused for different files. */
  | { kind: "ensureFiles"; id: `files:${string}`; files: PlannedFile[] }
  | { kind: "ensureLabel"; id: `label:${string}`; repo: string; name: string; color: string; description: string }
  | {
      kind: "ensureMilestone";
      id: `milestone:${string}`;
      repo: string;
      title: string;
      description: string;
      dueOn: string | null;
      closed: boolean;
    }
  | {
      kind: "ensureIssue";
      id: `issue:${string}`;
      repo: string;
      linearId: string;
      identifier: string;
      title: string;
      /** Template (see markdown.ts). Ends with the hidden marker. */
      body: string;
      labels: string[];
      assignees: string[];
      milestone: string | null;
      /** Org issue field values (priority, effort, dates). */
      fields: { fieldId: number; name: string; value: string | number }[];
      /** Labels to add instead if GitHub drops the field values. */
      fieldFallbackLabels: string[];
    }
  | { kind: "ensureComment"; id: `comment:${string}`; linearId: string; issue: string; body: string }
  | { kind: "ensureSubIssue"; id: `subissue:${string}`; parent: string; child: string }
  | { kind: "ensureBlockedBy"; id: `blockedby:${string}:${string}`; issue: string; blocker: string }
  | { kind: "ensureIssueBody"; id: `body:${string}`; issue: string; body: string }
  | { kind: "ensureCommentBody"; id: `commentbody:${string}`; comment: string; body: string }
  | { kind: "ensureState"; id: `state:${string}`; issue: string; target: TargetState };

export type OpKind = Op["kind"];

/** Ops that always perform at least one write when they aren't already satisfied. */
export function writesFor(op: Op): number {
  switch (op.kind) {
    case "ensureFiles":
      // one blob per file + tree + commit + ref update
      return op.files.length + 3;
    default:
      return 1;
  }
}

export interface PlanWarning {
  code:
    | "unmapped-user"
    | "unassignable-user"
    | "oversized-file"
    | "body-truncated"
    | "status-detection"
    | "missing-file"
    | "label-truncated"
    | "attachments-access"
    | "issue-fields";
  message: string;
  linear?: string;
}

export interface Plan {
  version: 1;
  createdAt: string;
  target: { owner: string; repo: string; repos: string[] };
  ops: Op[];
  warnings: PlanWarning[];
  counts: Record<string, number>;
  writes: number;
  eta: { hours: number; perHour: number; perMinute: number };
}
