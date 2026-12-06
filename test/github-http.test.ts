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
const issue = (n: number, body: string, extra = {}) => ({ id: 100 + n, number: n, html_url: `https://github.com/acme/app/issues/${n}`, body, state: "open", state_reason: null, labels: [{ name: "bug" }], assignees: [], ...extra });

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
        return HttpResponse.json([issue(3, `again\n${marker(U1)}`), issue(4, "not from linear"), issue(5, marker(U2), { state: "closed", state_reason: "completed" })]);
      }),
      http.get(`${R}/issues/comments`, () => HttpResponse.json([{ id: 9, issue_url: `${R}/issues/1`, body: `c\n${marker("00000000-0000-4000-8000-0000000000c1")}` }])),
    );
    const state = await reconcile(new OctokitReader(gh(), "acme", "app"), { owner: "acme", repo: "app", attachmentsRepo: null });
    expect(state.labels).toEqual(new Set(["bug"]));
    expect(state.milestones.get("Launch")).toBe(3);
    expect([...state.issues.keys()]).toEqual([U1, U2]);
    expect(state.issues.get(U1)!.number).toBe(1); // oldest copy wins
    expect(state.issues.get(U2)).toMatchObject({ id: 105, state: "closed", stateReason: "completed" });
    expect(state.duplicateMarkers).toEqual([U1]);
    expect(state.comments.get("00000000-0000-4000-8000-0000000000c1")).toMatchObject({ id: 9, issueNumber: 1 });
  });

  it("does not blindly retry an issue create after a 5xx", async () => {
    let calls = 0;
    server.use(http.post(`${R}/issues`, () => (calls++, HttpResponse.json({ message: "bad gateway" }, { status: 502 }))));
    await expect(new OctokitWriter(gh(), "acme", "app", budget()).createIssue({ title: "t", body: "b", labels: [], assignees: [] })).rejects.toMatchObject({ status: 502 });
    expect(calls).toBe(1);
  });

  it("marks a bad token fatal and checks assignability", async () => {
    server.use(
      http.get(`${R}/assignees/alice`, () => new HttpResponse(null, { status: 204 })),
      http.get(`${R}/assignees/mallory`, () => HttpResponse.json({ message: "Not Found" }, { status: 404 })),
      http.get(`${R}/labels`, () => HttpResponse.json({ message: "Bad credentials" }, { status: 401 })),
    );
    const reader = new OctokitReader(gh(), "acme", "app");
    expect(await reader.isAssignable("alice")).toBe(true);
    expect(await reader.isAssignable("mallory")).toBe(false);
    await expect(reader.listLabels()).rejects.toMatchObject({ fatal: true });
  });
});
