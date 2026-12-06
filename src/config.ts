export type MilestoneSource = "project" | "cycle" | "none";
export type StatusMode = "auto" | "native" | "fallback";
export type AttachmentMode = "repo" | "none";
export type MentionMode = "plain" | "at";

export interface Config {
  owner: string;
  repo: string;
  /** Which Linear grouping becomes the (single) milestone; the other becomes labels. */
  milestoneSource: MilestoneSource;
  /**
   * auto: try GitHub's native issue status on the first status write and fall
   * back to open/closed + state_reason + label if the repo rejects it.
   */
  statusMode: StatusMode;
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
    milestoneSource: "project",
    statusMode: "auto",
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
