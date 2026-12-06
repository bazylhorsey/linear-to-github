import { markFatal, type GitHub } from "./client";
import type { GhComment, GhIssue, GhRepo, GitHubReader, IssueField, PathIndex } from "./types";

type Json = any;

export function toIssue(repo: string, i: Json): GhIssue {
  return {
    repo,
    id: i.id,
    number: i.number,
    htmlUrl: i.html_url,
    body: i.body ?? "",
    state: i.state,
    stateReason: i.state_reason ?? null,
    status: i.status?.name ?? null,
    labels: (i.labels ?? []).map((l: Json) => (typeof l === "string" ? l : l.name)),
    assignees: (i.assignees ?? []).map((a: Json) => a.login),
    fieldIds: Array.isArray(i.issue_field_values) ? i.issue_field_values.map((v: Json) => v.issue_field_id as number) : undefined,
  };
}

export function toComment(repo: string, c: Json): GhComment {
  return { repo, id: c.id, issueNumber: Number(String(c.issue_url).split("/").pop()), body: c.body ?? "" };
}

/** Read-only GitHub access. This is all the planner (and a dry run) ever gets. */
export class OctokitReader implements GitHubReader {
  constructor(
    protected readonly gh: GitHub,
    readonly owner: string,
  ) {}

  protected async get<T = Json>(route: string, params: Record<string, unknown>): Promise<T | null> {
    try {
      return (await this.gh.request(route, { owner: this.owner, ...params })).data as T;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      markFatal(err);
    }
  }

  protected async all(route: string, params: Record<string, unknown>): Promise<Json[]> {
    try {
      return await this.gh.paginate(route as never, { owner: this.owner, per_page: 100, ...params } as never);
    } catch (err) {
      markFatal(err);
    }
  }

  async getRepo(repo: string): Promise<GhRepo | null> {
    const r = await this.get("GET /repos/{owner}/{repo}", { repo });
    return r && { id: r.id, private: r.private, visibility: r.visibility ?? (r.private ? "private" : "public"), ownerType: r.owner.type, defaultBranch: r.default_branch };
  }
  async listLabels(repo: string) {
    return (await this.all("GET /repos/{owner}/{repo}/labels", { repo })).map((l) => ({ name: l.name as string }));
  }
  async listMilestones(repo: string) {
    return (await this.all("GET /repos/{owner}/{repo}/milestones", { repo, state: "all" })).map((m) => ({ title: m.title as string, number: m.number as number }));
  }
  async listIssues(repo: string) {
    // The list endpoint, not search: search's index lags behind writes.
    return (await this.all("GET /repos/{owner}/{repo}/issues", { repo, state: "all", sort: "created", direction: "asc" })).filter((i) => !i.pull_request).map((i) => toIssue(repo, i));
  }
  async listComments(repo: string) {
    return (await this.all("GET /repos/{owner}/{repo}/issues/comments", { repo, sort: "created", direction: "asc" })).map((c) => toComment(repo, c));
  }
  async listRecentIssues(repo: string, limit: number) {
    const page = (await this.get<Json[]>("GET /repos/{owner}/{repo}/issues", { repo, state: "all", sort: "created", direction: "desc", per_page: Math.min(limit, 100) })) ?? [];
    return page.filter((i) => !i.pull_request).map((i) => toIssue(repo, i));
  }
  async listIssueComments(repo: string, issue_number: number) {
    return (await this.all("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { repo, issue_number })).map((c) => toComment(repo, c));
  }
  async listSubIssueIds(repo: string, issue_number: number) {
    return (await this.all("GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { repo, issue_number })).map((i) => i.id as number);
  }
  async listBlockedByIds(repo: string, issue_number: number) {
    return (await this.all("GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by", { repo, issue_number })).map((i) => i.id as number);
  }
  async getIssue(repo: string, issue_number: number) {
    const i = await this.get("GET /repos/{owner}/{repo}/issues/{issue_number}", { repo, issue_number });
    return i && toIssue(repo, i);
  }
  async getComment(repo: string, comment_id: number) {
    const c = await this.get("GET /repos/{owner}/{repo}/issues/comments/{comment_id}", { repo, comment_id });
    return c && toComment(repo, c);
  }
  async authenticatedLogin() {
    try {
      return (await this.gh.request("GET /user")).data.login;
    } catch (err) {
      markFatal(err);
    }
  }
  async listRepoPaths(repo: string): Promise<PathIndex | null> {
    const r = await this.getRepo(repo);
    if (!r) return null;
    try {
      const tree = await this.get("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", { repo, tree_sha: r.defaultBranch, recursive: "1" });
      if (!tree?.truncated) return new Set((tree?.tree ?? []).filter((e: Json) => e.type === "blob").map((e: Json) => e.path as string));
      // Too big to list recursively (100,000 entries / 7 MB): list the top level
      // instead. Paths are <sha256>/<name>, so a present directory means the
      // content is there.
      const root = await this.get("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", { repo, tree_sha: r.defaultBranch });
      if (root?.truncated) throw new Error(`${this.owner}/${repo} has too many top-level entries to list`);
      return new DirIndex(new Set((root?.tree ?? []).filter((e: Json) => e.type === "tree").map((e: Json) => e.path as string)));
    } catch (err) {
      // Empty repository (no commits yet): exists, holds nothing. commitFiles makes the first commit.
      if ((err as { status?: number }).status === 409) return new Set();
      throw err;
    }
  }
  async isAssignable(repo: string, assignee: string) {
    try {
      await this.gh.request("GET /repos/{owner}/{repo}/assignees/{assignee}", { owner: this.owner, repo, assignee });
      return true;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return false;
      markFatal(err);
    }
  }
  async listIssueFields(): Promise<IssueField[] | null> {
    try {
      const data = (await this.gh.request("GET /orgs/{org}/issue-fields", { org: this.owner })).data as Json[];
      return data.map((f) => ({ id: f.id, name: f.name, dataType: f.data_type, options: (f.options ?? []).map((o: Json) => ({ id: o.id, name: o.name })) }));
    } catch (err) {
      const s = (err as { status?: number }).status;
      if (s === 404 || s === 403 || s === 410 || s === 422) return null; // not an org, not enabled, or no access
      markFatal(err);
    }
  }
}

/** PathIndex for a repo listed only at the top level: <dir>/<file> counts as present if <dir> is. */
class DirIndex implements PathIndex {
  private readonly added = new Set<string>();
  constructor(private readonly dirs: Set<string>) {}
  has(path: string) {
    return this.added.has(path) || this.dirs.has(path.split("/")[0]!);
  }
  add(path: string) {
    this.added.add(path);
  }
}
