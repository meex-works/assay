// When a coin is judged (src/clock.ts), on JEMO's real timeline (12-13, read from the box's launches table). Helius saw
// JEMO at +0 s; the gRPC stream, still draining the backlog of an hourly prune stall, delivered its launch at +77.0 s,
// and its first 90 slots of trades (189 trades, 91 buyers) by +84 s. Judged at +30 s on Helius's clock, it read
// "dead, 0 buyers" and filled its curve.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAIN, chainClock, clockOf, feedSlots, holed, judgeWhen, reached, reconcile, fedThrough, txOnce, verdictUpTo, windowEnd, type JudgeOpts } from "../src/clock.ts";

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

// Helius's launches on 12-11 from 06:43:30 UTC, read from the 12-13 backup: [ms after 06:43:30.000, slots after
// 480105851]. The first is Attrq46N (Helius at .223, the stream's copy of the launch at .244); slots ran ~215 ms.
const T0 = Date.UTC(2026, 11, 11, 6, 43, 30), B = 480105851;
const HELIUS: [number, number][] = [[223, 0], [1515, 6], [2852, 13], [3446, 16], [12224, 56], [12397, 57], [17436, 81],
  [21139, 99], [21983, 102], [23367, 108], [24370, 112], [24436, 113], [26967, 124], [30590, 142], [32061, 148], [34039, 157]];
const C = { ...CHAIN, rateMs: 10_000, rateSlots: 20 };   // the sample spans 34 s; the engine waits for 60 s of sightings
/** A chain clock fed `pts` ([ms after base, slots after slot0]) as the engine had them at `now`, each `late` ms late. */
const clockOf2 = (pts: [number, number][], base: number, slot0: number, now = Infinity, late = 0, o = C) => {
  const c = chainClock(o); for (const [ms, d] of pts) if (base + ms + late <= now) c.saw(slot0 + d, base + ms + late); return c;
};
const chainOf = (now = Infinity) => clockOf2(HELIUS, T0, B, now);
const ATTR = { seenMs: T0 + 223, feedMs: T0 + 244, slot: B };

test("chainClock: the chain's slot at a time, through the most on-time sighting near it", () => {
  const c = chainOf();
  assert.equal(c.at(T0 + 222), null);
  // a sighting's time is when it reached us: the one at 3,446 (slot 16), at the 215.4 ms a slot of the sightings kept,
  // puts the chain a slot past Attrq46N's own sighting at .223
  assert.equal(c.at(T0 + 223), B + 1);
  assert.equal(c.at(T0 + 30_223), B + 141);   // Attrq46N + 30 s: 124 at 26,967 and 142 at 30,590; 60 was the rule
  assert.equal(c.at(T0 + 30_590), B + 142);
  assert.equal(c.at(T0 + 64_039), B + 296);   // 30 s past the newest (34,039): 139 slots on at the rate
  assert.equal(c.at(T0 + 64_040), null);      // further: Helius down
  c.saw(B + 150, T0 + 40_000);                // an older slot shown late: ignored
  c.saw(B + 170, T0 + 33_000);                // a time before the newest: ignored
  assert.equal(c.at(T0 + 41_000), B + 191);
  assert.equal(c.at(T0 + 33_500), B + 156);
  const k = clockOf2(HELIUS, T0, B, Infinity, 0, { ...C, keepMs: 10_000 });   // keeps 10 s before the newest: from 24,370
  assert.equal(k.at(T0 + 24_369), null);
  const one = chainClock(C); one.saw(1000, 5000); one.saw(1005, 5000);   // one read, one ms: no rate, never Infinity
  assert.equal(one.at(5000), 1005);
  assert.equal(one.at(20_000), 1005);
});

test("the engine's options on the 12-11 sample: 34 s of sightings is short of a rate, so the sightings alone", () => {
  const c = clockOf2(HELIUS, T0, B, Infinity, 0, CHAIN);
  assert.equal(c.at(T0 + 30_223), B + 140);   // between 124 at 26,967 and 142 at 30,590
  assert.equal(c.timeOf(B + 3), T0 + 869);    // half way from 6 slots in 1,292 ms
  assert.equal(c.at(T0 + 64_039), B + 157);   // past the newest: its slot, never a guess further
});

test("chainClock: a sighting drops every earlier one it proves late, not only the last", () => {
  // slot 1000 at 0 on time; 1050 and 1060 shown ~9 s late, 10 slots apart in 2.1 s (consistent with each other);
  // then 1110 at 23 s, on time: 50 and 60 slots in 0.9 s and 3 s, under 100 ms a slot, so both earlier ones were late
  const c = chainClock(CHAIN);
  c.saw(1000, 0); c.saw(1050, 20_000); c.saw(1060, 22_140); c.saw(1110, 23_000);
  assert.equal(c.timeOf(1055), 11_500);   // between 1000 and 1110 alone (no rate yet: 23 s of sightings)
});

