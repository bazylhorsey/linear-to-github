import type { GhComment, GhIssue, GhRepo, GitHubReader, GitHubWriter, IssuePatch, NewFile } from "../src/github/types";

/**
 * In-memory GitHub. Implements both halves of the boundary, with fault
 * injection: `crashAfterWrite = k` applies the k-th write and then throws a
 * fatal error, which is exactly "process died after GitHub accepted the write
 * but before the journal line landed".
 */
export class FakeGitHub implements GitHubReader, GitHubWriter {
  writes = 0;
  crashAfterWrite: number | null = null;
  /** Fail (without applying) the n-th write with this status, once. */
  failWrite: { at: number; status: number; applyFirst?: boolean } | null = null;
  supportsStatus = true;

  repo: GhRepo = { id: 1, private: true, visibility: "private", ownerType: "Organization", defaultBranch: "main" };
  labels: { name: string; color: string }[] = [];
  milestones: { title: string; number: number; state: string }[] = [];
  issues: (GhIssue & { title: string; milestone?: number; status?: string; duplicateOf?: number })[] = [];
  comments: GhComment[] = [];
  subIssues = new Map<number, number[]>(); // parent number → child ids
  blockedBy = new Map<number, number[]>(); // issue number → blocker ids
  repos = new Map<string, Map<string, Buffer>>(); // extra repos (attachments)
  private nextId = 1000;

  constructor(private readonly owner = "acme", private readonly name = "app") {}

  private async write<T>(fn: () => T): Promise<T> {
    const n = ++this.writes;
    if (this.failWrite?.at === n) {
      const { status, applyFirst } = this.failWrite;
      this.failWrite = null;
      if (applyFirst) fn(); // e.g. a 502 after the server committed the write
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    }
    const r = fn();
    if (this.crashAfterWrite === n) throw Object.assign(new Error(`simulated crash after write ${n}`), { fatal: true });
    return r;
  }

  // ── Reader ────────────────────────────────────────────────────────────────
  async getRepo(owner: string, repo: string) {
    return owner === this.owner && repo === this.name ? this.repo : null;
  }
  async listLabels() {
    return this.labels.map((l) => ({ name: l.name }));
  }
  async listMilestones() {
    return this.milestones.map(({ title, number }) => ({ title, number }));
  }
  async listIssues() {
    return this.issues.map(clone);
  }
  async listComments() {
    return this.comments.map((c) => ({ ...c }));
  }
  async listRecentIssues(limit: number) {
    return [...this.issues].reverse().slice(0, limit).map(clone);
  }
  async listIssueComments(n: number) {
    return this.comments.filter((c) => c.issueNumber === n).map((c) => ({ ...c }));
  }
  async listSubIssueIds(n: number) {
    return [...(this.subIssues.get(n) ?? [])];
  }
  async listBlockedByIds(n: number) {
    return [...(this.blockedBy.get(n) ?? [])];
  }
  async listRepoPaths(repo: string) {
    const r = this.repos.get(repo);
    return r ? new Set(r.keys()) : null;
  }
  async isAssignable(login: string) {
    return login !== "outsider";
  }

