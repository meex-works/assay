// When a coin is judged (src/clock.ts), on JEMO's real timeline (12-13, read from the box's launches table). Helius saw
// JEMO at +0 s; the gRPC stream, still draining the backlog of an hourly prune stall, delivered its launch at +77.0 s,
// and its first 90 slots of trades (189 trades, 91 buyers) by +84 s. Judged at +30 s on Helius's clock, it read
// "dead, 0 buyers" and filled its curve.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clockOf, feedSlots, holed, judgeWhen, reached, reconcile, type JudgeOpts } from "../src/clock.ts";

const S = 1797175721690, L = 481058208, G = 1797175798698;   // JEMO: first seen (Helius), launch slot, the stream's copy
// the stream's progress around it: arrival offset (s) → slot offset of the launch it delivered, every ~5 s
const FEED: [number, number][] = [[-60, -1204], [-55.9, -1171], [-53, -1141], [-44.9, -1073], [-38.6, -1006], [-30.5, -938],
  [-22.8, -865], [-18.8, -825], [-12, -769], [-2.6, -707], [4.2, -652], [11.1, -591], [18.2, -534], [20.6, -498], [26.6, -436],
  [30, -403], [33.1, -382], [44.8, -293], [50, -249], [55.7, -205], [60.4, -168], [67.4, -94], [75.6, -14], [77.008, 0], [80.8, 28],
  [86.5, 91], [91.5, 130], [94.2, 152], [97.7, 179], [102.6, 209], [105.8, 227], [112.5, 269], [118.6, 315], [123.5, 342]];
/** The last slot the stream had delivered by `ms`. */
const feedAt = (ms: number) => { let s = -Infinity; for (const [t, o] of FEED) if (S + t * 1000 <= ms) s = L + o; return s; };

const O: JudgeOpts = { minAge: 30_000, maxWait: 600_000, windowSlots: 60, poll: 1000 };

/**
 * Run the scheduler the way src/run.ts does: the stream's copy of the launch (at `copyAt`, null = dropped) sets the
 * clock; otherwise each call checks whether the feed has reached the slot; re-ask after each wait until judge or give up.
 */
function schedule(copyAt: number | null, feed: (now: number) => number, from = S) {
  let now = from, feedMs: number | null = null;
  for (let i = 0; i < 10_000; i++) {
    if (copyAt != null && now >= copyAt) feedMs ??= copyAt;
    feedMs = reached({ seenMs: S, feedMs, slot: L }, now, feed(now));
    const w = judgeWhen({ seenMs: S, feedMs, slot: L }, now, feed(now), O);
    if ("now" in w) return { judged: now, feedMs: feedMs! };
    if ("giveUp" in w) return { gaveUp: now };
    now += w.wait;
  }
  throw new Error("never settled");
}

test("JEMO: judged once the stream delivered its launch and its first slots, not at +30 s on Helius's clock", () => {
  assert.deepEqual(judgeWhen({ seenMs: S, feedMs: null, slot: L }, S + 30_000, feedAt(S + 30_000), O), { wait: 1000 });   // the old rule judged here
  const r = schedule(G, feedAt);
  assert.ok("judged" in r);
  assert.equal(r.feedMs, G);
  assert.equal(r.judged, G + 30_000, `judged at +${(r.judged - S) / 1000}s`);
  assert.ok(feedAt(r.judged) >= L + 60, "the first 60 slots of trades were in");
  // on the stream's clock its first trades (they came with the launch, +77.008 s) are 0 s old: inside the 60 s early
  // window, where on Helius's clock they were already past it
  assert.equal(S + 77_008 - clockOf({ seenMs: S, feedMs: G }), 0);
  assert.ok(S + 77_008 - clockOf({ seenMs: S, feedMs: null }) > 60_000);
});

test("JEMO with its launch dropped by the stream: the clock starts when the feed reached its slot, not at Helius's sighting", () => {
  const r = schedule(null, feedAt);
  assert.ok("judged" in r);
  assert.equal(r.feedMs, S + 78_000);                       // the first 1 s poll after the feed reached slot +0 (at +77.008 s)
  assert.equal(r.judged, S + 108_000);
  // its first trades (+77.0 s … +84 s) are early buyers on that clock
  for (const t of [77_008, 84_000]) assert.ok(S + t - clockOf({ seenMs: S, feedMs: r.feedMs }) <= 60_000);
});

