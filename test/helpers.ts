import { readFileSync } from "node:fs";
import { apply, effectiveDone } from "../src/apply";
import { defaultConfig, targetRepos, type Config } from "../src/config";
import { reconcile } from "../src/github/reconcile";
import type { IssueField } from "../src/github/types";
import { plan } from "../src/plan/planner";
import type { Snapshot } from "../src/snapshot";
import type { Journal } from "../src/state/journal";
import type { FakeGitHub } from "./fake-github";

export function fixture(): Snapshot {
  return JSON.parse(readFileSync(new URL("./fixtures/snapshot.json", import.meta.url), "utf8")) as Snapshot;
}

export function testConfig(over: Partial<Config> = {}): Config {
  return { ...defaultConfig("acme", "app"), userMap: { "alice@acme.test": "alice-gh", "u-bob": "bob-gh" }, ...over };
}

/** GitHub's default org issue fields. */
export const ORG_FIELDS: IssueField[] = [
  { id: 1, name: "Priority", dataType: "single_select", options: ["Urgent", "High", "Medium", "Low"].map((name, i) => ({ id: 10 + i, name })) },
  { id: 2, name: "Effort", dataType: "number", options: [] },
  { id: 3, name: "Start date", dataType: "date", options: [] },
  { id: 4, name: "Target date", dataType: "date", options: [] },
];

/** reconcile → plan → apply, exactly as `linear-to-github apply` does. */
export async function migrate(gh: FakeGitHub, journal: Journal, config = testConfig(), snapshot = fixture()) {
  const state = await reconcile(gh, { repos: targetRepos(config), attachmentsRepo: config.attachments === "repo" ? config.attachmentsRepo : null, issueFields: config.issueFields.enabled });
  const p = plan({ snapshot, config, state, done: effectiveDone(journal, state), assignable: null, now: "2026-12-01T00:00:00.000Z" });
  const result = await apply({ plan: p, config, state, reader: gh, writer: gh, journal, readFile: (sha) => Buffer.from(sha.slice(0, 8)), now: () => "2026-12-01T00:00:00.000Z" });
  return { plan: p, result };
}
