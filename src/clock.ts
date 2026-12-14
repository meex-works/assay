// When a coin is judged, and when a launch one feed missed counts as a gap: on the trade feed's own clock (12-13).
// Trades come only from the gRPC stream. Launches also come from Helius, which stays on time when the stream falls
// behind. Judging 30 s after Helius's sighting while the stream ran minutes late read every coin dead: 21% of a week's
// verdicts. JEMO, 12-13: Helius saw it at +0 s; the stream's copy of the launch, and all 2,241 of its trades, came at
// +77 s or later, so at 0:30 assay had no trades and wrote "dead, 0 buyers" for a coin that filled its curve.

/** `feedMs`: when the trade feed reached the launch (its copy of it, or past its slot); null until it has. */
export type Sighting = { seenMs: number; feedMs: number | null; slot: number };
export type When = { now: true } | { wait: number } | { giveUp: true } | { skipped: true };
export type JudgeOpts = { minAge: number; maxWait: number; windowSlots: number; poll: number };

/** The time a coin's trades are measured from: when the trade feed reached its launch, else the first sighting. */
export const clockOf = (s: { seenMs: number; feedMs: number | null }): number => s.feedMs ?? s.seenMs;

/**
 * When the trade feed reached a launch: the time it delivered its copy of the launch (`feedMs` already set), else now if
 * the feed is at or past the launch's slot. A feed that dropped the launch itself while running late still reaches its
 * slot late, and its trades come after that: timing them from the first sighting would read them all as late buyers.
 * `feedSlot` is the last slot the trade feed delivered (Infinity when there is no trade feed: the first sighting's time).
 * Past the slot isn't proof when the feed jumped over it: `judgeWhen` asks `holed` before anything else.
 */
export const reached = (s: Sighting, now: number, feedSlot: number): number | null =>
  s.feedMs ?? (feedSlot >= s.slot ? (feedSlot === Infinity ? s.seenMs : now) : null);

/**
 * The trade feed's slots: how far it has got (`max`, which never steps back on a replay) and the ranges it jumped over.
 * A subscription that starts at the tip (a process start, or a replay the provider calls too old) never delivers the
 * slots between the last one before it and its own first, and joins its first slot part way through; yet `max` jumps
 * past them, so `reached` would take a launch there as reached and judge it on the trades after the jump alone.
 * 12-08 16:52 UTC, a restart: the new stream missed CnAFt9FX's create (slot 479066001, seen by Helius alone) but
 * delivered 28 of its buyers, so it joined during or after that slot; the coin was judged "dead" on what came after.
 * A replay that starts more than `tolerance` slots later than asked (a provider holding less than we asked for) is
 * a hole too: a full replay's first slot is at most 2 past `fromSlot` (src/feeds.ts asks for lastSlot - 2, and
 * lastSlot held our last transaction), so 3 can't fire on one.
 */
export type Hole = { lo: number; hi: number; why: "tip" | "replay" };
export function feedSlots(o: { keep: number; tolerance: number } = { keep: 100, tolerance: 3 }) {
  const holes: Hole[] = [];
  let max = 0;
  let pending: { from: number; replay: boolean } | null = null;
  return {
    holes,
    get max() { return max; },
    /**
     * A new subscription. `replayFrom`: the slot it replays from, or null for one that starts at the tip. `saved`: the
     * last saved trade's slot, where a process start's stream left off (the process's own `max` is still 0).
     */
    subscribe(replayFrom: number | null, saved = 0) {
      pending = replayFrom == null ? { from: max || saved, replay: false } : { from: replayFrom, replay: true };
    },
    /** A delivered slot. The first one after a subscription records the hole it left, if any, before `max` moves. */
    delivered(slot: number): Hole | null {
      let h: Hole | null = null;
      if (pending) {
        const p = pending; pending = null;
        if (!p.replay && slot >= p.from) h = { lo: Math.min(p.from + 1, slot), hi: slot, why: "tip" };   // its own first slot only in part
        if (p.replay && slot > p.from + o.tolerance) h = { lo: p.from, hi: slot - 1, why: "replay" };
        if (h) { holes.push(h); if (holes.length > o.keep) holes.shift(); }
      }
      if (slot > max) max = slot;
      return h;
    },
  };
}

