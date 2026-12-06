# linear-to-github

Migrate a Linear workspace to GitHub Issues: issues, comments, labels, milestones, sub-issues, blocking relations, statuses and uploaded files. The migration can be interrupted at any point and re-run without creating duplicates.

```bash
npx linear-to-github plan  --repo my-org/my-repo --config l2g.config.json   # dry run
npx linear-to-github apply --repo my-org/my-repo --config l2g.config.json   # migrate / resume
npx linear-to-github report --repo my-org/my-repo                           # Linear ID → GitHub URL CSV
```

Requires Node 22+. Set `LINEAR_API_KEY` and `GITHUB_TOKEN` in the environment (or a `.env` file; see `.env.example`).

## How it works

Like Terraform: **extract → reconcile → plan → apply**.

1. **Extract** reads Linear once, including archived issues, and caches it in `.l2g/snapshot/` (JSON plus downloaded files). Later runs reuse the cache; pass `--refresh` to re-read.
2. **Reconcile** lists the target repo's issues, comments, labels and milestones. Every migrated issue and comment carries a hidden `<!-- linear:<uuid> -->` marker, so the repo itself records what's already done.
3. **Plan** is a pure function of snapshot + config + repo state. It produces an ordered list of idempotent "ensure" operations: labels and milestones first, then attachments, issues and comments, sub-issue and blocked-by links, the cross-reference rewrite pass (`ENG-123` → `#456`), and statuses last, with duplicates at the very end. The planner only gets a read-only GitHub client, so `plan` cannot write.
4. **Apply** runs ops one at a time. Each completed op is appended (fsynced) to `.l2g/<owner>__<repo>/journal.jsonl`. If the process dies between a GitHub write and its journal line, the marker finds the object on the next run.

### Rate limits

GitHub allows roughly 80 content-creating requests a minute and 500 an hour. A sliding-window budget keeps writes under both, and the budget remembers writes from earlier runs. Octokit's throttling plugin handles any `retry-after` or reset responses that still come back. `plan` prints the write count and ETA: 1,000 issues with ~8 comments each is about 11,000 writes, or roughly 22 hours. Let it run; interrupt with Ctrl-C and re-run `apply` whenever you like.

## Configuration

`--config l2g.config.json` (see `l2g.config.example.json`); flags override the file.

| Key / flag | Default | |
|---|---|---|
| `userMap` | `{}` | Linear email, user id or displayName → GitHub login. Unmapped or unassignable users are reported in the plan. |
| `milestoneSource` / `--milestones` | `project` | `project`, `cycle` or `none`. An issue holds one milestone; the other grouping becomes `project: …` / `cycle: …` labels. |
| `statusMode` / `--status` | `auto` | `native` uses GitHub issue statuses (Backlog, Todo, In progress, In review, Done, Not planned, Duplicate; public preview). `fallback` uses open/closed + `state_reason` + a `status: <Linear state>` label. `auto` tries native and falls back if the repo rejects it. |
| `attachments` / `--attachments` | `repo` | `repo` commits Linear uploads to a sibling `<repo>-attachments` repo at content-addressed paths and rewrites links. `none` leaves links pointing at Linear (private, so they stop working for anyone without Linear access). |
| `mentions` / `--mentions` | `plain` | `plain` renders `@alice` as "Alice Doe", so a migration doesn't ping people thousands of times. `at` renders `@github-login` for mapped users. |
| `titlePrefix` / `--title-prefix` | `false` | Prefix titles with `[ENG-123]`. |
| `teams` / `--team` | all | Only migrate these Linear team keys. |
| `writeBudget` | 80/min, 500/h | |

### What maps to what

| Linear | GitHub |
|---|---|
| Issue, description, comments | Issue and comments (original author and date in a footer; the token's user is the GitHub author) |
| Labels (incl. groups) | Labels (`Group/Label`) |
| Project or cycle | Milestone (the other becomes a label) |
| Parent / sub-issue | Sub-issue |
| "Blocks" relation | "Blocked by" dependency |
| "Related" relation | Footer link |
| Duplicate | Closed as duplicate of the original |
| Priority, estimate | `priority: …`, `estimate: …` labels |
| Due date | Footer |
| Workflow state | Native status (or open/closed + reason + label) |
| `uploads.linear.app` files | Files in `<repo>-attachments` |

## Output

All of it lives under `.l2g/<owner>__<repo>/`:

- `plan.json`: the full plan (every `plan` / `apply` writes one)
- `journal.jsonl`: completed ops
- `failures.json`: ops that failed in the last apply, with reasons
- `mapping.csv`: `linear_id, linear_url, github_number, github_url`, for redirects

## Known limitations

- **Issue fields** (org-level Priority / Effort / Start / Target date) aren't set yet. Priority and estimate become labels.
- **Native uploads** (the user-attachments flow used by browser drag-and-drop) aren't implemented: the endpoint is undocumented. Files go to the sibling repo. Its collaborator/team access isn't copied, so grant it to match the main repo.
- **One target repo** per run (filter with `--team` and run once per repo to fan out).
- Threaded comment replies are flattened, in chronological order, marked "(thread reply)".
- Without the journal, re-running can't verify native status on open issues, so it re-sends those (idempotent) writes.

## Development

```bash
npm ci
npm run typecheck
npm test          # vitest: planner golden files, crash/resume, msw HTTP adapters
npm run build     # esbuild → dist/cli.js (single file, zero runtime dependencies)
```

`test/crash-resume.test.ts` is the important one: for every k, it crashes right after GitHub accepts write k, resumes, and asserts the end state matches an uninterrupted run with no duplicates. It runs once with the journal kept and once with it lost. Golden files live in `test/golden/`; run `npx vitest run -u` after an intended change to planner output.

The package ships as one bundled file because npm skips dependency install scripts by default, and a native dependency would break `npx linear-to-github`.

### Releasing

Tag `vX.Y.Z` (matching `package.json`) and push it. `.github/workflows/release.yml` publishes with npm trusted publishing (no token secret; configure the package's trusted publisher on npmjs.com first). New trusted-publishing configs default to staged publishing: the version waits for a maintainer to approve it with 2FA.