  // ── Writer ────────────────────────────────────────────────────────────────
  createLabel(name: string, color: string) {
    return this.write(() => {
      if (this.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) throw Object.assign(new Error("already_exists"), { status: 422 });
      this.labels.push({ name, color });
    });
  }
  createMilestone(m: { title: string; state: "open" | "closed" }) {
    return this.write(() => {
      if (this.milestones.some((x) => x.title === m.title)) throw Object.assign(new Error("already_exists"), { status: 422 });
      const number = this.milestones.length + 1;
      this.milestones.push({ title: m.title, number, state: m.state });
      return { number };
    });
  }
  createIssue(i: { title: string; body: string; labels: string[]; assignees: string[]; milestone?: number }) {
    return this.write(() => {
      for (const l of i.labels) this.ensureLabel(l);
      const number = this.issues.length + 1;
      const issue = { id: this.nextId++, number, htmlUrl: `https://github.com/${this.owner}/${this.name}/issues/${number}`, title: i.title, body: i.body, state: "open" as const, stateReason: null, labels: [...i.labels], assignees: [...i.assignees], milestone: i.milestone };
      this.issues.push(issue);
      return clone(issue);
    });
  }
  updateIssue(number: number, p: IssuePatch) {
    return this.write(() => {
      const issue = this.issues.find((i) => i.number === number);
      if (!issue) throw Object.assign(new Error("Not Found"), { status: 404 });
      if (p.status !== undefined) {
        if (!this.supportsStatus) throw Object.assign(new Error("Invalid request: status is not a permitted key"), { status: 422 });
        issue.status = p.status;
      }
      if (p.body !== undefined) issue.body = p.body ?? "";
      if (p.state) {
        if (p.state !== issue.state) issue.stateReason = p.state === "closed" ? (p.state_reason ?? "completed") : "reopened";
        issue.state = p.state;
      }
      if (p.duplicate_issue_id !== undefined) issue.duplicateOf = p.duplicate_issue_id;
      if (p.labels) {
        for (const l of p.labels) this.ensureLabel(l);
        issue.labels = [...p.labels];
      }
      return clone(issue);
    });
  }
  createComment(issueNumber: number, body: string) {
    return this.write(() => {
      const c = { id: this.nextId++, issueNumber, body };
      this.comments.push(c);
      return { ...c };
    });
  }
  updateComment(id: number, body: string) {
    return this.write(() => {
      this.comments.find((c) => c.id === id)!.body = body;
    });
  }
  addSubIssue(parent: number, childId: number) {
    return this.write(() => {
      const kids = this.subIssues.get(parent) ?? [];
      if (kids.includes(childId)) throw Object.assign(new Error("already a sub-issue"), { status: 422 });
      this.subIssues.set(parent, [...kids, childId]);
    });
  }
  addBlockedBy(n: number, blockerId: number) {
    return this.write(() => {
      const b = this.blockedBy.get(n) ?? [];
      if (b.includes(blockerId)) throw Object.assign(new Error("already exists"), { status: 422 });
      this.blockedBy.set(n, [...b, blockerId]);
    });
  }
  createRepo(name: string) {
    return this.write(() => {
      this.repos.set(name, new Map([["README.md", Buffer.from("# attachments\n")]]));
    });
  }
  async commitFiles(repo: string, files: NewFile[]) {
    // blobs + tree + commit are invisible until the ref update (the last write)
    for (let i = 0; i < files.length + 2; i++) await this.write(() => {});
    await this.write(() => {
      const r = this.repos.get(repo)!;
      for (const f of files) r.set(f.path, f.content);
    });
  }

  private ensureLabel(name: string) {
    if (!this.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) this.labels.push({ name, color: "ededed" });
  }

  /** Everything observable, with volatile ids normalised, for comparing runs. */
  observable() {
    const num = new Map(this.issues.map((i) => [i.id, i.number]));
    return {
      labels: this.labels.map((l) => l.name).sort(),
      milestones: this.milestones.map((m) => `${m.number}:${m.title}:${m.state}`),
      issues: this.issues.map(({ id: _id, ...i }) => ({ ...i, duplicateOf: i.duplicateOf && num.get(i.duplicateOf) })),
      comments: this.comments.map(({ id: _id, ...c }) => c),
      subIssues: [...this.subIssues].map(([p, kids]) => [p, kids.map((k) => num.get(k))]),
      blockedBy: [...this.blockedBy].map(([p, b]) => [p, b.map((k) => num.get(k))]),
      repos: [...this.repos].map(([n, files]) => [n, [...files.keys()].sort()]),
    };
  }
}

function clone<T extends GhIssue>(i: T): GhIssue {
  return { id: i.id, number: i.number, htmlUrl: i.htmlUrl, body: i.body, state: i.state, stateReason: i.stateReason, labels: [...i.labels], assignees: [...i.assignees] };
}