test("chainClock: when the chain reached a slot", () => {
  const c = chainOf(), t = (d: number) => Math.round(c.timeOf(B + d)! - T0);
  assert.equal(t(0), -184);                   // 407 ms before Attrq46N's own sighting, by the same rate
  assert.equal(t(3), 462);
  assert.equal(t(-200), -42_855);             // before the oldest: the rate back from it
  assert.equal(t(158), 33_847);               // just past the newest: the sightings near it
  assert.equal(t(400), 86_378);               // far past it: the rate on from the newest
  const one = chainClock(C); one.saw(B + 10, T0 + 20_000);   // no rate yet (a start)
  assert.equal(one.timeOf(B + 10), T0 + 20_000);
  assert.equal(one.timeOf(B), -Infinity);     // earlier than anything kept
  assert.equal(one.timeOf(B + 11), null);
});

test("a stream that pauses part way through a coin's first 30 s: judged once it has the chain's 30 s, not 60 slots", () => {
  const at30 = ATTR.feedMs + 30_000, later = at30 + 16_000;
  // the stream delivered Attrq46N and its next 70 slots (~15 s), then went quiet: the old rule judged it here
  assert.deepEqual(judgeWhen(ATTR, at30, B + 70, O), { now: true });
  assert.deepEqual(judgeWhen(ATTR, at30, B + 70, O, [], chainOf(at30)), { wait: 1000 });
  assert.deepEqual(judgeWhen(ATTR, at30, B + 138, O, [], chainOf(at30)), { wait: 1000 });
  assert.deepEqual(judgeWhen(ATTR, at30, B + 139, O, [], chainOf(at30)), { now: true });
  assert.deepEqual(judgeWhen(ATTR, later, B + 138, O, [], chainOf(later)), { wait: 1000 });   // the same target later
  assert.deepEqual(judgeWhen(ATTR, later, B + 139, O, [], chainOf(later)), { now: true });
  assert.deepEqual(judgeWhen(ATTR, ATTR.seenMs + 600_000, B + 70, O, [], chainOf()), { giveUp: true });   // never: a gap
});

test("a stall in our own thread: the Helius sightings it held, stamped when it ended, don't pull the target down", () => {
  // the same sightings, those from 12.5 s to 30 s held to 30,000 (as a stall holds every message, the stream's too)
  const st = chainClock(C); let k = 0;
  for (const [ms, d] of HELIUS) st.saw(B + d, ms > 12_500 && ms < 30_000 ? T0 + 30_000 + k++ : T0 + ms);
  assert.deepEqual(judgeWhen(ATTR, T0 + 30_244, B + 138, O, [], st), { wait: 1000 });
  assert.deepEqual(judgeWhen(ATTR, T0 + 30_244, B + 139, O, [], st), { now: true });   // as without the stall
  assert.equal(st.timeOf(B + 108)! - T0 < 23_367, true);   // held to 30,003, read back from the sightings around it
});

// Not seen: a stall in our own thread over 60 s. Built on the measured slot time: slot k at k × 214 ms, a launch every
// 2 s, each shown by Helius 150 ms late; from 300 s the thread stalls 90 s and every sighting in it is stamped 390 s.
const SLOT = 214, STALL = 300_000, HELD = 90_000;
const stalled = (now: number) => {
  const c = chainClock(CHAIN);
  for (let t = 0; t < 900_000; t += 2000) {
    const slot = Math.floor(t / SLOT), ms = slot * SLOT + 150, at = ms >= STALL && ms < STALL + HELD ? STALL + HELD : ms;
    if (at <= now) c.saw(slot, at);
  }
  return c;
};

test("a stall over 60 s: a held burst keeps only its last sighting, and the chain's 30 s is 140 slots throughout", () => {
  for (const off of [1000, 10_000, 31_000, 60_000, 89_000]) {   // launched this far into the stall, seen when it ended
    const slot = Math.floor((STALL + off) / SLOT), s = { seenMs: STALL + HELD, feedMs: STALL + HELD, slot }, now = s.seenMs + 30_000;
    assert.deepEqual(judgeWhen(s, now, slot + 139, O, [], stalled(now)), { wait: 1000 }, `+${off}`);
    assert.deepEqual(judgeWhen(s, now, slot + 140, O, [], stalled(now)), { now: true }, `+${off}`);
  }
  const c = stalled(Infinity), launch = Math.floor((STALL + 31_000) / SLOT);
  assert.ok(Math.abs(c.timeOf(launch)! - launch * SLOT) < 400);   // held to 390 s, read back to ~331 s
});

