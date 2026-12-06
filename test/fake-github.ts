import type { GhComment, GhIssue, GhRepo, GitHubReader, GitHubWriter, IssueField, IssuePatch, NewFile, NewIssue } from "../src/github/types";

type FakeIssue = GhIssue & { title: string; milestone?: number; duplicateOf?: number; fields: Record<number, string | number> };

interface FakeRepo {
  meta: GhRepo;
  labels: { name: string; color: string }[];
  milestones: { title: string; number: number; state: string; dueOn?: string }[];
  issues: FakeIssue[];
  comments: GhComment[];
  subIssues: Map<number, number[]>; // parent number → child ids
  blockedBy: Map<number, number[]>; // issue number → blocker ids
  files: Map<string, Buffer> | null; // git contents (attachments repo)
  nextNumber: number; // GitHub never reuses issue numbers
}

/**
 * In-memory GitHub for one owner and any number of repos. Implements both
 * halves of the boundary, with fault injection:
 *  - crashAfterWrite = k applies the k-th write then throws a fatal error:
 *    "the process died after GitHub accepted the write, before the journal line landed".
 *  - failWrite makes one write fail with a status (optionally after applying it).
 * Like real GitHub, `status` and issue field values are silently ignored when
 * the feature isn't available.
 */
export class FakeGitHub implements GitHubReader, GitHubWriter {
  writes = 0;
  crashAfterWrite: number | null = null;
  failWrite: { at: number; status: number; applyFirst?: boolean } | null = null;
  supportsStatus = true;
  /** Org issue fields; null = user-owned / not enabled. */
  issueFields: IssueField[] | null = null;
  /** Whether the API accepts field values (false = silently dropped). */
  fieldsEnabled = true;
  /** The token's user. */
  login = "migrator";
  /** Called after each issue is created, e.g. to mimic a workflow labelling new issues behind our back. */
  afterCreate: ((repo: string, issue: FakeIssue) => void) | null = null;

  readonly repos = new Map<string, FakeRepo>();
  private nextId = 1000;

  constructor(
    readonly owner = "acme",
    repoNames: string[] = ["app"],
    readonly ownerType: "Organization" | "User" = "Organization",
  ) {
    for (const n of repoNames) this.addRepo(n, false);
  }

  addRepo(name: string, withFiles: boolean, visibility = "private") {
    this.repos.set(name, {
      meta: { id: this.nextId++, private: visibility !== "public", visibility, ownerType: this.ownerType, defaultBranch: "main" },
      labels: [],
      milestones: [],
      issues: [],
      comments: [],
      subIssues: new Map(),
      blockedBy: new Map(),
      files: withFiles ? new Map([["README.md", Buffer.from("# attachments\n")]]) : null,
      nextNumber: 1,
    });
  }

  private r(name: string): FakeRepo {
    const r = this.repos.get(name);
    if (!r) throw Object.assign(new Error(`Not Found: ${name}`), { status: 404 });
    return r;
  }

  private async write<T>(fn: () => T): Promise<T> {
    const n = ++this.writes;
    if (this.failWrite?.at === n) {
      const { status, applyFirst } = this.failWrite;
      this.failWrite = null;
      if (applyFirst) fn(); // e.g. a 502 after the server committed the write
      throw Object.assign(new Error(`HTTP ${status}`), { status });
    }
    const out = fn();
    if (this.crashAfterWrite === n) throw Object.assign(new Error(`simulated crash after write ${n}`), { fatal: true });
    return out;
  }

  private view(repo: string, i: FakeIssue): GhIssue {
    return {
      repo,
      id: i.id,
      number: i.number,
      htmlUrl: i.htmlUrl,
      body: i.body,
      state: i.state,
      stateReason: i.stateReason,
      status: this.supportsStatus ? i.status : null,
      labels: [...i.labels],
      assignees: [...i.assignees],
      fieldIds: Object.keys(i.fields).map(Number),
    };
  }