/**
 * A coin launched at `slot` has slots the feed never delivered in what its verdict reads: every hole recorded before
 * the verdict that ends at or after its launch slot. The verdict reads all the coin's trades so far (its first 30 s on
 * its clock, ~140 slots at the ~214 ms slots of 12-08→12-11). The judge waits for that much of the chain while Helius is
 * up, but only `windowSlots` without it, and a hole anywhere after the launch is trades the verdict never saw.
 */
export const holed = (slot: number, hs: readonly Hole[]): boolean => hs.some((h) => h.hi >= slot);

/**
 * The chain's slot by wall time, from the launches the on-time feed (Helius) showed. The judge waits for the trade
 * feed to deliver the chain's first 30 s after a coin's launch, however long a slot takes. A fixed slot count can't:
 * 60 slots were chosen as ~24 s at 400 ms, slots measured ~214 ms (12-08→12-11), and a stream that paused part way
 * through a coin's first 30 s then replayed on time had it judged on ~13 s of trades.
 * A sighting's time is when it reached us: never before the chain reached its slot, and sometimes well after (a stall
 * in our own thread holds every Helius message and stamps them all when it ends). A sighting whose slot is further on
 * than `minSlotMs` a slot allows since the one before proves that one late, and it is dropped: a held burst keeps only
 * its last, near on time. And the clock runs through the most on-time sighting near the time asked: the highest slot
 * any sighting within `extrapolateMs` puts there at the rate over the sightings kept. Launches are sparse (one every
 * ~2 s, gaps up to ~10 s) and the rate fills between them.
 * With no sighting that near (Helius quiet), between two sightings is interpolated, and past the newest is Helius
 * down: null. Before the rate is known (sightings spanning `rateMs` and `rateSlots`, from a start), the sightings alone.
 */
