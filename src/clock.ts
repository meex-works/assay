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
 * its clock, ~140 slots at the ~214 ms slots of 12-08→12-11), not only the `windowSlots` the judge waits for.
 */
export const holed = (slot: number, hs: readonly Hole[]): boolean => hs.some((h) => h.hi >= slot);

/**
 * When to judge a coin. Two things must hold:
 * - `minAge` has passed on the coin's clock, which starts when the trade feed reached the launch (`feedMs`).
 * - The feed has delivered `windowSlots` past the launch, so the trades of the coin's first seconds are in. After a
 *   stall, the timers fire before the backlog of stream data is read: a clock alone would judge on a half-read window.
 * A feed that stays behind for `maxWait` gets no verdict (a gap), never a false "dead". Nor does a coin whose trades
 * the feed jumped over (`holes`, from `feedSlots`): asked first, as `reached` takes the jump for reaching it.
 */
export function judgeWhen(s: Sighting, now: number, feedSlot: number, o: JudgeOpts, holes: readonly Hole[] = []): When {
  if (holed(s.slot, holes)) return { skipped: true };
  const fed = feedSlot >= s.slot + o.windowSlots;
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
