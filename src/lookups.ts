// One lookup at a time per key, and a short memory of failures. The answers themselves live in SQLite, not here.
//
// 12-03: the per-wallet memos this replaces (funding, hubs in coin.ts) kept every answer for the life of the process:
// every holder of every judged coin, about a day's worth before V8's heap ran out and the process died (06:35Z 12-01,
// 17:39Z 12-02, 15:40Z 12-03). Now memory holds only what's in flight and what failed in the last few minutes, so it
// stays flat however long assay runs.
export class Lookups<T> {
  private inflight = new Map<string, Promise<T>>();
  private failed = new Map<string, number>();   // key → retry after (ms)
  private failMs: number;
  private clock: () => number;
  private maxFailed: number;

  constructor(failMs: number, clock: () => number = Date.now, maxFailed = 50_000) {
    this.failMs = failMs; this.clock = clock; this.maxFailed = maxFailed;
  }

  /**
   * `load` runs at most once at a time per key; callers that arrive meanwhile share its promise. A failure answers
   * `fallback()` and is remembered for `failMs`, so an outage doesn't turn every call into another RPC.
   */
  get(key: string, load: () => Promise<T>, fallback: () => T): Promise<T> {
    const running = this.inflight.get(key);
    if (running) return running;
    const until = this.failed.get(key);
    if (until !== undefined) {
      if (until > this.clock()) return Promise.resolve(fallback());
      this.failed.delete(key);
    }
    const p = Promise.resolve()
      .then(load)
      .catch(() => { this.remember(key); return fallback(); })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private remember(key: string) {
    const now = this.clock();
    if (this.failed.size >= this.maxFailed) for (const [k, t] of this.failed) if (t <= now) this.failed.delete(k);
    if (this.failed.size >= this.maxFailed) this.failed.delete(this.failed.keys().next().value!);   // oldest first
    this.failed.set(key, now + this.failMs);
  }

  get size() { return { inflight: this.inflight.size, failed: this.failed.size }; }
}
