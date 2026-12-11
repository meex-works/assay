// The coin page's two additions: "first seen" (src/copies.ts) and how the coin ended (src/outcome.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { copies } from "../src/copies.ts";
import { curveOf, outcomes, parseCurve } from "../src/outcome.ts";
import { PUMP } from "../src/pump.ts";
import { PublicKey } from "@solana/web3.js";

const DAY = 86_400_000, D0 = Date.UTC(2026, 10, 4);
const row = (mint: string, day: number, creator: string | null, h = 6) => ({ mint, symbol: "TOAD", name: "The Toad Cat", seen_ms: D0 + day * DAY + h * 3_600_000, creator });

test("first seen: the earliest launch, every day from the first to the last (zeros kept), distinct creators", () => {
  const rows = [row("c", 3, "w2"), row("a", 0, "w1"), row("b", 0, "w1", 20), row("d", 3, null)];   // out of order on purpose
  const c = copies(rows, "c")!;
  assert.equal(c.first.mint, "a");
  assert.equal(c.isFirst, false);
  assert.equal(c.launches, 4);
  assert.equal(c.creators, 2);   // an unknown creator isn't counted as one
  assert.deepEqual(c.perDay, [[D0, 2], [D0 + DAY, 0], [D0 + 2 * DAY, 0], [D0 + 3 * DAY, 2]]);
  assert.equal(copies([row("a", 0, "w1")], "a")!.isFirst, true);
  assert.equal(copies([], "a"), null);
});

const MINT = "ij7fbJicMccTGoPPohHMHdfU8AXQbwuLeC1T9LPpump";
const curve = (complete: number, owner = PUMP, disc = [23, 183, 248, 55, 96, 216, 172, 96]) => {
  const d = Buffer.alloc(49); Buffer.from(disc).copy(d); d[48] = complete;
  return { owner, data: [d.toString("base64"), "base64"] as [string, string] };
};

test("the curve's complete flag is the outcome; anything that isn't a pump curve is an error, not 'open'", () => {
  assert.equal(parseCurve(curve(1)), "graduated");
  assert.equal(parseCurve(curve(0)), "open");
  assert.equal(parseCurve(null), "missing");
  assert.throws(() => parseCurve(curve(1, "11111111111111111111111111111111")));
  assert.throws(() => parseCurve(curve(1, PUMP, [0, 0, 0, 0, 0, 0, 0, 0])));
});

test("outcomes: graduation kept for good, open read again after ten minutes, rationed, an RPC error keeps the last answer", async () => {
  let t = 1_000_000, calls = 0, answer: any = curve(0), fail = false;
  const asked: string[] = [];
  const read = async (_m: string, p: any[]) => { calls++; asked.push(p[0]); if (fail) throw new Error("down"); return { value: answer }; };
  const of = outcomes(read, () => t);
  assert.deepEqual(await of(MINT), { state: "open", readMs: t });
  assert.equal(asked[0], curveOf(MINT));
  t += 9 * 60_000; await of(MINT); assert.equal(calls, 1);              // open, still fresh
  t += 2 * 60_000; answer = curve(1);
  assert.equal((await of(MINT)).state, "graduated"); assert.equal(calls, 2);
  t += 365 * DAY; await of(MINT); assert.equal(calls, 2);               // final
  // the ration: a burst of new mints gets a few reads, then "unread" until it refills
  const burst = await Promise.all(Array.from({ length: 10 }, (_, i) => of(new PublicKey(Buffer.alloc(32, i + 1)).toBase58())));
  assert.ok(burst.filter((o) => o.state === "unread").length >= 5, JSON.stringify(burst));
  t += 2000;
  fail = true;
  assert.deepEqual(await of("So11111111111111111111111111111111111111112"), { state: "unread", readMs: null });
});

test("outcomes: a missing curve is read again after a minute; a slow read answers stale, then lands in the cache", async () => {
  let t = 5_000_000, calls = 0, answer: any = null, slow = 0;
  const read = async () => { calls++; if (slow) await new Promise((r) => setTimeout(r, slow)); return { value: answer }; };
  const of = outcomes(read, () => t, 50);
  assert.equal((await of(MINT)).state, "missing");
  t += 30_000; await of(MINT); assert.equal(calls, 1);                   // missing, still fresh
  t += 31_000; answer = curve(0);
  assert.equal((await of(MINT)).state, "open"); assert.equal(calls, 2);
  t += 11 * 60_000; answer = curve(1); slow = 200;
  const [a, b] = await Promise.all([of(MINT), of(MINT)]);
  assert.equal(a.state, "open"); assert.equal(b.state, "open");          // the page didn't wait for the slow read
  assert.equal(calls, 3);                                                // one read for both requests
  await new Promise((r) => setTimeout(r, 250));
  assert.equal((await of(MINT)).state, "graduated"); assert.equal(calls, 3);
});