export type ChainView = { at(ms: number): number | null; timeOf(slot: number): number | null };
export const NO_CHAIN: ChainView = { at: () => null, timeOf: () => null };
export type ChainOpts = { keepMs: number; extrapolateMs: number; rateMs: number; rateSlots: number; minSlotMs: number };
export const CHAIN: ChainOpts = { keepMs: 15 * 60_000, extrapolateMs: 30_000, rateMs: 60_000, rateSlots: 100, minSlotMs: 100 };
export function chainClock(o: ChainOpts = CHAIN) {
  const pts: { ms: number; slot: number }[] = [];
  /** The index of the first point whose `k` is at or past `v`; pts.length if none. */
  const from = (k: "ms" | "slot", v: number) => {
    let lo = 0, hi = pts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m][k] >= v) hi = m; else lo = m + 1; }
    return lo;
  };
  /** ms a slot over the sightings kept; none until they span `rateMs` and `rateSlots` (sightings in one read share a ms). */
  const msPerSlot = () => {
    const f = pts[0], l = pts[pts.length - 1];
    return pts.length >= 2 && l.ms - f.ms >= o.rateMs && l.slot - f.slot >= o.rateSlots ? (l.ms - f.ms) / (l.slot - f.slot) : null;
  };
  const H = o.extrapolateMs;
  return {
    /** A launch the on-time feed showed: its slot, when it showed it. Older slots or times than the newest are ignored;
     *  newer ones drop the sightings they prove late. */
    saw(slot: number, ms: number) {
      const last = pts[pts.length - 1];
      if (last && (slot <= last.slot || ms < last.ms)) return;
      for (let l = pts[pts.length - 1]; l && ms - l.ms < (slot - l.slot) * o.minSlotMs; l = pts[pts.length - 1]) pts.pop();
      pts.push({ ms, slot });
      while (pts[0].ms < ms - o.keepMs) pts.shift();
    },
    /** The chain's slot at `ms`; null before the oldest sighting kept, or over `extrapolateMs` after the newest. */
    at(ms: number): number | null {
      const i = from("ms", ms + 1) - 1;   // the newest point at or before ms
      if (i < 0) return null;
      const p = pts[i], q = pts[i + 1], r = msPerSlot();
      let best = -Infinity;
      if (r != null) for (let j = from("ms", ms - H); j < pts.length && pts[j].ms <= ms + H; j++) {
        best = Math.max(best, pts[j].slot + Math.floor((ms - pts[j].ms) / r));
      }
      if (best > -Infinity) return best;
      if (q) return p.slot + Math.floor(((q.slot - p.slot) * (ms - p.ms)) / (q.ms - p.ms));
      return ms - p.ms > H ? null : p.slot;
    },
    /**
     * When the chain reached `slot`: the earliest time any sighting within `extrapolateMs` of it puts there at the
     * rate; further out, the rate from the oldest or the newest. Before the rate is known (a start, Helius back from
     * an outage): the sightings alone, -Infinity before the oldest (earlier than anything kept, so `at` has nothing
     * there) and null past the newest.
     */
    timeOf(slot: number): number | null {
      if (!pts.length) return null;
      const j0 = from("slot", slot), r = msPerSlot(), f = pts[0], l = pts[pts.length - 1];
      if (r == null) {
        if (j0 === pts.length) return null;
        const q = pts[j0];
        if (q.slot === slot) return q.ms;
        if (j0 === 0) return -Infinity;
        const p = pts[j0 - 1];
        return p.ms + ((slot - p.slot) * (q.ms - p.ms)) / (q.slot - p.slot);
      }
      let best = Infinity;
      for (let j = from("slot", slot - H / r); j < pts.length && pts[j].slot <= slot + H / r; j++) {
        best = Math.min(best, pts[j].ms + (slot - pts[j].slot) * r);
      }
      if (best < Infinity) return best;
      if (slot < f.slot) return f.ms - (f.slot - slot) * r;
      if (slot > l.slot) return l.ms + (slot - l.slot) * r;
      const p = pts[j0 - 1], q = pts[j0];   // Helius quiet between them
      return p.ms + ((slot - p.slot) * (q.ms - p.ms)) / (q.slot - p.slot);
    },
  };
}

/**
 * The slot the chain was in `minAge` after it reached `slot`, both read on Helius's clock (`chainClock`): where a coin's
 * first `minAge` of chain ends. The judge waits for the feed to get there, and the verdict counts the buyers before it.
 * Null when Helius has nothing for the coin (it's down, or the coin is older than the sightings kept).
 */
export function windowEnd(slot: number, minAge: number, chain: ChainView): number | null {
  const launched = chain.timeOf(slot);   // null or -Infinity: nothing to time it by
  return launched == null ? null : chain.at(launched + minAge);
}

/** The slot the trade feed must reach before a coin is judged: `windowEnd`, never under `windowSlots` past the launch. */
export function fedThrough(slot: number, o: JudgeOpts, chain: ChainView): number {
  return Math.max(slot + o.windowSlots, windowEnd(slot, o.minAge, chain) ?? -Infinity);
}

/**
 * The last slot a verdict counts (Coin.window): the one before `fedThrough`. Once the feed has delivered a transaction
 * at or past `fedThrough` (judgeWhen waits for that), it has delivered every slot before it: the stream sends slots in
 * order along a fork (PROCESSED). A trade from a fork that later dies counts, here as everywhere in the engine. Null
 * when Helius has nothing for the coin: judgeWhen waited only for the floor, and the verdict counts what has reached us.
 */
export function verdictUpTo(slot: number, o: JudgeOpts, chain: ChainView): number | null {
  return windowEnd(slot, o.minAge, chain) == null ? null : fedThrough(slot, o, chain) - 1;
}

