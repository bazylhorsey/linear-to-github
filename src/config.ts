export type MilestoneSource = "project" | "cycle" | "none";
export type StatusMode = "auto" | "native" | "fallback";
export type AttachmentMode = "repo" | "none";
export type MentionMode = "plain" | "at";

export interface IssueFieldConfig {
  /** Set org issue fields when the org has them (labels are used otherwise). */
  enabled: boolean;
  /** GitHub field names to look for (case-insensitive). */
  names: { priority: string; effort: string; startDate: string; targetDate: string };
  /**
   * Linear priority (1 urgent … 4 low) → Priority option name. When unset,
   * options named urgent/high/medium/low or P0–P3 are matched.
   */
  priorityOptions?: Partial<Record<"1" | "2" | "3" | "4", string>>;
}

export interface Config {
  owner: string;
  /** Default target repo. */
  repo: string;
  /** Linear team key → repo name under the same owner. Teams not listed go to `repo`. */
  teamRepos: Record<string, string>;
  /** Which Linear grouping becomes the (single) milestone; the other becomes labels. */
  milestoneSource: MilestoneSource;
  /**
   * auto: use GitHub's native issue status where the repo supports it (detected
   * from reads, then from the first write's response); otherwise open/closed +
   * state_reason + a label. native: require it. fallback: never use it.
   */
  statusMode: StatusMode;
  issueFields: IssueFieldConfig;
  attachments: AttachmentMode;
  attachmentsRepo: string;
  /** plain: "@Alice" → "Alice" (no notifications). at: "@alice-gh" for mapped users. */
  mentions: MentionMode;
  /** Linear user email, id or displayName → GitHub login. */
  userMap: Record<string, string>;
  /** Prefix titles with the Linear identifier, e.g. "[ENG-42] Fix login". */
  titlePrefix: boolean;
  /** Only migrate these Linear team keys (empty = all). */
  teams: string[];
  writeBudget: { perMinute: number; perHour: number };
}

export function defaultConfig(owner: string, repo: string): Config {
  return {
    owner,
    repo,
    teamRepos: {},
    milestoneSource: "project",
    statusMode: "auto",
    issueFields: {
      enabled: true,
      names: { priority: "Priority", effort: "Effort", startDate: "Start date", targetDate: "Target date" },
    },
    attachments: "repo",
    attachmentsRepo: `${repo}-attachments`,
    mentions: "plain",
    userMap: {},
    titlePrefix: false,
    teams: [],
    // GitHub's documented content-creation guidance: ~80/min, ~500/hour.
    writeBudget: { perMinute: 80, perHour: 500 },
  };
}

export function repoForTeam(config: Config, teamKey: string): string {
  return config.teamRepos[teamKey] ?? config.repo;
}

/** Every repo this run writes issues to, default first. Teams excluded by `teams` don't count. */
export function targetRepos(config: Config): string[] {
  const teams = new Set(config.teams);
  const mapped = Object.entries(config.teamRepos)
    .filter(([team]) => teams.size === 0 || teams.has(team))
    .map(([, repo]) => repo);
  return [...new Set([config.repo, ...mapped])];
}

/**
 * Defaults ← config file. Nested objects are merged, not replaced: a file that
 * sets only writeBudget.perMinute must not drop the hourly cap.
 */
export function mergeConfig(owner: string, repo: string, fromFile: Partial<Config>): Config {
  const defaults = defaultConfig(owner, repo);
  const config: Config = {
    ...defaults,
    ...fromFile,
    owner,
    repo,
    attachmentsRepo: fromFile.attachmentsRepo ?? `${repo}-attachments`,
    teamRepos: { ...(fromFile.teamRepos ?? {}) },
    issueFields: { ...defaults.issueFields, ...fromFile.issueFields, names: { ...defaults.issueFields.names, ...fromFile.issueFields?.names } },
    writeBudget: { ...defaults.writeBudget, ...fromFile.writeBudget },
  };
  for (const [k, v] of Object.entries(config.writeBudget)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 1) throw new Error(`writeBudget.${k} must be a positive number (got ${JSON.stringify(v)})`);
  }
  return config;
}
