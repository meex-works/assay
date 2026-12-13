// When a coin is judged (src/clock.ts), on JEMO's real timeline (12-13, read from the box's launches table). Helius saw
// JEMO at +0 s; the gRPC stream, still draining the backlog of an hourly prune stall, delivered its launch at +77.0 s,
// and its first 90 slots of trades (189 trades, 91 buyers) by +84 s. Judged at +30 s on Helius's clock, it read
// "dead, 0 buyers" and filled its curve.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clockOf, judgeWhen, reached, reconcile, type JudgeOpts } from "../src/clock.ts";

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