/**
 * Each transaction once. A reconnect replays from two slots before the last one delivered (src/feeds.ts), so those
 * slots' transactions come again, and at PROCESSED one can also come in two forks' slots; counted again, a replayed
 * dev sell read as twice the sale (lite review 12-14). The trades table already keeps one row per trade; this keeps the
 * signatures of the newest `keep` slots, and `first` is false for one already delivered. 200: a transaction's blockhash
 * expires after 150 blocks (more slots, when some are skipped), so no copy of it lands much later. Older can't be told
 * and passes.
 */
export function txOnce(keep = 200) {
  const bySlot = new Map<number, string[]>(), sigs = new Set<string>();
  let max = -Infinity;
  return {
    first(slot: number, sig: string): boolean {
      if (sigs.has(sig)) return false;
      sigs.add(sig);
      const a = bySlot.get(slot);
      if (a) a.push(sig); else bySlot.set(slot, [sig]);
      if (slot > max) {
        max = slot;
        for (const [k, v] of bySlot) if (k < max - keep) { for (const x of v) sigs.delete(x); bySlot.delete(k); }
      }
      return true;
    },
    get size() { return sigs.size; },
  };
}

/**
 * When to judge a coin. Two things must hold:
 * - `minAge` has passed on the coin's clock, which starts when the trade feed reached the launch (`feedMs`).
 * - The feed has delivered the chain's first `minAge` after the launch: up to the chain's slot (`chainClock`) `minAge`
 *   after the chain reached the launch's slot, both read off Helius's clock, and never less than `windowSlots` past the
 *   launch (all there is when Helius has nothing for it, or no launch feed). Not `minAge` after the first sighting: a
 *   coin only a lagging stream saw is first seen late (4P95cUk4, 12-09, 232 s behind), and a Helius running late would
 *   put the end of its window early. After a stall, the timers fire
 *   before the backlog of stream data is read, and a stream that paused part way through a coin's first 30 s replays
 *   it after: a clock alone would judge on a half-read window.
 * A feed that stays behind for `maxWait` gets no verdict (a gap), never a false "dead". Nor does a coin whose trades
 * the feed jumped over (`holes`, from `feedSlots`): asked first, as `reached` takes the jump for reaching it.
 */
export function judgeWhen(s: Sighting, now: number, feedSlot: number, o: JudgeOpts, holes: readonly Hole[] = [],
  chain: ChainView = NO_CHAIN): When {
  if (holed(s.slot, holes)) return { skipped: true };
  const fed = feedSlot >= fedThrough(s.slot, o, chain);   // Helius with nothing for the coin: the floor alone
  if (s.feedMs != null && now >= s.feedMs + o.minAge && fed) return { now: true };
  if (now - s.seenMs >= o.maxWait) return { giveUp: true };
  return { wait: s.feedMs != null && now < s.feedMs + o.minAge ? s.feedMs + o.minAge - now : o.poll };
}

/**
 * A launch one feed saw and the other didn't, once `grace` has passed since the first sighting. Helius-only also waits
 * until the trade feed is past the launch's slot (or `maxWait`): a stream running late isn't a stream that missed it.
 * During the 12-13 stalls every launch was logged helius_only and then, when the late copy came, grpc_only.
 */
export function reconcile(s: { grpc?: number; helius?: number; slot: number }, now: number, feedSlot: number,
  o: { grace: number; maxWait: number; pastSlots: number }): "both" | "wait" | "helius_only" | "grpc_only" {
  if (s.grpc != null && s.helius != null) return "both";
  const first = Math.min(s.grpc ?? Infinity, s.helius ?? Infinity);
  if (now - first < o.grace) return "wait";
  if (s.grpc == null) return feedSlot >= s.slot + o.pastSlots || now - first >= o.maxWait ? "helius_only" : "wait";
  return "grpc_only";
}
