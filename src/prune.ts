// The first trade to keep when pruning. Rows go in insert order, so rowid order is time order. A binary search over
// rowid (each probe is one lookup on the rowid b-tree, ~25 probes for 30M rows) replaces a scan from the oldest end:
// that scan read every row older than the cutoff in one synchronous call on assay's only thread, so after a long gap it
// stalled the stream like the 12-01 prune did (lite review 12-09). When every row is older than the cutoff the answer is
// one past the newest row, so the prune clears them all; the scan answered nothing there and kept every old row.

// Two subqueries, never `SELECT MIN(rowid), MAX(rowid)`: SQLite's min/max shortcut (one b-tree end) applies only to a
// lone min() or max(); both in one SELECT scan the whole table (12-09: minutes on the 15 GB file; this form, 5 ms).
export const TRADE_BOUNDS_SQL = `SELECT (SELECT MIN(rowid) FROM trades) AS lo, (SELECT MAX(rowid) FROM trades) AS hi`;
export const TRADE_AT_SQL = `SELECT rowid AS id, seen_ms AS seen FROM trades WHERE rowid >= ? ORDER BY rowid LIMIT 1`;
export const PRUNE_CHUNK_SQL = `DELETE FROM trades WHERE rowid IN (SELECT rowid FROM trades WHERE rowid < ? ORDER BY rowid LIMIT ?)`;

/**
 * Delete in small chunks, resting after each chunk twice as long as it took (at least `minRestMs`), until nothing is left
 * or the run's budget is spent; the next run carries on. 12-13: the hourly prune deleted ~150k rows in 2,000-row chunks
 * with only setTimeout(0) between them. At ~1.4 ms a row on the Volume (trades_pk is in random order) that held assay's
 * only thread 3–4 minutes every hour; the gRPC trade stream fell minutes behind and every coin judged meanwhile read dead.
 * Run every minute, a little at a time: under a third of the thread while it runs.
 */
export async function pacedPrune(chunk: () => number, o: { budgetMs: number; minRestMs: number; now?: () => number; sleep?: (ms: number) => Promise<void> }):
  Promise<{ deleted: number; chunks: number; done: boolean }> {
  const now = o.now ?? (() => performance.now());
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = now();
  let deleted = 0, chunks = 0;
  for (;;) {
    const t = now();
    const n = chunk();
    const took = now() - t;
    if (n <= 0) return { deleted, chunks, done: true };
    deleted += n; chunks++;
    if (now() - start >= o.budgetMs) return { deleted, chunks, done: false };
    await sleep(Math.max(o.minRestMs, 2 * took));
  }
}

/** The first existing row at or after `rowid`, or undefined when there is none. */
export type Probe = (rowid: number) => { id: number; seen: number } | undefined;

/** The rowid below which every row is older than `cutoff`, or null when the table is empty. */
export function firstKeep(bounds: { lo: number | null; hi: number | null } | undefined, probe: Probe, cutoff: number): number | null {
  if (!bounds || bounds.lo == null || bounds.hi == null) return null;
  // the smallest x whose first row at or after it is a keeper (or doesn't exist); monotonic in x because time follows rowid
  let a = bounds.lo, b = bounds.hi + 1;
  while (a < b) {
    const m = a + Math.floor((b - a) / 2);
    const r = probe(m);
    if (!r || r.seen >= cutoff) b = m; else a = m + 1;
  }
  return probe(a)?.id ?? bounds.hi + 1;
}
