// The throttling plugin keeps module-level Bottleneck groups, so fake-timer
// tests live in their own file (vitest isolates modules per file).
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createGitHub } from "../src/github/client";
import { OctokitReader } from "../src/github/reader";
import { OctokitWriter } from "../src/github/writer";
import { WriteBudget } from "../src/github/write-budget";

const API = "https://api.github.com";
const R = `${API}/repos/acme/app`;
const issue = (n: number, body: string, extra = {}) => ({ id: 100 + n, number: n, html_url: `https://github.com/acme/app/issues/${n}`, body, state: "open", state_reason: null, labels: [{ name: "bug" }], assignees: [], ...extra });

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
});
afterAll(() => server.close());

const gh = () => createGitHub({ token: "t" });
const budget = () => new WriteBudget({ perMinute: 1000, perHour: 1000 });

describe("GitHub rate limits", () => {
  it("honours retry-after on a secondary rate limit", async () => {
    vi.useFakeTimers();
    let calls = 0;
    server.use(
      http.post(`${R}/labels`, () =>
        ++calls === 1
          ? HttpResponse.json({ message: "You have exceeded a secondary rate limit" }, { status: 403, headers: { "retry-after": "30" } })
          : HttpResponse.json({ name: "x" }, { status: 201 }),
      ),
    );
    const done = new OctokitWriter(gh(), "acme", budget()).createLabel("app", "x", "ffffff", "");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await done;
    expect(calls).toBe(2);
  });

  it("waits for x-ratelimit-reset when the primary limit is exhausted", async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    let calls = 0;
    server.use(
      http.patch(`${R}/issues/7`, () =>
        ++calls === 1
          ? HttpResponse.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(1_700_000_000 + 120) } })
          : HttpResponse.json(issue(7, "b")),
      ),
    );
    const done = new OctokitWriter(gh(), "acme", budget()).updateIssue("app", 7, { body: "b" });
    await vi.advanceTimersByTimeAsync(100_000);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(done).resolves.toMatchObject({ number: 7, body: "b" });
  });

});
