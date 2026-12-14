// A verdict's view of a coin (Coin.window, src/coin.ts): the trades of the chain's first min_age by slot, however late
// the feed delivered them, and none after. The case it's for: the stream reached a launch on time, then paused part way
// through its first 30 s (Attrq46N, 12-11, test/clock.test.ts); the buyers it delivered after the pause arrived over a
// minute after the coin's clock, and counting by arrival, the verdict missed them.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "assay-win-"));
process.env.ASSAY_STORE_PATH = join(dir, "assay.db");   // src/store.ts opens it at import
process.env.ASSAY_FUNDING = "false"; process.env.ASSAY_METADATA = "false";   // evaluate() without lookups over the network
// src/price.ts asks Jupiter for SOL at import: answered here, offline, at $100, so mc() is price × 10^8
const WSOL = "So11111111111111111111111111111111111111112";
globalThis.fetch = (async () => ({ json: async () => ({ [WSOL]: { usdPrice: 100, decimals: 9 } }) })) as unknown as typeof fetch;
const { Coin } = await import("../src/coin.ts");
const { db } = await import("../src/store.ts");
const { KNOWN, SOL_QUOTE } = await import("../src/pump.ts");
const { evaluate } = await import("../src/pure.ts");
await new Promise((r) => setTimeout(r, 0));   // the price lands
after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const T0 = Date.UTC(2026, 11, 11, 6, 43, 30), SLOT = 1000, M = 1_000_000n;
const AGENT = Object.keys(KNOWN)[0];
const launch = {
  sig: "launch", slot: SLOT, seenMs: T0, mint: "MINTpump", curve: "CURVE", creator: "DEV", signer: "DEV", name: "Test",
  symbol: "TEST", uri: "", quoteMint: SOL_QUOTE, mayhem: false, holderReward: false, cashback: false, creatorFeeBps: 0,
  depth: 0, tokenProgram: "", supply: 1_000_000_000n * M,
};
let n = 0;
const tr = (user: string, slot: number, ms: number, isBuy: boolean, tokens: bigint, price: number) =>
  ({ sig: `t${n++}`, slot, seenMs: T0 + ms, mint: launch.mint, user, isBuy, tokens, quote: tokens / 1000n, price, ixName: isBuy ? "buy" : "sell" });

// The chain's 30 s ends at slot 1140 (windowEnd), so the verdict counts slots up to 1139.
const UP_TO = 1139;
const TRADES = [
  tr("DEV", 1000, 0, true, 100_000_000n * M, 1),
  tr("A", 1010, 2_000, true, 10_000_000n * M, 2),
  tr("B", 1020, 4_000, true, 10_000_000n * M, 3),
  // the stream pauses; what follows reached us 90 s after the clock
  tr("C", 1050, 90_000, true, 10_000_000n * M, 4),
  tr(AGENT, 1060, 90_000, true, 5_000_000n * M, 5),
  tr("DEV", 1100, 90_000, false, 60_000_000n * M, 4.5),
  tr("D", 1139, 90_100, true, 10_000_000n * M, 6),     // the last slot inside
  tr("E", 1140, 90_100, true, 10_000_000n * M, 7),     // the slot the chain was in at +30 s: outside
  tr("A", 1150, 90_200, false, 10_000_000n * M, 8),    // A sells after the window
];
const coin = () => {
  const c = new Coin(launch);
  c.feedMs = T0 + 21;   // the stream delivered the launch on time (Attrq46N: Helius at .223, the stream at .244)
  for (const t of TRADES) c.add(t);
  return c;
};
const wallets = (hs: { wallet: string }[]) => hs.map((h) => h.wallet).sort();
// what recording an early buyer writes: its row (once per coin) and the wallet's count (every time)
const earlyRows = () => (db.prepare(`SELECT (SELECT count(*) FROM early_buyers) + (SELECT coalesce(sum(early_buys), 0) FROM wallets) AS n`).get() as { n: number }).n;

test("by arrival, the buyers delivered after the pause aren't early: the old verdict saw two and called it dead", () => {
  const c = coin();
  assert.deepEqual(wallets(c.early()), ["A", "B"]);
  assert.equal(c.upToSlot, null);
});

test("the view counts every buyer up to the window's last slot, however late it reached us, and none after", () => {
  const v = coin().window(UP_TO);
  assert.equal(v.upToSlot, UP_TO);
  assert.deepEqual(wallets(v.early()), ["A", "B", "C", "D"]);   // not the dev, not a known agent, not E
  assert.ok(!v.holders.has("E"));
  assert.ok(v.holders.has(AGENT));                              // a holder, not a buyer
  assert.ok(v.trades.every((t) => t.slot <= UP_TO));
  assert.equal(v.trades.length, 7);
});

test("the view's positions and price are as of the window's end", () => {
  const c = coin(), v = c.window(UP_TO);
  assert.equal(v.net("A"), 10_000_000n * M);   // A's sell came after
  assert.equal(c.net("A"), 0n);
  assert.equal(v.devNet(), 40_000_000n * M);   // the dev's sell inside the window counts
  assert.equal(v.devBought(), 100_000_000n * M);
  assert.equal(v.lastPrice, 6);
  assert.equal(c.lastPrice, 8);
  assert.equal(v.mc(), 6e8);
  assert.equal(c.mc(), 8e8);
  assert.equal(v.firstPrice, 1);
  assert.equal(v.share(v.net("C")), 0.01);
});