test("reached: the copy's time, else now once the feed is at the slot, else not yet; no trade feed = the first sighting", () => {
  assert.equal(reached({ seenMs: S, feedMs: G, slot: L }, G + 5_000, L + 500), G);   // set once, never moved
  assert.equal(reached({ seenMs: S, feedMs: null, slot: L }, S + 9_000, L), S + 9_000);
  assert.equal(reached({ seenMs: S, feedMs: null, slot: L }, S + 9_000, L - 1), null);
  assert.equal(reached({ seenMs: S, feedMs: null, slot: L }, S + 9_000, Infinity), S);
});

test("a feed on time: judged at exactly 30 s on its clock; until then, one wait for the rest", () => {
  const on = (now: number) => L - 1 + Math.floor((now - S) / 400);             // ~400 ms a slot, no lag: at the launch's slot within 400 ms
  assert.deepEqual(judgeWhen({ seenMs: S, feedMs: S + 300, slot: L }, S + 10_000, on(S + 10_000), O), { wait: 20_300 });
  assert.deepEqual(judgeWhen({ seenMs: S, feedMs: S + 300, slot: L }, S + 30_300, on(S + 30_300), O), { now: true });
  assert.deepEqual(schedule(S + 300, on), { judged: S + 30_300, feedMs: S + 300 });
});

test("the clock alone isn't enough: 30 s after the launch arrived, a feed still short of its first 60 slots waits", () => {
  assert.deepEqual(judgeWhen({ seenMs: S, feedMs: G, slot: L }, G + 30_000, L + 59, O), { wait: 1000 });
  assert.deepEqual(judgeWhen({ seenMs: S, feedMs: G, slot: L }, G + 30_000, L + 60, O), { now: true });
});

test("no trade feed (feedSlot Infinity): judged at 30 s on the first sighting, as before", () => {
  assert.deepEqual(schedule(null, () => Infinity), { judged: S + 30_000, feedMs: S });
});

test("a stream that stops: a gap after maxWait, never a verdict on an empty window", () => {
  assert.deepEqual(schedule(null, () => L - 700), { gaveUp: S + 600_000 });
  assert.deepEqual(schedule(S + 500, () => L + 5), { gaveUp: S + 600_000 });   // reached the launch, then froze short of its window
});

// Two restarts read from the 12-13 backup (launches and verdicts; its trades table isn't kept, so the stream's own
// first and last slots stand in as its launch copies' slots, as said where used).
// 12-08 16:52 UTC, after a crash: the old stream's last launch copy was slot 479065024 (16:49:03.953). The new process's
// first launch, CnAFt9FX (slot 479066001, 16:52:32.775), came from Helius alone, yet the new stream delivered 28 of
// its buyers: it joined during or after that slot. Judged at +30.1 s: "dead, mc $1,727, 28 buyers". Its next launch,
// HoscJCMk (479066010), came with the stream's copy.
const OLD_08 = 479065024, CNAF = 479066001, CNAF_SEEN = Date.UTC(2026, 11, 8, 16, 52, 32, 775), HOSC = 479066010;
// 12-11 06:44:48 UTC: the old stream's last launch copy 480106107 (5RThoEdT), the new one's first 480106222
// (AjRYEryY, its own copy). Between them 4TtQxZPy (480106037) waited unjudged and 2EtWq8BD (480106123) came from
// Helius alone; the restarted process judged 2EtWq8BD "dead, 1 buyer" at +30.0 s.
const OLD_11 = 480106107, NEW_11 = 480106222, LONE = 480106123, WAITING = 480106037, NEXT_11 = 480106239;

test("12-08 restart: the new stream's first slot alone made CnAFt9FX look reached", () => {
  const at = CNAF_SEEN + 2_000;
  assert.equal(reached({ seenMs: CNAF_SEEN, feedMs: null, slot: CNAF }, at, 0), null);       // no slot yet
  assert.equal(reached({ seenMs: CNAF_SEEN, feedMs: null, slot: CNAF }, at, CNAF), at);      // its own slot, in part
});

test("a start at the tip: the slots since the last saved trade and its own first slot are a hole", () => {
  const f = feedSlots();
  f.subscribe(null, OLD_08);                                         // process start: max 0, the last saved slot
  assert.deepEqual(f.delivered(CNAF), { lo: OLD_08 + 1, hi: CNAF, why: "tip" });   // the earliest it can have joined
  assert.equal(f.max, CNAF);
  assert.ok(holed(CNAF, f.holes));                                   // CnAFt9FX: its create was in the part it missed
  assert.ok(!holed(HOSC, f.holes));                                  // HoscJCMk: after it, whole
  assert.equal(f.delivered(HOSC), null);                             // one hole per subscription
  // a refused replay in a running process: the same jump from its own max
  const g = feedSlots();
  g.delivered(OLD_11);
  g.subscribe(null, 0);
  assert.deepEqual(g.delivered(NEW_11), { lo: OLD_11 + 1, hi: NEW_11, why: "tip" });
  assert.ok(holed(LONE, g.holes));                                   // 2EtWq8BD: inside it
  assert.ok(holed(WAITING, g.holes));                                // 4TtQxZPy: its first 60 slots were in, its 30 s weren't
  assert.ok(holed(NEW_11, g.holes));                                 // AjRYEryY: in the first slot (taken whole, to be safe)
  assert.ok(!holed(NEXT_11, g.holes));                               // 6Ws59wf2, the next launch: whole
});

