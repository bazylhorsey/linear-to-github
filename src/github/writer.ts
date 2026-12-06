import { markFatal, type GitHub } from "./client";
import { toIssue } from "./reader";
import type { GhComment, GhIssue, GitHubWriter, IssuePatch, NewFile } from "./types";
import type { WriteBudget } from "./write-budget";

/**
 * Every write goes through the proactive budget first. Creates of issues and
 * comments disable the retry plugin: a blind retry after an ambiguous 5xx is
 * how duplicates happen; apply() verifies via the marker instead.
 */
export class OctokitWriter implements GitHubWriter {
  constructor(
    private readonly gh: GitHub,
    private readonly owner: string,
    private readonly repo: string,
    private readonly budget: WriteBudget,
    private readonly onWrite: () => void = () => {},
  ) {}

  private async send(route: string, params: Record<string, unknown>, opts: { noRetry?: boolean } = {}) {
    await this.budget.take();
    this.onWrite();
    try {
      const res = await this.gh.request(route, {
        owner: this.owner,
        repo: this.repo,
        ...params,
        ...(opts.noRetry ? { request: { retries: 0 } } : {}),
      });
      return res.data as any;
    } catch (err) {
      markFatal(err);
    }
  }

  async createLabel(name: string, color: string, description: string) {
    await this.send("POST /repos/{owner}/{repo}/labels", { name, color, description });
  }
  async createMilestone(m: { title: string; description: string; due_on?: string; state: "open" | "closed" }) {
    const r = await this.send("POST /repos/{owner}/{repo}/milestones", m);
    return { number: r.number as number };
  }
  async createIssue(i: { title: string; body: string; labels: string[]; assignees: string[]; milestone?: number }): Promise<GhIssue> {
    return toIssue(await this.send("POST /repos/{owner}/{repo}/issues", i, { noRetry: true }));
  }
  async updateIssue(issue_number: number, patch: IssuePatch): Promise<GhIssue> {
    return toIssue(await this.send("PATCH /repos/{owner}/{repo}/issues/{issue_number}", { issue_number, ...patch }));
  }
  async createComment(issue_number: number, body: string): Promise<GhComment> {
    const c = await this.send("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", { issue_number, body }, { noRetry: true });
    return { id: c.id, issueNumber: issue_number, body: c.body ?? body };
  }
  async updateComment(comment_id: number, body: string) {
    await this.send("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", { comment_id, body });
  }
  async addSubIssue(issue_number: number, sub_issue_id: number) {
    await this.send("POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", { issue_number, sub_issue_id });
  }
  async addBlockedBy(issue_number: number, issue_id: number) {
    await this.send("POST /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by", { issue_number, issue_id });
  }
  async createRepo(name: string, opts: { private: boolean; visibility: string; org: boolean }) {
    const body = {
      name,
      description: `Attachments migrated from Linear for ${this.owner}/${this.repo}`,
      private: opts.private,
      ...(opts.org ? { visibility: opts.visibility } : {}),
      auto_init: true, // the Git Data API can't commit to an empty repository
      has_issues: false,
      has_wiki: false,
      has_projects: false,
    };
    if (opts.org) await this.send("POST /orgs/{org}/repos", { org: this.owner, ...body });
    else await this.send("POST /user/repos", body);
  }

  /** blobs → tree → commit → ref. files.length + 3 writes, one commit. */
  async commitFiles(repo: string, files: NewFile[], message: string) {
    const meta = (await this.gh.request("GET /repos/{owner}/{repo}", { owner: this.owner, repo })).data;
    const branch = meta.default_branch;
    const ref = (await this.gh.request("GET /repos/{owner}/{repo}/git/ref/{ref}", { owner: this.owner, repo, ref: `heads/${branch}` })).data;
    const parent = (await this.gh.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", { owner: this.owner, repo, commit_sha: ref.object.sha })).data;
    const tree = [];
    for (const f of files) {
      const blob = await this.send("POST /repos/{owner}/{repo}/git/blobs", { repo, content: f.content.toString("base64"), encoding: "base64" });
      tree.push({ path: f.path, mode: "100644" as const, type: "blob" as const, sha: blob.sha as string });
    }
    const newTree = await this.send("POST /repos/{owner}/{repo}/git/trees", { repo, base_tree: parent.tree.sha, tree });
    const commit = await this.send("POST /repos/{owner}/{repo}/git/commits", { repo, message, tree: newTree.sha, parents: [parent.sha] });
    await this.send("PATCH /repos/{owner}/{repo}/git/refs/{ref}", { repo, ref: `heads/${branch}`, sha: commit.sha });
  }
}
