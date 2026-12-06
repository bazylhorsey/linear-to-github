import { renderTemplate } from "../plan/markdown";
import type { MigrationState } from "./types";

/** Render a body that will live in repo `here`: same-repo refs are "#N", others "owner/repo#N". */
export function renderIn(state: Pick<MigrationState, "owner" | "issues">, template: string, here: string): string {
  return renderTemplate(template, (uuid) => {
    const i = state.issues.get(uuid);
    if (!i) return undefined;
    return {
      ref: i.repo === here ? `#${i.number}` : `${state.owner}/${i.repo}#${i.number}`,
      htmlUrl: i.htmlUrl || `https://github.com/${state.owner}/${i.repo}/issues/${i.number}`,
    };
  });
}