test("a stream on time is judged at about 30 s; with Helius down the 60-slot floor is all there is", () => {
  const at30 = ATTR.feedMs + 30_000;
  // the stream's own launches (its trades aren't kept that far back): 124 at 26,930, 142 at 30,548
  assert.deepEqual(judgeWhen(ATTR, at30, B + 124, O, [], chainOf(at30)), { wait: 1000 });
  assert.deepEqual(judgeWhen(ATTR, T0 + 30_548, B + 142, O, [], chainOf(T0 + 30_548)), { now: true });
  assert.deepEqual(judgeWhen(ATTR, ATTR.feedMs + 29_000, B + 200, O, [], chainOf()), { wait: 1000 });   // the clock still rules
  assert.deepEqual(judgeWhen(ATTR, at30, B + 59, O, [], chainClock(C)), { wait: 1000 });
  assert.deepEqual(judgeWhen(ATTR, at30, B + 60, O, [], chainClock(C)), { now: true });
  // Helius quiet since 34,039 (B + 157): a coin first seen at +60 s isn't held to a slot guessed 56 s past the newest
  const late = { seenMs: T0 + 60_000, feedMs: T0 + 60_000, slot: B + 300 };
  assert.deepEqual(judgeWhen(late, T0 + 90_000, B + 359, O, [], chainOf()), { wait: 1000 });
  assert.deepEqual(judgeWhen(late, T0 + 90_000, B + 360, O, [], chainOf()), { now: true });
});

test("a Helius running late: the coin's window is read on Helius's clock at both ends, so it stays 30 s", () => {
  // 54Aoxeh7 (slot +56): the stream's copy at 12,129, Helius's 95 ms later. Then the same with every Helius sighting
  // 5 s late (not seen; the case the anchor is for): the target doesn't move.
  const c = { seenMs: T0 + 12_129, feedMs: T0 + 12_129, slot: B + 56 }, at30 = c.feedMs + 30_000;
  for (const late of [0, 5000]) {
    const k = clockOf2(HELIUS, T0, B, at30, late);
    assert.deepEqual(judgeWhen(c, at30, B + 194, O, [], k), { wait: 1000 }, `${late}`);
    assert.deepEqual(judgeWhen(c, at30, B + 195, O, [], k), { now: true }, `${late}`);
  }
});

// 4P95cUk4 on 12-09: only the stream saw it, 232 s after the chain did (slot 479565205, first seen 22:34:23.793 UTC).
// Helius's launches near its slot then and near its first 30 s: [ms after it was first seen, slots after its slot].
const P = 479565205, PS = 1796855663793;
const P_HELIUS: [number, number][] = [[-234711, -11], [-232338, 1], [-230096, 12], [-228575, 20], [-228009, 22],
  [-226698, 28], [-226244, 30], [-221977, 49], [-221951, 50], [-221088, 53], [-218513, 64], [-217261, 70], [-217142, 71],
  [-216682, 73], [-216599, 74], [-215649, 78], [-214847, 82], [-211419, 97], [-210121, 103], [-210024, 104], [-207545, 117],
  [-206666, 120], [-205863, 124], [-204607, 130], [-203829, 134], [-202485, 139], [-198830, 157], [-198329, 159],
  [-196326, 169], [-194529, 177], [-193614, 182], [-192881, 185], [24065, 1204], [24957, 1207], [26627, 1215], [27000, 1217],
  [28607, 1225], [29394, 1229]];
// and every Helius launch from 976 ms before it was first seen: a clock that started then (a restart)
const P_SINCE: [number, number][] = [[-976, 1084], [-128, 1088], [1376, 1095], [1979, 1098], [2251, 1100], [3418, 1104],
  [3699, 1107], [4364, 1110], [5309, 1115], [6203, 1119], [6529, 1121], [11075, 1143], [11667, 1145], [13493, 1154],
  [19075, 1180], [20015, 1185], [20676, 1188], [20871, 1189], [21209, 1190], [21525, 1192], [22198, 1194], [22894, 1198],
  [23447, 1200], [24065, 1204], [24957, 1207], [26627, 1215], [27000, 1217], [28607, 1225], [29394, 1229]];
const P4 = { seenMs: PS, feedMs: PS, slot: P };

