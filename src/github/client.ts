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
  return new GitHubOctokit({
    auth: o.token,
    baseUrl: o.baseUrl,
    userAgent: "linear-to-github",
    request: { headers: { "x-github-api-version": "2022-11-28" } },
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
}

/** 401s and missing scopes can't be fixed by retrying; abort the run. */
export function markFatal(err: unknown): never {
  const status = (err as { status?: number }).status;
  if (status === 401) Object.assign(err as object, { fatal: true, message: `GitHub rejected the token (401). ${(err as Error).message}` });
  throw err;
}
