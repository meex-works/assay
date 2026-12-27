// stay_pure_for (src/stay.ts): the verdict at 0:30 stands, but a coin is posted only if its checklist still holds after
// the wait. The wait's watch (src/tape.ts) can stop it (the dev sold, a late bundle, dead); so can the checklist run again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stayPure, type Watched } from "../src/stay.ts";
import type { Verdict } from "../src/pure.ts";

const verdict = (o: Partial<Verdict> = {}): Verdict => ({ pure: true, alive: true, checks: [{ check: "dev_buy", result: "pass", fact: "No dev buy." }], clusters: [], facts: [], independent: 12, ...o });
const watch = (o: Partial<Watched> = {}): Watched => ({ pure: true, dead: false, brokeReason: null, checking: false, ...o });
const slept: number[] = [];
const sleep = async (ms: number) => { slept.push(ms); };

test("still pure after the wait: posted, with the verdict as of the post", async () => {
  slept.length = 0;
  const fresh = verdict({ facts: ["Website linked."] });
  const s = await stayPure({ stayFor: 30_000, watch: watch(), recheck: async () => fresh, sleep });
  assert.deepEqual(s, { ok: true, verdict: fresh });
  assert.deepEqual(slept, [30_000]);
});

test("the watch broke in the wait (the dev sold): not posted, its reason kept; the checklist isn't run again", async () => {
  let rechecked = false;
  const s = await stayPure({ stayFor: 30_000, watch: watch({ pure: false, brokeReason: "Dev sold their whole buy." }), recheck: async () => { rechecked = true; return verdict(); }, sleep });
  assert.deepEqual(s, { ok: false, reason: "Dev sold their whole buy." });
  assert.equal(rechecked, false);
});

test("dead in the wait: not posted", async () => {
  assert.deepEqual(await stayPure({ stayFor: 30_000, watch: watch({ pure: false, dead: true }), recheck: async () => verdict(), sleep }), { ok: false, reason: "dead" });
  assert.deepEqual(await stayPure({ stayFor: 30_000, watch: null, recheck: async () => ({ dead: "market cap about $2100" }), sleep }), { ok: false, reason: "market cap about $2100" });
});

test("the checklist run again fails (a first buyer's bundle bought more): not posted, the failing fact is the reason", async () => {
  const failing = verdict({ pure: false, checks: [{ check: "dev_buy", result: "pass", fact: "No dev buy." }, { check: "no_bundle", result: "fail", fact: "3 wallets funded by one wallet bought 12% of supply." }] });
  assert.deepEqual(await stayPure({ stayFor: 30_000, watch: watch(), recheck: async () => failing, sleep }), { ok: false, reason: "3 wallets funded by one wallet bought 12% of supply." });
  assert.deepEqual(await stayPure({ stayFor: 30_000, watch: watch(), recheck: async () => verdict({ alive: false }), sleep }), { ok: false, reason: "no longer alive" });
});

test("with the watch off (feeds or watch disabled), the recheck alone decides", async () => {
  assert.equal((await stayPure({ stayFor: 30_000, watch: null, recheck: async () => verdict(), sleep })).ok, true);
});

test("a late-bundle lookup still running at the end of the wait is waited for (up to 5 s), and its break counts", async () => {
  slept.length = 0;
  const w = watch({ checking: true });
  const s = await stayPure({ stayFor: 30_000, watch: w, recheck: async () => verdict(), sleep: async (ms) => {
    slept.push(ms);
    if (slept.length === 4) Object.assign(w, { checking: false, pure: false, brokeReason: "Late bundle: 4 wallets funded together bought 15% of supply." });
  } });
  assert.deepEqual(s, { ok: false, reason: "Late bundle: 4 wallets funded together bought 15% of supply." });
  assert.deepEqual(slept, [30_000, 100, 100, 100]);
});

test("a lookup that never answers holds the post at most 5 s", async () => {
  slept.length = 0;
  const s = await stayPure({ stayFor: 30_000, watch: watch({ checking: true }), recheck: async () => verdict(), sleep });
  assert.equal(s.ok, true);
  assert.equal(slept.slice(1).reduce((a, b) => a + b, 0), 5_000);
});

test("the watch breaks while the checklist runs again: not posted", async () => {
  const w = watch();
  const s = await stayPure({ stayFor: 30_000, watch: w, recheck: async () => { Object.assign(w, { pure: false, brokeReason: "Dev sold 60% of their buy." }); return verdict(); }, sleep });
  assert.deepEqual(s, { ok: false, reason: "Dev sold 60% of their buy." });
});

test("the lens asks for 30 s", async () => {
  const { cfg } = await import("../src/config.ts");
  assert.equal(cfg.stayPureFor, 30_000);
  assert.equal(cfg.minAge, 30_000);
});