test("no hole: a replay from where it stopped, a provider tip behind ours; the same slot again is one", () => {
  const f = feedSlots();
  f.delivered(OLD_11);
  f.subscribe(OLD_11 - 2); assert.equal(f.delivered(OLD_11 - 2), null);       // a replay delivers its first slot whole
  f.subscribe(OLD_11 - 2); assert.equal(f.delivered(OLD_11 + 1), null);       // at most fromSlot + 3 (lastSlot + 1)
  assert.equal(f.max, OLD_11 + 1);
  f.subscribe(null); assert.equal(f.delivered(OLD_11 - 5), null);            // tip behind ours: re-delivered slots only
  assert.equal(f.max, OLD_11 + 1);                                            // max never steps back
  assert.deepEqual(f.holes, []);
  f.subscribe(null); assert.deepEqual(f.delivered(OLD_11 + 1), { lo: OLD_11 + 1, hi: OLD_11 + 1, why: "tip" });   // joined its last slot again, part way
});

test("a replay that starts later than asked is a hole", () => {
  const f = feedSlots();
  f.delivered(OLD_11);
  f.subscribe(OLD_11 - 2);
  assert.deepEqual(f.delivered(NEW_11), { lo: OLD_11 - 2, hi: NEW_11 - 1, why: "replay" });
  assert.ok(holed(LONE, f.holes) && !holed(NEW_11, f.holes));       // a replay's first slot is whole
  const g = feedSlots();
  g.subscribe(100); assert.equal(g.delivered(103), null);
  g.subscribe(100); assert.deepEqual(g.delivered(104), { lo: 100, hi: 103, why: "replay" });
});

test("the hole list keeps the newest `keep`", () => {
  const f = feedSlots({ keep: 2, tolerance: 3 });
  for (const b of [100, 200, 300]) { f.delivered(b); f.subscribe(null); f.delivered(b + 10); }
  assert.deepEqual(f.holes.map((h) => h.lo), [201, 301]);
});

test("judgeWhen: a hole in a coin's trades is no verdict, asked before anything else", () => {
  const f = feedSlots();
  f.delivered(OLD_11); f.subscribe(null); f.delivered(NEW_11);
  const s = { seenMs: S, feedMs: S, slot: WAITING };
  assert.deepEqual(judgeWhen(s, S + 30_000, NEW_11, O), { now: true });              // fed and 30 s old: judged without holes
  assert.deepEqual(judgeWhen(s, S + 30_000, NEW_11, O, f.holes), { skipped: true });
  assert.deepEqual(judgeWhen({ ...s, slot: NEXT_11 }, S + 30_000, NEXT_11 + 60, O, f.holes), { now: true });
  assert.deepEqual(judgeWhen({ ...s, feedMs: null }, S + 600_000, 0, O, f.holes), { skipped: true });   // before giving up
});

test("reconcile: a stream running late isn't a stream that missed the launch", () => {
  const R = { grace: 30_000, maxWait: 600_000, pastSlots: 10 };
  const h = { helius: S, slot: L };
  // the 10 s loop at +40 s, +50 s … +70 s: the old rule logged JEMO helius_only here
  for (const t of [40, 50, 60, 70]) assert.equal(reconcile(h, S + t * 1000, feedAt(S + t * 1000), R), "wait", `+${t}s`);
  assert.equal(reconcile({ ...h, grpc: G }, S + 80_000, feedAt(S + 80_000), R), "both");
  assert.equal(reconcile(h, S + 80_000, L + 10, R), "helius_only");             // past its slot without it: missed
  assert.equal(reconcile(h, S + 600_000, L - 5_000, R), "helius_only");         // or behind for maxWait
  assert.equal(reconcile(h, S + 29_999, L + 500, R), "wait");                   // grace first, as before
  assert.equal(reconcile({ grpc: S, slot: L }, S + 30_000, L + 75, R), "grpc_only");
});
