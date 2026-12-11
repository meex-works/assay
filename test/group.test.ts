// Posted against held back is picked by the mint's hash (src/group.ts), as src/run.ts picks it, never by the post's
// state: before 12-11 the site called every unsent coin "held back" and left out held-back coins that were also capped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isControl, kindOf } from "../src/group.ts";

const SHARE = 0.2;
// mints whose hash falls on either side of the line, found rather than hard-coded
const mints = Array.from({ length: 200 }, (_, i) => `Mint${String(i).padStart(40, "x")}`.slice(0, 44));
const held = mints.find((m) => createHash("sha256").update(m).digest()[0] < 256 * SHARE)!;
const free = mints.find((m) => createHash("sha256").update(m).digest()[0] >= 256 * SHARE)!;

test("the hash decides, whatever the state says", () => {
  assert.equal(isControl(held, SHARE), true);
  assert.equal(isControl(free, SHARE), false);
  for (const state of ["control", "capped", "broken", "dead"]) assert.equal(kindOf({ mint: held, channel_msg: null, state }, SHARE), "control", state);
  for (const state of ["pure", "broken", "dead"]) assert.equal(kindOf({ mint: free, channel_msg: 812, state }, SHARE), "posted", state);
  assert.equal(kindOf({ mint: free, channel_msg: null, state: "capped" }, SHARE), "capped");
  for (const state of ["unposted", "broken", "dead"]) assert.equal(kindOf({ mint: free, channel_msg: null, state }, SHARE), "unposted", state);
});

test("about the configured share of mints is held back", () => {
  const n = Array.from({ length: 5000 }, (_, i) => isControl(`m${i}`, SHARE)).filter(Boolean).length;
  assert.ok(Math.abs(n / 5000 - SHARE) < 0.03, `${n} of 5000`);
});
