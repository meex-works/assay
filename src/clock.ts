// When a coin is judged, and when a launch one feed missed counts as a gap: on the trade feed's own clock (12-13).
// Trades come only from the gRPC stream. Launches also come from Helius, which stays on time when the stream falls
// behind. Judging 30 s after Helius's sighting while the stream ran minutes late read every coin dead: 21% of a week's
// verdicts. JEMO, 12-13: Helius saw it at +0 s; the stream's copy of the launch, and all 2,241 of its trades, came at
// +77 s or later, so at 0:30 assay had no trades and wrote "dead, 0 buyers" for a coin that filled its curve.

/** `feedMs`: when the trade feed reached the launch (its copy of it, or past its slot); null until it has. */
export type Sighting = { seenMs: number; feedMs: number | null; slot: number };
export type When = { now: true } | { wait: number } | { giveUp: true };
export type JudgeOpts = { minAge: number; maxWait: number; windowSlots: number; poll: number };

/** The time a coin's trades are measured from: when the trade feed reached its launch, else the first sighting. */
export const clockOf = (s: { seenMs: number; feedMs: number | null }): number => s.feedMs ?? s.seenMs;

/**
 * When the trade feed reached a launch: the time it delivered its copy of the launch (`feedMs` already set), else now if
 * the feed is at or past the launch's slot. A feed that dropped the launch itself while running late still reaches its
 * slot late, and its trades come after that: timing them from the first sighting would read them all as late buyers.
 * `feedSlot` is the last slot the trade feed delivered (Infinity when there is no trade feed: the first sighting's time).
 */
export const reached = (s: Sighting, now: number, feedSlot: number): number | null =>
  s.feedMs ?? (feedSlot >= s.slot ? (feedSlot === Infinity ? s.seenMs : now) : null);

/**
 * When to judge a coin. Two things must hold:
 * - `minAge` has passed on the coin's clock, which starts when the trade feed reached the launch (`feedMs`).
 * - The feed has delivered `windowSlots` past the launch, so the trades of the coin's first seconds are in. After a
 *   stall, the timers fire before the backlog of stream data is read: a clock alone would judge on a half-read window.
 * A feed that stays behind for `maxWait` gets no verdict (a gap), never a false "dead".
 */
export function judgeWhen(s: Sighting, now: number, feedSlot: number, o: JudgeOpts): When {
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
