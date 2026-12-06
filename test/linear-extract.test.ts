import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { http, HttpResponse } from "msw";
import { graphql } from "msw/graphql";
import { setupServer } from "msw/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LinearClient } from "../src/linear/client";
import { extract, filePath, loadSnapshot } from "../src/linear/extract";

const linear = graphql.link("https://api.linear.app/graphql");
const page = (nodes: unknown[], endCursor: string | null = null) => ({ nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } });
const issueNode = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `uuid-${n}`, identifier: `ENG-${n}`, number: n, title: `Issue ${n}`, description: null, url: `https://linear.app/acme/issue/ENG-${n}`,
  createdAt: `2026-01-0${n}T00:00:00.000Z`, startedAt: null, completedAt: null, canceledAt: null, archivedAt: null, priority: 0, estimate: null, dueDate: null,
  team: { key: "ENG" }, state: { name: "Todo", type: "unstarted" }, creator: null, assignee: null, parent: null, project: null, cycle: null,
  labels: { nodes: [], pageInfo: { hasNextPage: false } }, relations: { nodes: [], pageInfo: { hasNextPage: false } }, comments: page([]),
  ...extra,
});

const seen: { auth: string | null; includeArchived: boolean }[] = [];
let rateLimitedOnce = false;
const server = setupServer(
  linear.query("Org", ({ request }) => {
    seen.push({ auth: request.headers.get("authorization"), includeArchived: true });
    return HttpResponse.json({ data: { organization: { urlKey: "acme", name: "Acme" } } });
  }),
  linear.query("Users", () => HttpResponse.json({ data: { users: page([{ id: "u1", name: "Ann", displayName: "ann", email: null }]) } })),
  linear.query("Labels", () => HttpResponse.json({ data: { issueLabels: page([]) } })),
  linear.query("Projects", () => HttpResponse.json({ data: { projects: page([{ name: "P", description: null, targetDate: null, status: { type: "completed" } }]) } })),
  linear.query("Cycles", () => HttpResponse.json({ data: { cycles: page([]) } })),
  linear.query("Issues", ({ query, variables }) => {
    seen.push({ auth: null, includeArchived: /includeArchived: true/.test(query) });
    if (!rateLimitedOnce) {
      rateLimitedOnce = true;
      return HttpResponse.json({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }, { status: 400, headers: { "x-ratelimit-requests-reset": String(Date.now() + 5_000) } });
    }
    if (!variables.after) {
      return HttpResponse.json({ data: { issues: page([
        issueNode(1, { description: "![s](https://uploads.linear.app/o/f/shot.png)", comments: page([{ id: "c1", body: "first", createdAt: "2026-01-01T01:00:00.000Z", user: { id: "u1" }, botActor: null, parent: null }], "cur-c") }),
      ], "cur-1") } });
    }
    return HttpResponse.json({ data: { issues: page([
      issueNode(2, { archivedAt: "2026-02-01T00:00:00.000Z", state: { name: "Done", type: "completed" } }),
      // Deleted in Linear (in the trash): includeArchived returns it, extract must not.
      issueNode(3, { archivedAt: "2026-03-01T00:00:00.000Z", trashed: true }),
    ]) } });
  }),
  linear.query("IssueComments", ({ variables }) => {
    expect(variables).toMatchObject({ id: "uuid-1", after: "cur-c" });
    return HttpResponse.json({ data: { issue: { comments: page([{ id: "c2", body: "second", createdAt: "2026-01-01T02:00:00.000Z", user: null, botActor: { name: "GitHub" }, parent: { id: "c1" } }]) } } });
  }),
  http.get("https://uploads.linear.app/o/f/shot.png", ({ request }) =>
    request.headers.get("authorization") === "lin_api_test"
      ? new HttpResponse(Buffer.from("PNGDATA"), { headers: { "content-type": "image/png" } })
      : new HttpResponse(null, { status: 401 }),
  ),
);
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterAll(() => server.close());

describe("Linear extract", () => {
  it("pages through everything, including archived issues and overflow comments, and caches files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "l2g-snap-"));
    const slept: number[] = [];
    const client = new LinearClient({ apiKey: "lin_api_test", clock: { now: () => Date.now(), sleep: async (ms) => void slept.push(ms) } });
    const snap = await extract({ client, dir, teams: [] });

    expect(seen[0]!.auth).toBe("lin_api_test");
    expect(seen.filter((s) => !s.auth).every((s) => s.includeArchived)).toBe(true);
    expect(slept.length).toBe(1); // waited out the RATELIMITED response
    expect(snap.issues.map((i) => i.identifier)).toEqual(["ENG-1", "ENG-2"]); // ENG-3 is trashed
    expect(snap.teams).toBeNull(); // extracted for every team
    expect(snap.issues[1]!.archivedAt).not.toBeNull();
    expect(snap.issues[0]!.comments.map((c) => [c.id, c.externalAuthor, c.parentId])).toEqual([["c1", null, null], ["c2", "GitHub", "c1"]]);
    expect(snap.projects[0]!.state).toBe("completed");
    expect(snap.files).toHaveLength(1);
    const f = snap.files[0]!;
    expect(f).toMatchObject({ filename: "shot.png", size: 7, contentType: "image/png" });
    expect(readFileSync(filePath(dir, f.sha256), "utf8")).toBe("PNGDATA");
    expect(loadSnapshot(dir)).toEqual(snap);

    // Second extract reuses the cached file instead of downloading again.
    server.use(http.get("https://uploads.linear.app/o/f/shot.png", () => new HttpResponse(null, { status: 500 })));
    const again = await extract({ client, dir, teams: [] });
    expect(again.files).toEqual(snap.files);
  });
});