  // ── Reader ────────────────────────────────────────────────────────────────
  async getRepo(repo: string) {
    return this.repos.get(repo)?.meta ?? null;
  }
  async listLabels(repo: string) {
    return this.r(repo).labels.map((l) => ({ name: l.name }));
  }
  async listMilestones(repo: string) {
    return this.r(repo).milestones.map(({ title, number }) => ({ title, number }));
  }
  async listIssues(repo: string) {
    return this.r(repo).issues.map((i) => this.view(repo, i));
  }
  async listComments(repo: string) {
    return this.r(repo).comments.map((c) => ({ ...c }));
  }
  async listRecentIssues(repo: string, limit: number) {
    return [...this.r(repo).issues].reverse().slice(0, limit).map((i) => this.view(repo, i));
  }
  async listIssueComments(repo: string, n: number) {
    return this.r(repo).comments.filter((c) => c.issueNumber === n).map((c) => ({ ...c }));
  }
  async listSubIssueIds(repo: string, n: number) {
    return [...(this.r(repo).subIssues.get(n) ?? [])];
  }
  async listBlockedByIds(repo: string, n: number) {
    return [...(this.r(repo).blockedBy.get(n) ?? [])];
  }
  async listRepoPaths(repo: string) {
    const r = this.repos.get(repo);
    return r ? new Set(r.files?.keys() ?? []) : null;
  }
  async getIssue(repo: string, number: number) {
    const i = this.repos.get(repo)?.issues.find((x) => x.number === number);
    return i ? this.view(repo, i) : null;
  }
  async getComment(repo: string, id: number) {
    const c = this.repos.get(repo)?.comments.find((x) => x.id === id);
    return c ? { ...c } : null;
  }
  async authenticatedLogin() {
    return this.login;
  }
  async isAssignable(_repo: string, login: string) {
    return login !== "outsider";
  }
  async listIssueFields() {
    return this.issueFields;
  }

  // ── Writer ────────────────────────────────────────────────────────────────
  createLabel(repo: string, name: string, color: string) {
    return this.write(() => {
      const r = this.r(repo);
      if (r.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) throw Object.assign(new Error("already_exists"), { status: 422 });
      r.labels.push({ name, color });
    });
  }
  createMilestone(repo: string, m: { title: string; state: "open" | "closed"; due_on?: string }) {
    return this.write(() => {
      const r = this.r(repo);
      if (r.milestones.some((x) => x.title === m.title)) throw Object.assign(new Error("already_exists"), { status: 422 });
      const number = r.milestones.length + 1;
      r.milestones.push({ title: m.title, number, state: m.state, ...(m.due_on ? { dueOn: m.due_on } : {}) });
      return { number };
    });
  }
  createIssue(repo: string, i: NewIssue) {
    return this.write(() => {
      const r = this.r(repo);
      const fields: Record<number, string | number> = {};
      for (const v of i.issue_field_values ?? []) {
        const f = this.issueFields?.find((x) => x.id === v.field_id);
        if (!f) throw Object.assign(new Error(`Unknown issue field ${v.field_id}`), { status: 422 });
        if (f.dataType === "single_select" && !f.options.some((o) => o.name === v.value)) throw Object.assign(new Error(`Invalid option "${v.value}"`), { status: 422 });
        if (this.fieldsEnabled) fields[v.field_id] = v.value;
      }
      for (const l of i.labels) this.ensureLabel(r, l);
      const number = r.nextNumber++;
      const issue: FakeIssue = {
        repo,
        id: this.nextId++,
        number,
        htmlUrl: `https://github.com/${this.owner}/${repo}/issues/${number}`,
        title: i.title,
        body: i.body,
        state: "open",
        stateReason: null,
        status: "Backlog",
        labels: [...i.labels],
        assignees: [...i.assignees],
        milestone: i.milestone,
        fields,
      };
      if (issue.assignees.length) issue.status = "Todo"; // assigning bumps Backlog → Todo
      r.issues.push(issue);
      const view = this.view(repo, issue);
      this.afterCreate?.(repo, issue);
      return view;
    });
  }
  updateIssue(repo: string, number: number, p: IssuePatch) {
    return this.write(() => {
      const issue = this.r(repo).issues.find((i) => i.number === number);
      if (!issue) throw Object.assign(new Error("Not Found"), { status: 404 });
      if (p.status !== undefined && this.supportsStatus) {
        // "Setting a status also updates state and state_reason as needed." (silently ignored without statuses)
        issue.status = p.status;
        const implied: Record<string, string> = { Done: "completed", "Not planned": "not_planned", Duplicate: "duplicate" };
        if (implied[p.status]) {
          issue.state = "closed";
          issue.stateReason = implied[p.status]!;
        } else if (issue.state === "closed") {
          issue.state = "open";
          issue.stateReason = "reopened";
        }
      }
      if (p.body !== undefined) issue.body = p.body ?? "";
      // "state_reason: Ignored unless state is changed."
      if (p.state && p.state !== issue.state) {
        issue.stateReason = p.state === "closed" ? (p.state_reason ?? "completed") : "reopened";
        issue.state = p.state;
      }
      if (p.duplicate_issue_id !== undefined) issue.duplicateOf = p.duplicate_issue_id;
      if (p.labels) {
        for (const l of p.labels) this.ensureLabel(this.r(repo), l);
        issue.labels = [...p.labels];
      }
      return this.view(repo, issue);
    });
  }
  addLabels(repo: string, number: number, labels: string[]) {
    return this.write(() => {
      const r = this.r(repo);
      const issue = r.issues.find((i) => i.number === number);
      if (!issue) throw Object.assign(new Error("Not Found"), { status: 404 });
      for (const l of labels) {
        this.ensureLabel(r, l);
        if (!issue.labels.some((x) => x.toLowerCase() === l.toLowerCase())) issue.labels.push(l);
      }
      return [...issue.labels];
    });
  }
  createComment(repo: string, issueNumber: number, body: string) {
    return this.write(() => {
      const c = { repo, id: this.nextId++, issueNumber, body };
      this.r(repo).comments.push(c);
      return { ...c };
    });
  }
  updateComment(repo: string, id: number, body: string) {
    return this.write(() => {
      this.r(repo).comments.find((c) => c.id === id)!.body = body;
    });
  }
  addSubIssue(repo: string, parent: number, childId: number) {
    return this.write(() => {
      const r = this.r(repo);
      const kids = r.subIssues.get(parent) ?? [];
      if (kids.includes(childId)) throw Object.assign(new Error("already a sub-issue"), { status: 422 });
      r.subIssues.set(parent, [...kids, childId]);
    });
  }
  addBlockedBy(repo: string, n: number, blockerId: number) {
    return this.write(() => {
      const r = this.r(repo);
      const b = r.blockedBy.get(n) ?? [];
      if (b.includes(blockerId)) throw Object.assign(new Error("already exists"), { status: 422 });
      r.blockedBy.set(n, [...b, blockerId]);
    });
  }
  createdRepos: { name: string; private: boolean; visibility: string }[] = [];
  createRepo(name: string, opts: { private: boolean; visibility: string; org: boolean }) {
    return this.write(() => {
      this.createdRepos.push({ name, private: opts.private, visibility: opts.visibility });
      this.addRepo(name, true, opts.visibility);
    });
  }
  async commitFiles(repo: string, files: NewFile[]) {
    // blobs + tree + commit are invisible until the ref update (the last write)
    for (let i = 0; i < files.length + 2; i++) await this.write(() => {});
    await this.write(() => {
      const r = this.r(repo);
      r.files ??= new Map();
      for (const f of files) r.files.set(f.path, f.content);
    });
  }

