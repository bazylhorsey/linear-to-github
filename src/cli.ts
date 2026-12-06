import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { apply, effectiveDone } from "./apply";
import { defaultConfig, type Config } from "./config";
import { createGitHub } from "./github/client";
import { OctokitReader } from "./github/reader";
import { reconcile } from "./github/reconcile";
import type { GitHubReader, RepoState } from "./github/types";
import { OctokitWriter } from "./github/writer";
import { WriteBudget } from "./github/write-budget";
import { LinearClient } from "./linear/client";
import { extract, filePath, loadSnapshot } from "./linear/extract";
import { plan as makePlan } from "./plan/planner";
import type { Plan } from "./plan/ops";
import { mappingCsv, planSummary } from "./report";
import type { Snapshot } from "./snapshot";
import { openJournal } from "./state/journal";

declare const VERSION: string;

const HELP = `linear-to-github — migrate Linear issues to GitHub Issues

Usage:
  linear-to-github extract                    Read Linear once and cache it locally
  linear-to-github plan   --repo owner/name   Dry run: show what apply would do (never writes)
  linear-to-github apply  --repo owner/name   Run (or resume) the migration
  linear-to-github report --repo owner/name   Write the Linear → GitHub mapping CSV

Options:
  --repo <owner/name>       Target repository
  --config <file>           JSON config (userMap, milestoneSource, ...; see README)
  --dir <path>              Working directory for snapshot, journal and reports (default: .l2g)
  --team <KEY>              Only migrate this Linear team (repeatable)
  --milestones <source>     project | cycle | none (default: project; the other becomes labels)
  --status <mode>           auto | native | fallback (default: auto)
  --attachments <mode>      repo | none (default: repo → <repo>-attachments)
  --mentions <mode>         plain | at (default: plain, so nobody gets pinged)
  --title-prefix            Prefix titles with the Linear identifier
  --refresh                 Re-extract from Linear even if a snapshot exists
  -y, --yes                 Don't ask for confirmation before apply
  -h, --help                Show this help
  -v, --version             Show the version

Environment: LINEAR_API_KEY, GITHUB_TOKEN (a .env file in the current directory is loaded).`;

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function env(name: string): string {
  const v = process.env[name];
  if (!v) fail(`${name} is not set`);
  return v;
}

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      config: { type: "string" },
      dir: { type: "string", default: ".l2g" },
      team: { type: "string", multiple: true },
      milestones: { type: "string" },
      status: { type: "string" },
      attachments: { type: "string" },
      mentions: { type: "string" },
      "title-prefix": { type: "boolean" },
      refresh: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.version) return console.log(typeof VERSION === "string" ? VERSION : "dev");
  const command = positionals[0];
  if (values.help || !command) return console.log(HELP);
  if (existsSync(".env")) process.loadEnvFile(".env");

  const dir = resolve(values.dir!);
  const snapshotDir = join(dir, "snapshot");
  const log = (line: string) => console.log(line);

  const getSnapshot = async (teams: string[]): Promise<Snapshot> => {
    const cached = !values.refresh && loadSnapshot(snapshotDir);
    if (cached) {
      log(`Using cached Linear snapshot from ${cached.extractedAt} (--refresh to re-read)`);
      return cached;
    }
    return extract({ client: new LinearClient({ apiKey: env("LINEAR_API_KEY"), log }), dir: snapshotDir, teams, log });
  };

  if (command === "extract") {
    await extract({ client: new LinearClient({ apiKey: env("LINEAR_API_KEY"), log }), dir: snapshotDir, teams: values.team ?? [], log });
    return;
  }
  if (!["plan", "apply", "report"].includes(command)) fail(`unknown command "${command}"\n\n${HELP}`);

  const config = loadConfig(values);
  const workDir = join(dir, `${config.owner}__${config.repo}`);
  mkdirSync(workDir, { recursive: true });
  const gh = createGitHub({ token: env("GITHUB_TOKEN"), log });
  const reader: GitHubReader = new OctokitReader(gh, config.owner, config.repo);
  const snapshot = await getSnapshot(config.teams);

  log(`Reconciling with ${config.owner}/${config.repo}…`);
  const state = await reconcile(reader, { owner: config.owner, repo: config.repo, attachmentsRepo: config.attachments === "repo" ? config.attachmentsRepo : null });
  log(`  found ${state.issues.size} migrated issues and ${state.comments.size} comments`);
  if (state.duplicateMarkers.length) log(`  warning: ${state.duplicateMarkers.length} Linear issues appear more than once in the repo; the oldest copy is used`);

  if (command === "report") {
    writeReport(workDir, snapshot, state);
    return;
  }

  const journal = openJournal(join(workDir, "journal.jsonl"));
  try {
    const assignable = await checkAssignees(reader, config, snapshot);
    const p = makePlan({ snapshot, config, state, done: effectiveDone(journal, state), assignable, now: new Date().toISOString() });
    writeFileSync(join(workDir, "plan.json"), JSON.stringify(p, null, 2));
    log("");
    log(planSummary(p));
    log(`\nPlan saved to ${join(workDir, "plan.json")}`);
    if (command === "plan" || p.ops.length === 0) return;

    if (!values.yes && !(await confirm(`\nApply this plan to ${config.owner}/${config.repo}?`))) return log("Aborted.");
    await runApply(p, config, state, reader, journal, workDir, snapshot, gh, log);
  } finally {
    journal.close();
  }
}

