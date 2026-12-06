import { Octokit } from "@octokit/core";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";

const GitHubOctokit = Octokit.plugin(throttling, retry, paginateRest);
export type GitHub = InstanceType<typeof GitHubOctokit>;

export interface ClientOptions {
  token: string;
  baseUrl?: string;
  log?: (line: string) => void;
  /** Max retries after a rate-limit response before giving up on a request. */
  maxRateLimitRetries?: number;
}

/**
 * Octokit with the reactive layer: the throttling plugin honours retry-after /
 * x-ratelimit-reset on primary and secondary limits, and the retry plugin
 * retries server errors. Ambiguous creates opt out of blind retries (see writer).
 */
export function createGitHub(o: ClientOptions): GitHub {
  const log = o.log ?? (() => {});
  const max = o.maxRateLimitRetries ?? 8;
  const octokit = new GitHubOctokit({
    auth: o.token,
    baseUrl: o.baseUrl,
    userAgent: "linear-to-github",
    throttle: {
      onRateLimit: (retryAfter, options, _o, count) => {
        log(`GitHub rate limit hit on ${options.method} ${options.url}; waiting ${retryAfter}s (retry ${count + 1}/${max})`);
        return count < max;
      },
      onSecondaryRateLimit: (retryAfter, options, _o, count) => {
        log(`GitHub secondary rate limit on ${options.method} ${options.url}; waiting ${retryAfter}s (retry ${count + 1}/${max})`);
        return count < max;
      },
    },
    retry: { doNotRetry: [400, 401, 403, 404, 409, 410, 422, 429, 451] },
  });
  // Pin the REST API version explicitly (2022-11-28 is also GitHub's default)
  // so a future default can't change behaviour under us.
  octokit.hook.before("request", (options) => {
    options.headers["x-github-api-version"] = API_VERSION;
  });
  return octokit;
}

export const API_VERSION = "2022-11-28";

/**
 * Errors that retrying op after op can't fix abort the run instead of failing
 * every remaining op (which, paced by the write budget, could take hours):
 *  - 401: bad token
 *  - 403: missing permission, or a rate limit still refusing after the
 *    throttling plugin's retries (GitHub warns that pressing on can get an
 *    integration banned). Re-running apply later resumes where this stopped.
 */
export function markFatal(err: unknown): never {
  const status = (err as { status?: number }).status;
  const message = (err as Error).message;
  if (status === 401) Object.assign(err as object, { fatal: true, message: `GitHub rejected the token (401). ${message}` });
  if (status === 403) {
    Object.assign(err as object, {
      fatal: true,
      message: /rate limit/i.test(message)
        ? `GitHub is still rate limiting after repeated retries (403): ${message}. Wait a while, then re-run apply to resume.`
        : `GitHub refused the request (403): ${message}. Check the token's permissions for this repository, then re-run apply to resume.`,
    });
  }
  throw err;
}