test("a coin only a lagging stream saw: its 30 s run from when the chain reached its slot, not from when we saw it", () => {
  const c = clockOf2(P_HELIUS, PS, P, PS + 30_000), at30 = PS + 30_000;
  assert.equal(c.at(at30), P + 1231);           // 30 s after we saw it: the slots of the 4 min after its window
  assert.equal(Math.round((c.timeOf(P)! - PS) / 1000), -233);
  assert.deepEqual(judgeWhen(P4, at30, P + 139, O, [], c), { wait: 1000 });
  assert.deepEqual(judgeWhen(P4, at30, P + 140, O, [], c), { now: true });   // the chain's 30 s after its slot
});

test("a coin from before the clock's oldest sighting (a restart, Helius back from an outage): the 60-slot floor", () => {
  const at30 = PS + 30_000;
  for (const c of [clockOf2(P_SINCE, PS, P, PS + 5000), clockOf2(P_SINCE, PS, P, at30)]) {   // no rate yet; a rate
    assert.deepEqual(judgeWhen(P4, at30, P + 59, O, [], c), { wait: 1000 });
    assert.deepEqual(judgeWhen(P4, at30, P + 60, O, [], c), { now: true });
  }
});

test("windowEnd: the slot judgeWhen waits for, which the verdict counts up to; null with nothing to time the coin by", () => {
  const at30 = ATTR.feedMs + 30_000;
  assert.equal(windowEnd(B, 30_000, chainOf(at30)), B + 139);                 // the paused stream: judged at B + 139
  assert.equal(windowEnd(B + 56, 30_000, clockOf2(HELIUS, T0, B, T0 + 42_129, 5000)), B + 195);   // 54Aoxeh7, Helius 5 s late
  assert.equal(windowEnd(P, 30_000, clockOf2(P_HELIUS, PS, P, PS + 30_000)), P + 140);     // seen 233 s after the chain
  assert.equal(windowEnd(P, 30_000, clockOf2(P_SINCE, PS, P, PS + 5000)), null);           // before the oldest, no rate
  assert.equal(windowEnd(B, 30_000, chainClock(C)), null);                    // Helius down
});

test("verdictUpTo: the slot before the window's end, never inside the 60-slot floor", () => {
  assert.equal(verdictUpTo(B, O, chainOf(ATTR.feedMs + 30_000)), B + 138);
  assert.equal(verdictUpTo(P, O, clockOf2(P_SINCE, PS, P, PS + 5000)), null);
  const slow = chainClock(C);   // not seen: slots a second long, so 30 s is 30 slots, inside the floor
  for (let t = 0; t <= 40; t++) slow.saw(t, t * 1000);
  assert.equal(windowEnd(10, 30_000, slow), 40);
  assert.equal(verdictUpTo(10, O, slow), 69);
  // always the slot before the one judgeWhen waits for
  for (const [slot, k] of [[B, chainOf(ATTR.feedMs + 30_000)], [P, clockOf2(P_HELIUS, PS, P, PS + 30_000)], [10, slow]] as const) {
    assert.equal(verdictUpTo(slot, O, k), fedThrough(slot, O, k) - 1);
    const s = { seenMs: 0, feedMs: 0, slot }, now = 1e15;   // the coin's clock long past: only the feed decides
    assert.deepEqual(judgeWhen(s, now, fedThrough(slot, O, k) - 1, O, [], k), { giveUp: true });
    assert.deepEqual(judgeWhen(s, now, fedThrough(slot, O, k), O, [], k), { now: true });
  }
});

test("txOnce: a replay's transactions and a fork's copy count once; the newest `keep` slots are remembered", () => {
  const t = txOnce(4);
  assert.equal(t.first(100, "a"), true);
  assert.equal(t.first(100, "b"), true);
  assert.equal(t.first(101, "c"), true);
  assert.equal(t.first(100, "a"), false);   // the reconnect's replay from two slots back
  assert.equal(t.first(101, "c"), false);
  assert.equal(t.first(102, "a"), false);   // the same transaction in another fork's slot
  assert.equal(t.first(104, "d"), true);
  assert.equal(t.first(100, "b"), false);   // 100 is still within 4 of 104
  assert.equal(t.first(105, "e"), true);    // 100 drops out
  assert.equal(t.first(100, "b"), true);    // too old to tell: it passes, as before
  assert.equal(t.first(101, "c"), false);
  for (let k = 0; k < 10_000; k++) t.first(200 + Math.floor(k / 50), `x${k}`);
  assert.ok(t.size <= 5 * 50, `${t.size}`);  // bounded by the slots kept, however long it runs
  const d = txOnce();   // the engine's: 200 slots, past a blockhash's 150 blocks
  d.first(1000, "z"); d.first(1200, "y");
  assert.equal(d.first(1000, "z"), false);
  d.first(1201, "w");
  assert.equal(d.first(1000, "z"), true);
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
