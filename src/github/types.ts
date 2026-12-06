/**
 * The GitHub boundary. The planner only ever receives a GitHubReader, so a dry
 * run cannot write by construction. Only apply() is handed a GitHubWriter.
 *
 * One migration targets one owner (user or org) and one or more repos under
 * it, so every repo-scoped call takes the repo name.
 */

export interface GhIssue {
  repo: string;
  id: number; // database id (used by sub-issue / dependency / duplicate endpoints)
  number: number;
  htmlUrl: string;
  body: string;
  state: "open" | "closed";
  stateReason: string | null;
  /** Native issue status name, or null (unset, or statuses unavailable). */
  status: string | null;
  labels: string[];
  assignees: string[];
  /** Ids of issue fields that have a value; undefined if the response didn't include issue_field_values. */
  fieldIds?: number[];
}

export interface GhComment {
  repo: string;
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

export interface IssueField {
  id: number;
  name: string;
  dataType: "text" | "date" | "single_select" | "multi_select" | "number";
  options: { id: number; name: string }[];
}

export interface GitHubReader {
  readonly owner: string;
  getRepo(repo: string): Promise<GhRepo | null>;
  listLabels(repo: string): Promise<{ name: string }[]>;
  listMilestones(repo: string): Promise<{ title: string; number: number }[]>;
  /** All issues (open + closed), pull requests excluded. Uses the list endpoint, never search. */
  listIssues(repo: string): Promise<GhIssue[]>;
  /** Repo-wide issue comments. */
  listComments(repo: string): Promise<GhComment[]>;
  /** Most recently created issues, newest first (used to verify an ambiguous create). */
  listRecentIssues(repo: string, limit: number): Promise<GhIssue[]>;
  listIssueComments(repo: string, issueNumber: number): Promise<GhComment[]>;
  listSubIssueIds(repo: string, parentNumber: number): Promise<number[]>;
  listBlockedByIds(repo: string, issueNumber: number): Promise<number[]>;
  /** File paths in a repo's default branch, or null if the repo doesn't exist. */
  listRepoPaths(repo: string): Promise<Set<string> | null>;
  isAssignable(repo: string, login: string): Promise<boolean>;
  /** The org's issue fields; null for user-owned repos or when fields aren't available. */
  listIssueFields(): Promise<IssueField[] | null>;
}

export interface NewFile {
  path: string;
  content: Buffer;
}

export interface NewIssue {
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
  milestone?: number;
  issue_field_values?: { field_id: number; value: string | number }[];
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
  createLabel(repo: string, name: string, color: string, description: string): Promise<void>;
  createMilestone(repo: string, m: { title: string; description: string; due_on?: string; state: "open" | "closed" }): Promise<{ number: number }>;
  createIssue(repo: string, i: NewIssue): Promise<GhIssue>;
  updateIssue(repo: string, number: number, patch: IssuePatch): Promise<GhIssue>;
  createComment(repo: string, issueNumber: number, body: string): Promise<GhComment>;
  updateComment(repo: string, id: number, body: string): Promise<void>;
  addSubIssue(repo: string, parentNumber: number, childId: number): Promise<void>;
  addBlockedBy(repo: string, issueNumber: number, blockerId: number): Promise<void>;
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

export interface RepoInfo {
  name: string;
  meta: GhRepo;
  labels: Set<string>; // lowercase names
  milestones: Map<string, number>; // title → number
}

/** Everything reconcile learns about the target. Mutated by apply as it writes. */
export interface MigrationState {
  owner: string;
  repos: Map<string, RepoInfo>;
  issues: Map<string, GhIssue>; // linear uuid → issue (in whichever target repo)
  comments: Map<string, GhComment>; // linear uuid → comment
  /** Paths in the attachments repo, or null if it doesn't exist yet. */
  attachmentPaths: Set<string> | null;
  /** Linear uuids stamped on more than one GitHub issue (pre-existing duplicates). */
  duplicateMarkers: string[];
  /**
   * Native issue status availability. GitHub silently ignores `status` where
   * statuses aren't available, so this is learned from reads: true if any
   * issue in a target repo has a status; null = unknown (apply checks the
   * first write's response).
   */
  statusSupported: boolean | null;
  /** The org's issue fields, or null if unavailable. */
  issueFields: IssueField[] | null;
}
