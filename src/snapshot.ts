/**
 * The local, cached copy of everything read from Linear. Extract writes it
 * once; every later stage (and every test) reads only this.
 */

export interface LinearUser {
  id: string;
  name: string;
  displayName: string;
  email: string | null;
}

export interface LinearLabel {
  id: string;
  name: string;
  color: string; // "#rrggbb"
  description: string | null;
  parentName: string | null; // label groups: "Group/Child"
}

export type LinearStateType =
  | "triage"
  | "backlog"
  | "unstarted"
  | "started"
  | "completed"
  | "canceled";

export interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  userId: string | null;
  /** Bot / integration author name when there is no user. */
  externalAuthor: string | null;
  parentId: string | null; // threaded replies
}

export type LinearRelationType = "blocks" | "duplicate" | "related";

export interface LinearRelation {
  type: LinearRelationType;
  /** Identifier of the *other* issue, e.g. "ENG-12". Direction: this issue <type> other. */
  relatedIssueId: string;
}

export interface LinearIssue {
  id: string; // uuid
  identifier: string; // "ENG-123"
  number: number;
  teamKey: string;
  title: string;
  description: string | null;
  url: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  canceledAt: string | null;
  archivedAt: string | null;
  priority: number; // 0 none, 1 urgent .. 4 low
  estimate: number | null;
  dueDate: string | null;
  state: { name: string; type: LinearStateType };
  creatorId: string | null;
  assigneeId: string | null;
  labelIds: string[];
  parentId: string | null; // uuid of parent issue
  projectName: string | null;
  cycle: { number: number; name: string | null } | null;
  relations: LinearRelation[];
  comments: LinearComment[];
}

export interface DownloadedFile {
  /** Original uploads.linear.app URL as it appears in markdown. */
  url: string;
  sha256: string;
  filename: string;
  size: number;
  contentType: string | null;
}

export interface Snapshot {
  version: 1;
  extractedAt: string;
  /** Team keys this snapshot was extracted for; null = every team. (Absent in snapshots from 0.1.0.) */
  teams?: string[] | null;
  organization: { urlKey: string; name: string };
  users: LinearUser[];
  labels: LinearLabel[];
  projects: { name: string; description: string | null; targetDate: string | null; state: string }[];
  cycles: { teamKey: string; number: number; name: string | null; endsAt: string | null }[];
  issues: LinearIssue[];
  files: DownloadedFile[];
}