test("the view is frozen: trades reaching the coin while the verdict runs don't change it", () => {
  const c = coin(), v = c.window(UP_TO), before = v.trades.length;
  c.add(tr("F", 1060, 95_000, true, 1_000_000n * M, 9));   // can't happen once judgeWhen says fed; the view ignores it anyway
  c.add(tr("G", 1200, 95_000, true, 1_000_000n * M, 9));
  assert.equal(v.trades.length, before);
  assert.ok(!v.holders.has("F") && !v.holders.has("G"));
  assert.equal(v.lastPrice, 6);
});

test("the view writes nothing: early buyers are recorded once, by the live coin, as they arrive", () => {
  const c = coin(), rows = earlyRows();
  assert.ok(rows >= 6);   // the live coin wrote the dev, A and B as they arrived
  c.window(UP_TO);
  c.window(SLOT + 59);
  assert.equal(earlyRows(), rows);
});

test("the view keeps the coin's clock, its dev wallets and its metadata", () => {
  const c = coin();
  c.devWallets.add("DEV2");
  c.meta = { ok: true } as any;
  const v = c.window(UP_TO);
  assert.equal(v.meta, c.meta);
  assert.equal(v.clock(), T0 + 21);
  assert.ok(v.devWallets.has("DEV2"));
  assert.equal(v.launch, c.launch);
});

// The verdict's first buyers are the chain's first 30 s; what they and the dev hold is read as the verdict is written, as
// it always was.
// A dev who dumped in the second after the window fails dev_holding, so the coin isn't posted only to break on the
// watch's next trade, and every page shows it impure, as before.
const after30 = (extra: ReturnType<typeof tr>[]) => {
  const c = new Coin(launch);
  c.feedMs = T0 + 21;
  for (const t of [tr("DEV", 1000, 0, true, 10_000_000n * M, 1e-4), tr("A", 1010, 2_000, true, 10_000_000n * M, 1.1e-4),
    tr("B", 1020, 4_000, true, 10_000_000n * M, 1.2e-4), tr("C", 1030, 6_000, true, 10_000_000n * M, 1.3e-4), ...extra]) c.add(t);
  return { c, v: c.window(UP_TO) };
};
const devHolding = (v: { checks: { check: string; result: string; fact: string }[] }) => v.checks.find((x) => x.check === "dev_holding");

test("the dev's position is read as the verdict is written: a dump after the window fails dev_holding", async () => {
  const ok = after30([]);
  const clean = await evaluate(ok.v, ok.c);
  assert.equal(devHolding(clean), undefined);
  assert.equal(clean.checks.find((x) => x.check === "dev_buy")?.result, "pass");
  const dump = after30([tr("DEV", 1150, 31_000, false, 6_000_000n * M, 0.9e-4), tr("E", 1160, 31_000, true, 10_000_000n * M, 1e-4)]);
  assert.equal(devHolding(await evaluate(dump.v)), undefined);   // the window alone: nothing sold
  const v = await evaluate(dump.v, dump.c);
  assert.equal(devHolding(v)?.result, "fail");
  assert.equal(devHolding(v)?.fact, "Dev sold 60% of their buy.");
  assert.equal(v.pure, false);
  assert.match(v.checks.find((x) => x.check === "dev_buy")!.fact, /has sold 60% of it/);
  assert.equal(v.independent, 3);   // the buyers are still the window's: A, B, C, not E
  // bought again after the window, then sold 60% of all of it: both halves of the position as it stands
  const again = after30([tr("DEV", 1150, 31_000, true, 10_000_000n * M, 1e-4), tr("DEV", 1160, 31_500, false, 12_000_000n * M, 0.9e-4)]);
  assert.equal(devHolding(await evaluate(again.v, again.c))?.fact, "Dev sold 60% of their buy.");
  const under = after30([tr("DEV", 1150, 31_000, false, 4_900_000n * M, 0.9e-4)]);
  assert.equal(devHolding(await evaluate(under.v, under.c)), undefined);   // under half: dev_holding's own line
});

test("the first buyers come from the window; what they hold, as the verdict is written: a bundle that buys more fails", async () => {
  // X and Y buy 1% each in the launch's first two slots (a same-slot cluster), then 4% more each just after the window
  const first = [tr("X", 1001, 500, true, 10_000_000n * M, 1e-4), tr("Y", 1002, 900, true, 10_000_000n * M, 1e-4)];
  const topUp = [tr("X", 1150, 31_000, true, 40_000_000n * M, 1.2e-4), tr("Y", 1151, 31_200, true, 40_000_000n * M, 1.2e-4)];
  const bundle = (v: { checks: { check: string; result: string; fact: string }[] }) => v.checks.find((x) => x.check === "no_bundle")!;
  const small = after30(first);
  assert.equal(bundle(await evaluate(small.v, small.c)).result, "pass");   // 2%: noted, not a bundle
  const more = after30([...first, ...topUp]);
  assert.equal(bundle(await evaluate(more.v)).result, "pass");             // the window alone
  const v = await evaluate(more.v, more.c);
  assert.equal(bundle(v).result, "fail");
  assert.match(bundle(v).fact, /bought 10% of supply/);
  // a buyer new after the window isn't one of the first, however much it holds
  const late = after30([tr("Z", 1150, 31_000, true, 10_000_000n * M, 1e-4), tr("W", 1151, 31_000, true, 10_000_000n * M, 1e-4)]);
  assert.equal((await evaluate(late.v, late.c)).independent, 3);
});