async function runApply(p: Plan, config: Config, state: RepoState, reader: GitHubReader, journal: ReturnType<typeof openJournal>, workDir: string, snapshot: Snapshot, gh: ReturnType<typeof createGitHub>, log: (l: string) => void) {
  const history = journal.entries().flatMap((e) => Array<number>(e.writes).fill(Date.parse(e.at)));
  const budget = new WriteBudget(config.writeBudget, undefined, history);
  const writer = new OctokitWriter(gh, config.owner, config.repo, budget);
  process.once("SIGINT", () => {
    // Safe at any point: a write GitHub accepted but the journal missed is found again by its marker.
    log("\nInterrupted. Progress is journaled; re-run `apply` to resume.");
    process.exit(130);
  });
  const result = await apply({ plan: p, config, state, reader, writer, journal, readFile: (sha) => readFileSync(filePath(join(workDir, "..", "snapshot"), sha)), log });
  writeFileSync(join(workDir, "failures.json"), JSON.stringify(result.failures, null, 2));
  log(`\nDone: ${result.completed} ops completed, ${result.skipped} already done, ${result.failures.length} failed.`);
  if (result.nativeStatus === false) log("Native issue status was not available; used open/closed + state_reason + status labels.");
  writeReport(workDir, snapshot, state);
  if (result.failures.length) {
    log(`Failures (also in ${join(workDir, "failures.json")}):`);
    for (const f of result.failures.slice(0, 20)) log(`  ${f.op}: ${f.error}`);
    if (result.failures.length > 20) log(`  …and ${result.failures.length - 20} more`);
    process.exitCode = 1;
  }
}

function writeReport(workDir: string, snapshot: Snapshot, state: RepoState) {
  const path = join(workDir, "mapping.csv");
  writeFileSync(path, mappingCsv(snapshot, state));
  console.log(`Mapping of ${state.issues.size} issues written to ${path}`);
  const failures = join(workDir, "failures.json");
  if (existsSync(failures)) {
    const f = JSON.parse(readFileSync(failures, "utf8")) as unknown[];
    if (f.length) console.log(`${f.length} failures from the last apply are listed in ${failures}`);
  }
}

async function checkAssignees(reader: GitHubReader, config: Config, snapshot: Snapshot): Promise<Set<string>> {
  const logins = new Set<string>();
  const assigned = new Set(snapshot.issues.map((i) => i.assigneeId));
  for (const u of snapshot.users) {
    if (!assigned.has(u.id)) continue;
    const login = (u.email ? config.userMap[u.email] : undefined) ?? config.userMap[u.id] ?? config.userMap[u.displayName];
    if (login && (await reader.isAssignable(login))) logins.add(login.toLowerCase());
  }
  return logins;
}

function loadConfig(values: Record<string, unknown>): Config {
  const file = values.config as string | undefined;
  const fromFile = file ? (JSON.parse(readFileSync(file, "utf8")) as Partial<Config> & { repo?: string }) : {};
  const target = (values.repo as string | undefined) ?? (fromFile.owner && fromFile.repo ? `${fromFile.owner}/${fromFile.repo}` : fromFile.repo);
  const m = target && /^([\w.-]+)\/([\w.-]+)$/.exec(target);
  if (!m) fail("--repo owner/name is required (or set owner and repo in the config file)");
  const config: Config = { ...defaultConfig(m[1]!, m[2]!), ...fromFile, owner: m[1]!, repo: m[2]! };
  if (!fromFile.attachmentsRepo) config.attachmentsRepo = `${config.repo}-attachments`;
  const pick = <K extends keyof Config>(key: K, flag: string, allowed: readonly string[]) => {
    const v = values[flag] as string | undefined;
    if (v === undefined) return;
    if (!allowed.includes(v)) fail(`--${flag} must be one of ${allowed.join(", ")}`);
    config[key] = v as Config[K];
  };
  pick("milestoneSource", "milestones", ["project", "cycle", "none"]);
  pick("statusMode", "status", ["auto", "native", "fallback"]);
  pick("attachments", "attachments", ["repo", "none"]);
  pick("mentions", "mentions", ["plain", "at"]);
  if (values["title-prefix"]) config.titlePrefix = true;
  if (values.team) config.teams = values.team as string[];
  return config;
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) fail("refusing to apply without confirmation in a non-interactive shell; pass --yes");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

main(process.argv.slice(2)).catch((err: Error) => {
  console.error(`error: ${err.message}`);
  process.exit(1);
});
