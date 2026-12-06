import { markFatal, type GitHub } from "./client";
import type { GhComment, GhIssue, GhRepo, GitHubReader } from "./types";

type Json = any;

export function toIssue(i: Json): GhIssue {
  return {
    id: i.id,
    number: i.number,
    htmlUrl: i.html_url,
    body: i.body ?? "",
    state: i.state,
    stateReason: i.state_reason ?? null,
    labels: (i.labels ?? []).map((l: Json) => (typeof l === "string" ? l : l.name)),
    assignees: (i.assignees ?? []).map((a: Json) => a.login),
  };
}

function toComment(c: Json): GhComment {
  return { id: c.id, issueNumber: Number(String(c.issue_url).split("/").pop()), body: c.body ?? "" };
}

/** Read-only GitHub access. This is all the planner (and a dry run) ever gets. */
export class OctokitReader implements GitHubReader {
  constructor(
    protected readonly gh: GitHub,
    readonly owner: string,
    readonly repo: string,
  ) {}

  protected async get<T = Json>(route: string, params: Record<string, unknown> = {}): Promise<T | null> {
    try {
      return (await this.gh.request(route, { owner: this.owner, repo: this.repo, ...params })).data as T;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      markFatal(err);
    }
  }

  protected async all(route: string, params: Record<string, unknown> = {}): Promise<Json[]> {
    try {
      return await this.gh.paginate(route as never, { owner: this.owner, repo: this.repo, per_page: 100, ...params } as never);
    } catch (err) {
      markFatal(err);
    }
  }

  async getRepo(owner: string, repo: string): Promise<GhRepo | null> {
    const r = await this.get("GET /repos/{owner}/{repo}", { owner, repo });
    return r && { id: r.id, private: r.private, visibility: r.visibility ?? (r.private ? "private" : "public"), ownerType: r.owner.type, defaultBranch: r.default_branch };
  }
  async listLabels() {
    return (await this.all("GET /repos/{owner}/{repo}/labels")).map((l) => ({ name: l.name as string }));
  }
  async listMilestones() {
    return (await this.all("GET /repos/{owner}/{repo}/milestones", { state: "all" })).map((m) => ({ title: m.title as string, number: m.number as number }));
  }
  async listIssues() {
    // The list endpoint, not search: search's index lags behind writes.
    return (await this.all("GET /repos/{owner}/{repo}/issues", { state: "all", sort: "created", direction: "asc" })).filter((i) => !i.pull_request).map(toIssue);
  }
  async listComments() {
    return (await this.all("GET /repos/{owner}/{repo}/issues/comments", { sort: "created", direction: "asc" })).map(toComment);
  }
  async listRecentIssues(limit: number) {
    const page = (await this.get<Json[]>("GET /repos/{owner}/{repo}/issues", { state: "all", sort: "created", direction: "desc", per_page: Math.min(limit, 100) })) ?? [];
    return page.filter((i) => !i.pull_request).map(toIssue);
  }
  async listIssueComments(issue_number: number) {
    return (await this.all("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", { issue_number })).map(toComment);
  }
  async listSubIssueIds(issue_number: number) {
    return (await this.all("GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { issue_number })).map((i) => i.id as number);
  }
  async listBlockedByIds(issue_number: number) {
    return (await this.all("GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by", { issue_number })).map((i) => i.id as number);
  }
  async listRepoPaths(repo: string): Promise<Set<string> | null> {
    const r = await this.getRepo(this.owner, repo);
    if (!r) return null;
    try {
      const tree = await this.get("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", { repo, tree_sha: r.defaultBranch, recursive: "1" });
      if (tree?.truncated) throw new Error(`Tree of ${this.owner}/${repo} is too large to list in one request`);
      return new Set((tree?.tree ?? []).filter((e: Json) => e.type === "blob").map((e: Json) => e.path as string));
    } catch (err) {
      if ((err as { status?: number }).status === 409) return new Set(); // empty repository
      throw err;
    }
  }
  async isAssignable(assignee: string) {
    try {
      await this.gh.request("GET /repos/{owner}/{repo}/assignees/{assignee}", { owner: this.owner, repo: this.repo, assignee });
      return true;
    } catch (err) {
      if ((err as { status?: number }).status === 404) return false;
      markFatal(err);
    }
  }
}
