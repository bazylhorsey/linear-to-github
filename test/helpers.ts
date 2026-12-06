import { readFileSync } from "node:fs";
import { apply } from "../src/apply";
import { defaultConfig, type Config } from "../src/config";
import { reconcile } from "../src/github/reconcile";
import { plan } from "../src/plan/planner";
import type { Snapshot } from "../src/snapshot";
import type { Journal } from "../src/state/journal";
import { effectiveDone } from "../src/apply";
import type { FakeGitHub } from "./fake-github";

export function fixture(): Snapshot {
  return JSON.parse(readFileSync(new URL("./fixtures/snapshot.json", import.meta.url), "utf8")) as Snapshot;
}

export function testConfig(over: Partial<Config> = {}): Config {
  return { ...defaultConfig("acme", "app"), userMap: { "alice@acme.test": "alice-gh", "u-bob": "bob-gh" }, ...over };
}

/** reconcile → plan → apply, exactly as `linear-to-github apply` does. */
export async function migrate(gh: FakeGitHub, journal: Journal, config = testConfig(), snapshot = fixture()) {
  const state = await reconcile(gh, { owner: config.owner, repo: config.repo, attachmentsRepo: config.attachments === "repo" ? config.attachmentsRepo : null });
  const p = plan({ snapshot, config, state, done: effectiveDone(journal, state), assignable: null, now: "2026-12-01T00:00:00.000Z" });
  const result = await apply({ plan: p, config, state, reader: gh, writer: gh, journal, readFile: (sha) => Buffer.from(sha.slice(0, 8)), now: () => "2026-12-01T00:00:00.000Z" });
  return { plan: p, result };
}
