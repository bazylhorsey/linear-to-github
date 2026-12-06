import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config";
import type { IssueField } from "../src/github/types";
import { fieldMapper } from "../src/plan/fields";
import { fixture, ORG_FIELDS } from "./helpers";

const cfg = defaultConfig("acme", "app").issueFields;
const eng1 = () => fixture().issues[0]!; // priority 2, estimate 5, startedAt, dueDate

describe("issue field mapping", () => {
  it("maps priority, estimate, start and target date onto GitHub's default fields", () => {
    const m = fieldMapper(ORG_FIELDS, cfg);
    expect(m.map(eng1())).toEqual({
      fields: [
        { fieldId: 1, name: "Priority", value: "High", fallbackLabel: "priority: high" },
        { fieldId: 2, name: "Effort", value: 5, fallbackLabel: "estimate: 5" },
        { fieldId: 3, name: "Start date", value: "2026-01-10", fallbackLabel: null },
        { fieldId: 4, name: "Target date", value: "2026-12-01", fallbackLabel: null },
      ],
      replaced: { priority: true, estimate: true },
    });
    expect(m.warnings).toEqual([]);
  });

  it("does nothing when fields are unavailable or disabled", () => {
    expect(fieldMapper(null, cfg).map(eng1()).fields).toEqual([]);
    expect(fieldMapper(ORG_FIELDS, { ...cfg, enabled: false }).map(eng1()).fields).toEqual([]);
  });

  it("matches P0–P3 style options, honours explicit priorityOptions, and warns on gaps", () => {
    const pFields: IssueField[] = [{ id: 1, name: "priority", dataType: "single_select", options: ["P0", "P1", "P2"].map((name, i) => ({ id: i, name })) }];
    const m = fieldMapper(pFields, cfg);
    expect(m.map(eng1()).fields).toEqual([{ fieldId: 1, name: "priority", value: "P1", fallbackLabel: "priority: high" }]);
    const low = { ...eng1(), priority: 4 };
    expect(m.map(low).replaced.priority).toBe(false); // no P3 option → label
    expect(m.warnings.map((w) => w.message).join("\n")).toMatch(/matches Linear priority "low"/);
    expect(m.warnings.map((w) => w.message).join("\n")).toMatch(/no "Effort" issue field/);

    const custom = fieldMapper(pFields, { ...cfg, priorityOptions: { "4": "P2" } });
    expect(custom.map(low).fields).toEqual([{ fieldId: 1, name: "priority", value: "P2", fallbackLabel: "priority: low" }]);
  });

  it("supports single-select Effort and rejects wrong field types", () => {
    const fields: IssueField[] = [
      { id: 2, name: "Effort", dataType: "single_select", options: ["1", "3", "5"].map((name, i) => ({ id: i, name })) },
      { id: 4, name: "Target date", dataType: "text", options: [] },
    ];
    const m = fieldMapper(fields, cfg);
    expect(m.map(eng1()).fields).toEqual([{ fieldId: 2, name: "Effort", value: "5", fallbackLabel: "estimate: 5" }]);
    expect(m.map({ ...eng1(), estimate: 8 }).replaced.estimate).toBe(false);
    expect(m.warnings.map((w) => w.message).join("\n")).toMatch(/"Target date" is text, expected date/);
  });
});
