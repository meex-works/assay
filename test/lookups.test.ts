// The funding/hub lookups after the 12-03 heap crashes: one load at a time per key, failures remembered briefly, and
// nothing kept once a lookup settles (SQLite holds the answers).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Lookups } from "../src/lookups.ts";

test("callers that arrive while a lookup runs share it; nothing is kept once it settles", async () => {
  const l = new Lookups<number>(60_000);
  let loads = 0, release!: (v: number) => void;
  const load = () => { loads++; return new Promise<number>((r) => { release = r; }); };
  const a = l.get("w", load, () => -1), b = l.get("w", load, () => -1);
  await new Promise((r) => setImmediate(r));   // load starts on the next tick
  assert.equal(loads, 1);
  assert.deepEqual(l.size, { inflight: 1, failed: 0 });
  release(7);
  assert.deepEqual([await a, await b], [7, 7]);
  assert.deepEqual(l.size, { inflight: 0, failed: 0 }, "settled lookups leave memory");
  await l.get("w", async () => { loads++; return 8; }, () => -1);
  assert.equal(loads, 2, "the next call loads again (the caller reads SQLite first)");
});

test("a failure answers the fallback and is retried only after failMs", async () => {
  let now = 0, loads = 0;
  const l = new Lookups<string>(10_000, () => now);
  const fail = async () => { loads++; throw new Error("rpc down"); };
  assert.equal(await l.get("w", fail, () => "none"), "none");
  assert.deepEqual(l.size, { inflight: 0, failed: 1 });
  now = 9_999;
  assert.equal(await l.get("w", fail, () => "none"), "none");
  assert.equal(loads, 1, "no retry inside the window");
  now = 10_001;
  assert.equal(await l.get("w", async () => { loads++; return "ok"; }, () => "none"), "ok");
  assert.equal(loads, 2);
  assert.deepEqual(l.size, { inflight: 0, failed: 0 }, "a success clears the failure");
});

test("a load that throws synchronously is a failure, not a crash", async () => {
  const l = new Lookups<number>(1_000);
  assert.equal(await l.get("w", () => { throw new Error("boom"); }, () => 0), 0);
});

test("memory stays flat over many keys (the old memo kept every one)", async () => {
  const l = new Lookups<number>(60_000);
  for (let i = 0; i < 100_000; i++) await l.get(`w${i}`, async () => i, () => -1);
  assert.deepEqual(l.size, { inflight: 0, failed: 0 });
});

test("remembered failures are capped", async () => {
  let now = 0;
  const l = new Lookups<number>(60_000, () => now, 100);
  for (let i = 0; i < 250; i++) await l.get(`w${i}`, async () => { throw new Error("x"); }, () => 0);
  assert.ok(l.size.failed <= 100, `failed ${l.size.failed}`);
  now = 120_000;   // all expired: the next failure sweeps them
  await l.get("late", async () => { throw new Error("x"); }, () => 0);
  assert.equal(l.size.failed, 1);
});