  /** What an admin deleting an issue in the UI does: the issue, its comments and its relationships go. */
  deleteIssue(repo: string, number: number) {
    const r = this.r(repo);
    const issue = r.issues.find((i) => i.number === number)!;
    r.issues = r.issues.filter((i) => i !== issue);
    r.comments = r.comments.filter((c) => c.issueNumber !== number);
    for (const rr of this.repos.values()) {
      rr.subIssues.delete(number);
      for (const [k, v] of rr.subIssues) rr.subIssues.set(k, v.filter((id) => id !== issue.id));
      rr.blockedBy.delete(number);
      for (const [k, v] of rr.blockedBy) rr.blockedBy.set(k, v.filter((id) => id !== issue.id));
    }
  }

  private ensureLabel(r: FakeRepo, name: string) {
    if (!r.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) r.labels.push({ name, color: "ededed" });
  }

  /** Flat view of every issue across repos, for assertions. */
  allIssues(): (FakeIssue & { repo: string })[] {
    return [...this.repos.values()].flatMap((r) => r.issues);
  }

  /** Everything observable, with volatile ids normalised, for comparing runs. */
  observable() {
    const ref = new Map(this.allIssues().map((i) => [i.id, `${i.repo}#${i.number}`]));
    return Object.fromEntries(
      [...this.repos].map(([name, r]) => [
        name,
        {
          labels: r.labels.map((l) => l.name).sort(),
          milestones: r.milestones.map((m) => `${m.number}:${m.title}:${m.state}:${m.dueOn ?? ""}`),
          issues: r.issues.map(({ id: _id, ...i }) => ({ ...i, duplicateOf: i.duplicateOf && ref.get(i.duplicateOf) })),
          comments: r.comments.map(({ id: _id, ...c }) => c),
          subIssues: [...r.subIssues].map(([p, kids]) => [p, kids.map((k) => ref.get(k))]),
          blockedBy: [...r.blockedBy].map(([p, b]) => [p, b.map((k) => ref.get(k))]),
          files: r.files && [...r.files.keys()].sort(),
        },
      ]),
    );
  }
}
