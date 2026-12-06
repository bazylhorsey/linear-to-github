import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createGitHub } from "../src/github/client";
import { OctokitReader } from "../src/github/reader";
import { reconcile } from "../src/github/reconcile";
import { OctokitWriter } from "../src/github/writer";
import { WriteBudget } from "../src/github/write-budget";
import { marker } from "../src/plan/markdown";

const API = "https://api.github.com";
const R = `${API}/repos/acme/app`;
const U1 = "00000000-0000-4000-8000-000000000001";
const U2 = "00000000-0000-4000-8000-000000000002";
const issue = (n: number, body: string, extra = {}) => ({ id: 100 + n, number: n, html_url: `https://github.com/acme/app/issues/${n}`, body, state: "open", state_reason: null, status: null, labels: [{ name: "bug" }], assignees: [], ...extra });

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const gh = () => createGitHub({ token: "t" });
const budget = () => new WriteBudget({ perMinute: 1000, perHour: 1000 });

describe("GitHub HTTP adapter", () => {
  it("reconciles from paginated list endpoints and parses markers", async () => {
    server.use(
      http.get(R, () => HttpResponse.json({ id: 1, private: true, visibility: "private", owner: { type: "Organization" }, default_branch: "main" })),
      http.get(`${R}/labels`, () => HttpResponse.json([{ name: "Bug" }])),
      http.get(`${R}/milestones`, () => HttpResponse.json([{ title: "Launch", number: 3 }])),
      http.get(`${R}/issues`, ({ request }) => {
        const page = new URL(request.url).searchParams.get("page") ?? "1";
        if (page === "1") {
          return HttpResponse.json([issue(1, `hi\n\n${marker(U1)}`), { ...issue(2, "a PR"), pull_request: {} }], {
            headers: { link: `<${R}/issues?state=all&page=2>; rel="next"` },
          });
        }
        // A pre-existing duplicate of U1 and an unrelated issue.
        return HttpResponse.json([
          issue(3, `again\n${marker(U1)}`),
          issue(4, "not from linear"),
          issue(5, marker(U2), { state: "closed", state_reason: "completed", status: { id: 1, name: "Done", category: "done" }, issue_field_values: [{ issue_field_id: 7, value: "High" }] }),
        ]);
      }),
      http.get(`${R}/issues/comments`, () => HttpResponse.json([{ id: 9, issue_url: `${R}/issues/1`, body: `c\n${marker("00000000-0000-4000-8000-0000000000c1")}` }])),
      http.get(`${API}/orgs/acme/issue-fields`, () =>
        HttpResponse.json([{ id: 7, node_id: "x", name: "Priority", data_type: "single_select", options: [{ id: 70, name: "High", color: "red" }] }]),
      ),
    );
    const state = await reconcile(new OctokitReader(gh(), "acme"), { repos: ["app"], attachmentsRepo: null, issueFields: true });
    expect(state.repos.get("app")!.labels).toEqual(new Set(["bug"]));
    expect(state.repos.get("app")!.milestones.get("Launch")).toBe(3);
    expect(state.statusSupported).toBe(true); // issue 5 carries a status
    expect(state.issueFields).toEqual([{ id: 7, name: "Priority", dataType: "single_select", options: [{ id: 70, name: "High" }] }]);
    expect([...state.issues.keys()]).toEqual([U1, U2]);
    expect(state.issues.get(U1)!.number).toBe(1); // oldest copy wins
    expect(state.issues.get(U2)).toMatchObject({ repo: "app", id: 105, state: "closed", stateReason: "completed", status: "Done", fieldIds: [7] });
    expect(state.duplicateMarkers).toEqual([U1]);
    expect(state.comments.get("00000000-0000-4000-8000-0000000000c1")).toMatchObject({ id: 9, issueNumber: 1 });
  });

  it("does not blindly retry an issue create after a 5xx", async () => {
    let calls = 0;
    server.use(http.post(`${R}/issues`, () => (calls++, HttpResponse.json({ message: "bad gateway" }, { status: 502 }))));
    await expect(new OctokitWriter(gh(), "acme", budget()).createIssue("app", { title: "t", body: "b", labels: [], assignees: [] })).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
  });

  it("marks a bad token fatal and checks assignability", async () => {
    server.use(
      http.get(`${R}/assignees/alice`, () => new HttpResponse(null, { status: 204 })),
      http.get(`${R}/assignees/mallory`, () => HttpResponse.json({ message: "Not Found" }, { status: 404 })),
      http.get(`${R}/labels`, () => HttpResponse.json({ message: "Bad credentials" }, { status: 401 })),
    );
    const reader = new OctokitReader(gh(), "acme");
    expect(await reader.isAssignable("app", "alice")).toBe(true);
    expect(await reader.isAssignable("app", "mallory")).toBe(false);
    await expect(reader.listLabels("app")).rejects.toMatchObject({ fatal: true });
  });

  it("sends issue field values and status, and reads them back", async () => {
    let sent: any;
    server.use(
      http.post(`${R}/issues`, async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json(issue(8, "b", { issue_field_values: [{ issue_field_id: 7, value: "High" }] }), { status: 201 });
      }),
      http.patch(`${R}/issues/8`, async ({ request }) => HttpResponse.json(issue(8, "b", { status: { id: 2, name: (await request.json() as any).status, category: "x" } }))),
    );
    const w = new OctokitWriter(gh(), "acme", budget());
    const created = await w.createIssue("app", { title: "t", body: "b", labels: [], assignees: [], issue_field_values: [{ field_id: 7, value: "High" }] });
    // Documented REST formats: single_select by option *name* (not id), dates as YYYY-MM-DD.
    expect(sent.issue_field_values).toEqual([{ field_id: 7, value: "High" }]);
    expect(created.fieldIds).toEqual([7]);
    expect((await w.updateIssue("app", 8, { status: "In review" })).status).toBe("In review");
  });

  it("treats a user-owned repo or disabled fields as no issue fields", async () => {
    server.use(http.get(`${API}/orgs/acme/issue-fields`, () => HttpResponse.json({ message: "Not Found" }, { status: 404 })));
    expect(await new OctokitReader(gh(), "acme").listIssueFields()).toBeNull();
  });

  it("aborts the run on a permission 403 instead of failing op after op", async () => {
    server.use(http.post(`${R}/labels`, () => HttpResponse.json({ message: "Resource not accessible by personal access token" }, { status: 403 })));
    await expect(new OctokitWriter(gh(), "acme", budget()).createLabel("app", "x", "ffffff", "")).rejects.toMatchObject({
      fatal: true,
      message: expect.stringMatching(/Check the token's permissions/),
    });
  });

  it("sends the pinned REST API version header", async () => {
    let version: string | null = null;
    server.use(http.get(`${API}/user`, ({ request }) => {
      version = request.headers.get("x-github-api-version");
      return HttpResponse.json({ login: "migrator" });
    }));
    expect(await new OctokitReader(gh(), "acme").authenticatedLogin()).toBe("migrator");
    expect(version).toBe("2022-11-28");
  });

  it("falls back to the top-level tree when the attachments repo is too big to list recursively", async () => {
    const A = `${API}/repos/acme/app-attachments`;
    server.use(
      http.get(A, () => HttpResponse.json({ id: 2, private: true, visibility: "private", owner: { type: "Organization" }, default_branch: "main" })),
      http.get(`${A}/git/trees/main`, ({ request }) =>
        new URL(request.url).searchParams.get("recursive")
          ? HttpResponse.json({ truncated: true, tree: [] })
          : HttpResponse.json({ truncated: false, tree: [{ path: "abc123", type: "tree" }, { path: "README.md", type: "blob" }] }),
      ),
    );
    const paths = (await new OctokitReader(gh(), "acme").listRepoPaths("app-attachments"))!;
    expect(paths.has("abc123/screen.png")).toBe(true); // content-addressed directory present
    expect(paths.has("def456/other.png")).toBe(false);
    paths.add("def456/other.png");
    expect(paths.has("def456/other.png")).toBe(true);
  });

  it("makes a first commit when the attachments repo exists but is empty", async () => {
    const A = `${API}/repos/acme/app-attachments`;
    let initialized = false;
    const calls: string[] = [];
    server.use(
      http.get(A, () => HttpResponse.json({ default_branch: "main" })),
      http.get(`${A}/git/ref/heads/main`, () =>
        initialized ? HttpResponse.json({ object: { sha: "c0" } }) : HttpResponse.json({ message: "Git Repository is empty." }, { status: 409 }),
      ),
      http.put(`${A}/contents/README.md`, () => {
        initialized = true;
        calls.push("init");
        return HttpResponse.json({}, { status: 201 });
      }),
      http.get(`${A}/git/commits/c0`, () => HttpResponse.json({ sha: "c0", tree: { sha: "t0" } })),
      http.post(`${A}/git/blobs`, () => (calls.push("blob"), HttpResponse.json({ sha: "b1" }, { status: 201 }))),
      http.post(`${A}/git/trees`, () => (calls.push("tree"), HttpResponse.json({ sha: "t1" }, { status: 201 }))),
      http.post(`${A}/git/commits`, () => (calls.push("commit"), HttpResponse.json({ sha: "c1" }, { status: 201 }))),
      http.patch(`${A}/git/refs/heads/main`, () => (calls.push("ref"), HttpResponse.json({}))),
    );
    await new OctokitWriter(gh(), "acme", budget()).commitFiles("app-attachments", [{ path: "abc/f.png", content: Buffer.from("x") }], "add");
    expect(calls).toEqual(["init", "blob", "tree", "commit", "ref"]);
  });
});
