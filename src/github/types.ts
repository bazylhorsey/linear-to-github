/**
 * The GitHub boundary. The planner only ever receives a GitHubReader, so a dry
 * run cannot write by construction. Only apply() is handed a GitHubWriter.
 */

export interface GhIssue {
  id: number; // database id (used by sub-issue / dependency endpoints)
  number: number;
  htmlUrl: string;
  body: string;
  state: "open" | "closed";
  stateReason: string | null;
  labels: string[];
  assignees: string[];
}

export interface GhComment {
  id: number;
  issueNumber: number;
  body: string;
}

export interface GhRepo {
  id: number;
  private: boolean;
  visibility: string;
  ownerType: "User" | "Organization";
  defaultBranch: string;
}

export interface GitHubReader {
  getRepo(owner: string, repo: string): Promise<GhRepo | null>;
  listLabels(): Promise<{ name: string }[]>;
  listMilestones(): Promise<{ title: string; number: number }[]>;
  /** All issues (open + closed), pull requests excluded. Uses the list endpoint, never search. */
  listIssues(): Promise<GhIssue[]>;
  /** Repo-wide issue comments. */
  listComments(): Promise<GhComment[]>;
  /** Most recently created issues, newest first (used to verify an ambiguous create). */
  listRecentIssues(limit: number): Promise<GhIssue[]>;
  listIssueComments(issueNumber: number): Promise<GhComment[]>;
  listSubIssueIds(parentNumber: number): Promise<number[]>;
  listBlockedByIds(issueNumber: number): Promise<number[]>;
  /** File paths in a repo's default branch, or null if the repo doesn't exist. */
  listRepoPaths(repo: string): Promise<Set<string> | null>;
  isAssignable(login: string): Promise<boolean>;
}

export interface NewFile {
  path: string;
  content: Buffer;
}

export interface IssuePatch {
  body?: string;
  state?: "open" | "closed";
  state_reason?: string | null;
  status?: string;
  duplicate_issue_id?: number;
  labels?: string[];
}

export interface GitHubWriter {
  createLabel(name: string, color: string, description: string): Promise<void>;
  createMilestone(m: { title: string; description: string; due_on?: string; state: "open" | "closed" }): Promise<{ number: number }>;
  createIssue(i: { title: string; body: string; labels: string[]; assignees: string[]; milestone?: number }): Promise<GhIssue>;
  updateIssue(number: number, patch: IssuePatch): Promise<GhIssue>;
  createComment(issueNumber: number, body: string): Promise<GhComment>;
  updateComment(id: number, body: string): Promise<void>;
  addSubIssue(parentNumber: number, childId: number): Promise<void>;
  addBlockedBy(issueNumber: number, blockerId: number): Promise<void>;
  createRepo(name: string, opts: { private: boolean; visibility: string; org: boolean }): Promise<void>;
  /** Commit files to the default branch of `repo` in one commit. Counts as files.length + 3 writes. */
  commitFiles(repo: string, files: NewFile[], message: string): Promise<void>;
}

/** HTTP-ish error shape shared by the real client and the fake. */
export interface GhError extends Error {
  status?: number;
  /** Set on errors that must abort the whole run (bad token, simulated crash). */
  fatal?: boolean;
}

export function errorStatus(err: unknown): number | undefined {
  return typeof err === "object" && err !== null && "status" in err
    ? Number((err as { status: unknown }).status)
    : undefined;
}

/** Everything reconcile learns about the target repo. Mutated by apply as it writes. */
export interface RepoState {
  repo: GhRepo;
  labels: Set<string>; // lowercase names
  milestones: Map<string, number>; // title → number
  issues: Map<string, GhIssue>; // linear uuid → issue
  comments: Map<string, GhComment>; // linear uuid → comment
  /** Paths in the attachments repo, or null if it doesn't exist yet. */
  attachmentPaths: Set<string> | null;
  /** GitHub issues stamped with the same Linear uuid more than once (pre-existing duplicates). */
  duplicateMarkers: string[];
}
