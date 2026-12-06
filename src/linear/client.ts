import { realClock, type Clock } from "../github/write-budget";
import { safeDecode } from "./extract";

export interface LinearClientOptions {
  apiKey: string;
  endpoint?: string;
  clock?: Clock;
  log?: (line: string) => void;
  fetch?: typeof fetch;
}

/** Minimal GraphQL client: no SDK, so no lazy relations and no hidden requests. */
export class LinearClient {
  private readonly endpoint: string;
  private readonly clock: Clock;
  private readonly fetch: typeof fetch;
  requests = 0;

  constructor(private readonly o: LinearClientOptions) {
    this.endpoint = o.endpoint ?? "https://api.linear.app/graphql";
    this.clock = o.clock ?? realClock;
    this.fetch = o.fetch ?? globalThis.fetch;
  }

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      this.requests++;
      let res: Response;
      try {
        res = await this.fetch(this.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: this.o.apiKey },
          body: JSON.stringify({ query, variables }),
        });
      } catch (err) {
        // Network failure (reset, DNS, timeout): retry with backoff rather than losing a long extract.
        if (attempt > 5) throw err;
        this.o.log?.(`Linear request failed (${(err as Error).message}); retrying`);
        await this.clock.sleep(2 ** attempt * 1_000);
        continue;
      }
      const json = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
      const rateLimited = res.status === 429 || json.errors?.some((e) => e.extensions?.code === "RATELIMITED");
      if (rateLimited && attempt <= 10) {
        const reset = Number(res.headers.get("x-ratelimit-requests-reset") ?? res.headers.get("x-ratelimit-complexity-reset") ?? 0);
        const wait = reset > 0 ? Math.max(1_000, reset - this.clock.now()) : 60_000;
        this.o.log?.(`Linear rate limit; waiting ${Math.ceil(wait / 1000)}s`);
        await this.clock.sleep(wait);
        continue;
      }
      if (res.status >= 500 && attempt <= 5) {
        await this.clock.sleep(2 ** attempt * 1_000);
        continue;
      }
      if (res.status === 401 || res.status === 403 || json.errors?.some((e) => e.extensions?.code === "AUTHENTICATION_ERROR")) {
        throw Object.assign(new Error("Linear rejected the API key"), { fatal: true });
      }
      if (json.errors?.length) throw new Error(`Linear GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
      if (!res.ok || !json.data) throw new Error(`Linear request failed: HTTP ${res.status}`);
      return json.data;
    }
  }

  /** Iterate a top-level connection: `pick(data)` returns { nodes, pageInfo }. */
  async *paginate<N>(query: string, pick: (d: any) => { nodes: N[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }, variables: Record<string, unknown> = {}): AsyncGenerator<N> {
    let after: string | null = null;
    do {
      const conn = pick(await this.query(query, { ...variables, after }));
      yield* conn.nodes;
      after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (after);
  }

  /** Download a private upload. uploads.linear.app accepts the same Authorization header as the API. */
  async download(url: string): Promise<{ bytes: Buffer; contentType: string | null; filename: string | null }> {
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetch(url, { headers: { authorization: this.o.apiKey } });
      } catch (err) {
        if (attempt > 5) throw err;
        await this.clock.sleep(2 ** attempt * 1_000);
        continue;
      }
      if (res.ok) {
        const cd = res.headers.get("content-disposition");
        const m = cd && /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
        return { bytes: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type"), filename: m ? safeDecode(m[1]!) : null };
      }
      if ((res.status === 429 || res.status >= 500) && attempt <= 5) {
        await this.clock.sleep(2 ** attempt * 1_000);
        continue;
      }
      throw new Error(`Download failed (HTTP ${res.status}): ${url}`);
    }
  }
}
