/**
 * Proactive limiter for GitHub content-creating requests. Sliding windows of
 * N writes per minute and per hour, so GitHub rarely has to push back with a
 * secondary-rate-limit 403/429 (the Octokit throttling plugin is the reactive
 * layer behind this).
 */

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export class WriteBudget {
  private stamps: number[] = [];

  constructor(
    private readonly limits: { perMinute: number; perHour: number },
    private readonly clock: Clock = realClock,
    /** Timestamps of writes from earlier runs, so a resume doesn't burst. */
    history: number[] = [],
    /** Called with each write's timestamp (the CLI persists them). */
    private readonly onTake: (t: number) => void = () => {},
  ) {
    const cutoff = clock.now() - 3_600_000;
    this.stamps = history.filter((t) => t > cutoff).sort((a, b) => a - b);
  }

  /** Milliseconds until the next write is allowed (0 = now). */
  waitTime(): number {
    const now = this.clock.now();
    this.stamps = this.stamps.filter((t) => t > now - 3_600_000);
    let wait = 0;
    const lastMinute = this.stamps.filter((t) => t > now - 60_000);
    if (lastMinute.length >= this.limits.perMinute) {
      wait = Math.max(wait, lastMinute[lastMinute.length - this.limits.perMinute]! + 60_000 - now);
    }
    if (this.stamps.length >= this.limits.perHour) {
      wait = Math.max(wait, this.stamps[this.stamps.length - this.limits.perHour]! + 3_600_000 - now);
    }
    return wait;
  }

  async take(): Promise<void> {
    for (let w = this.waitTime(); w > 0; w = this.waitTime()) await this.clock.sleep(w);
    const t = this.clock.now();
    this.stamps.push(t);
    this.onTake(t);
  }
}
