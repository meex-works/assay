// The trade feed's gaps, one rule for scripts/scorecard.ts and scripts/dataset.ts. First coin by coin (feedGap, below):
// verdicts written before our trade feed reached the coin. Then, over the coins left, the dark hours: hours when the
// feed was down or mostly down, found from the verdicts themselves (every coin judged without its trades reads dead at
// 0:30, so almost none are alive), which also catches a feed that delivers launches but not trades. An hour is dark
// when it had under 100 of those verdicts, or far fewer coins alive than the hours around it
// (within 3.5 days, among hours that had any). The neighbourhood, not the whole run: the alive share moves with the
// market, and a long outage (11-10 → 11-23 every coin read dead, the trade feed was down) drags a whole-run median to
// zero, which flags nothing. An hour with no lit hour near it is dark when it has no coin alive.
export const HOUR = 3_600_000;
export type HourCount = { judged: number; alive: number };

export function darkHours(hours: Map<number, HourCount>): Set<number> {
  const hourList = [...hours].sort((a, b) => a[0] - b[0]);
  const lit = hourList.filter(([, s]) => s.judged >= 100 && s.alive > 0).map(([h, s]) => [h, s.alive / s.judged] as [number, number]);
  const localMedian = (h: number) => {
    const xs = lit.filter(([t]) => Math.abs(t - h) <= 84 * HOUR).map(([, x]) => x).sort((a, b) => a - b);
    return xs.length ? xs[xs.length >> 1] : null;
  };
  return new Set(hourList.filter(([h, s]) => {
    if (s.judged < 100) return true;
    const m = localMedian(h);
    return m == null ? s.alive === 0 : s.alive / s.judged < 0.2 * m;
  }).map(([h]) => h));
}

// Verdicts our trade feed couldn't support, coin by coin (12-13). Every trade comes from the gRPC stream, and its copy of a
// launch (launches.grpc_ms) says when the stream reached the coin. Without a copy there's no telling: the stream also
// skips slots when it resubscribes at the tip (a restart, a too-old replay), and a coin in the skipped slots would show
// only the trades after the jump, so neither a later launch nor a later buy proves it was reached in time.
// Until a682cfc (live 13 Dec 2026, 20:43 UTC) a coin was judged 30 s after its first sighting whatever the stream was
// doing, and the stream fell minutes behind for a few minutes most hours (a prune held the only thread): a coin judged
// before the stream reached it saw none of its trades and read dead. Since 11-24 that was 186,093 coins, every one
// dead; with no gRPC copy at all, 99.7% read dead. Since a682cfc a coin waits for the stream (src/clock.ts), so that
// rule no longer fires. A coin the stream reached more than a minute after its first sighting waited on a stream far
// behind, which then delivers minutes of chain at once, so its 30 s by arrival hold more buyers than 30 s: run.ts doesn't
// post those (it judges them over 90 s after the sighting), and they're left out here. Since 14 Dec 2026 a verdict counts
// the chain's first 30 s by slot when Helius can time the coin (result_json.upToSlot), so these no longer gain buyers;
// they stay left out all the same (rare since the prune fix, and never posted). Lateness goes by the stream, not by when the
// verdict was written: a slow evaluate (funding lookups, more for coins with more buyers) isn't late.
export const LATE_MS = 60_000;
export type FeedGap = "no_feed" | "before_feed" | "judged_late";
export function feedGap(c: { seenMs: number; grpcMs: number | null; atMs: number }): FeedGap | null {
  if (c.grpcMs == null) return "no_feed";                    // the stream never delivered the launch
  if (c.atMs < c.grpcMs) return "before_feed";               // judged before the stream reached the coin
  if (c.grpcMs - c.seenMs > LATE_MS) return "judged_late";   // judged on a stream far behind
  return null;
}

/** Dark hours as [from, to) spans, neighbouring hours joined. */
export function spans(dark: Iterable<number>): [number, number][] {
  const out: [number, number][] = [];
  for (const h of [...dark].sort((a, b) => a - b)) { const last = out.at(-1); if (last && last[1] === h) last[1] = h + HOUR; else out.push([h, h + HOUR]); }
  return out;
}
