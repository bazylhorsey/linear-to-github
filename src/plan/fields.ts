import type { IssueFieldConfig } from "../config";
import { hasLabel, type GhIssue, type IssueField } from "../github/types";
import type { LinearIssue } from "../snapshot";
import type { PlanWarning } from "./ops";

/**
 * Map Linear priority / estimate / started / due onto the org's issue fields
 * (GitHub orgs start with Priority, Effort, Start date and Target date).
 * Anything that can't be mapped stays a label.
 */

export const PRIORITY_NAMES: Record<number, string> = { 1: "urgent", 2: "high", 3: "medium", 4: "low" };
const PRIORITY_ALIASES: Record<number, string[]> = { 1: ["urgent", "p0", "critical"], 2: ["high", "p1"], 3: ["medium", "p2"], 4: ["low", "p3"] };

export interface FieldValue {
  fieldId: number;
  name: string;
  value: string | number;
  /** Label carrying the same information if GitHub drops the value (null for dates, which stay in the footer). */
  fallbackLabel: string | null;
}

export function priorityLabel(issue: LinearIssue): string | null {
  return PRIORITY_NAMES[issue.priority] ? `priority: ${PRIORITY_NAMES[issue.priority]}` : null;
}

export function estimateLabel(issue: LinearIssue): string | null {
  return issue.estimate != null ? `estimate: ${issue.estimate}` : null;
}

/**
 * Does an existing issue carry each field value, or else its fallback label?
 * Unknown (the API didn't report field values) counts as yes, so a re-plan
 * never mass-writes labels it can't prove are missing.
 */
export function fieldsSatisfied(issue: GhIssue, fields: FieldValue[]): boolean {
  return missingFallbackLabels(issue, fields).length === 0;
}

export function missingFallbackLabels(issue: GhIssue, fields: FieldValue[]): string[] {
  if (issue.fieldIds === undefined) return [];
  return fields
    .filter((f) => f.fallbackLabel && !issue.fieldIds!.includes(f.fieldId) && !hasLabel(issue, f.fallbackLabel))
    .map((f) => f.fallbackLabel!);
}

export interface FieldMapper {
  /** Values to set, and the labels each replaces (used if GitHub drops the values). */
  map(issue: LinearIssue): { fields: FieldValue[]; replaced: { priority: boolean; estimate: boolean } };
  warnings: PlanWarning[];
}

export function fieldMapper(available: IssueField[] | null, cfg: IssueFieldConfig): FieldMapper {
  const warnings: PlanWarning[] = [];
  if (!cfg.enabled || !available) return { map: () => ({ fields: [], replaced: { priority: false, estimate: false } }), warnings };

  const find = (name: string, types: IssueField["dataType"][], purpose: string): IssueField | undefined => {
    const f = available.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!f) {
      warnings.push({ code: "issue-fields", message: `Org has no "${name}" issue field; ${purpose} will be a label instead` });
      return undefined;
    }
    if (!types.includes(f.dataType)) {
      warnings.push({ code: "issue-fields", message: `Issue field "${f.name}" is ${f.dataType}, expected ${types.join(" or ")}; ${purpose} will be a label instead` });
      return undefined;
    }
    return f;
  };
  const priority = find(cfg.names.priority, ["single_select"], "priority");
  const effort = find(cfg.names.effort, ["number", "single_select", "text"], "estimate");
  const start = find(cfg.names.startDate, ["date"], "start date");
  const target = find(cfg.names.targetDate, ["date"], "due date");

  // Priority → option name. Explicit config wins; otherwise match common names.
  const priorityOption = new Map<number, string>();
  if (priority) {
    for (const p of [1, 2, 3, 4]) {
      const configured = cfg.priorityOptions?.[String(p) as "1"];
      const candidates = configured ? [configured.toLowerCase()] : PRIORITY_ALIASES[p]!;
      const opt = priority.options.find((o) => candidates.includes(o.name.toLowerCase()));
      if (opt) priorityOption.set(p, opt.name);
      else warnings.push({ code: "issue-fields", message: `No "${priority.name}" option matches Linear priority "${PRIORITY_NAMES[p]}" (options: ${priority.options.map((o) => o.name).join(", ") || "none"}); set issueFields.priorityOptions. Those issues get a label instead` });
    }
  }
  const warnedEffort = new Set<string>();

  return {
    warnings,
    map(issue) {
      const fields: FieldValue[] = [];
      const replaced = { priority: false, estimate: false };
      const opt = priorityOption.get(issue.priority);
      if (priority && opt) {
        fields.push({ fieldId: priority.id, name: priority.name, value: opt, fallbackLabel: priorityLabel(issue) });
        replaced.priority = true;
      }
      if (effort && issue.estimate != null) {
        const fallbackLabel = estimateLabel(issue);
        if (effort.dataType === "number") {
          fields.push({ fieldId: effort.id, name: effort.name, value: issue.estimate, fallbackLabel });
          replaced.estimate = true;
        } else if (effort.dataType === "text") {
          fields.push({ fieldId: effort.id, name: effort.name, value: String(issue.estimate), fallbackLabel });
          replaced.estimate = true;
        } else {
          const o = effort.options.find((x) => x.name.toLowerCase() === String(issue.estimate).toLowerCase());
          if (o) {
            fields.push({ fieldId: effort.id, name: effort.name, value: o.name, fallbackLabel });
            replaced.estimate = true;
          } else if (!warnedEffort.has(String(issue.estimate))) {
            warnedEffort.add(String(issue.estimate));
            warnings.push({ code: "issue-fields", message: `No "${effort.name}" option named "${issue.estimate}"; issues with that estimate get a label instead` });
          }
        }
      }
      if (start && issue.startedAt) fields.push({ fieldId: start.id, name: start.name, value: issue.startedAt.slice(0, 10), fallbackLabel: null });
      if (target && issue.dueDate) fields.push({ fieldId: target.id, name: target.name, value: issue.dueDate, fallbackLabel: null });
      return { fields, replaced };
    },
  };
}
