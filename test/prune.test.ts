// The trades prune (lite review 12-09): the first row to keep comes from a binary search over rowid, everything below it
// goes in chunks. Rows are shaped like the box's (three real trades read 12-09, rowids 50,695,229-231), on SQLite with
// the real table definition and the service's own SQL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { firstKeep, pacedPrune, PRUNE_CHUNK_SQL, TRADE_AT_SQL, TRADE_BOUNDS_SQL } from "../src/prune.ts";

const REAL = [
  { sig: "5Xkid5p5c79ywrELAQEohRik6rdY4DKFtmU4jxUzirJViLSB4ZMaU1qmDxRA6cysQEQAeDg6EvWntS3scxGK8CGz", mint: "GsgaRniiXVaYWuzcB4jLGoU8fnTzZaCVSa2rmwU8pump", slot: 479540733, seen_ms: 1796850185145, user: "BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s", is_buy: 1, tokens: "579027956715", quote: "19376213", price: 0.00003887261313462925, ix: "buy" },
  { sig: "5Ljzo6Q6dsDufXMHNvETyeRVp3YC8MdmurVqjT5YsyPzspKiJ2pCZTo33G76xZnDCHamC6if7nTpJKHHdAE8n2v5", mint: "6Szn9SnLdvF7vYjHfeyGUoKTiKiysCZfqAvVQiZaApBU", slot: 479540733, seen_ms: 1796850185149, user: "9i5tDeSKg3WvQHgTjAHqYdXNjMdSqrqMNVtm6NG19A7K", is_buy: 0, tokens: "285554386721", quote: "2578838517", price: 0.009028092081291843, ix: "multi_hop_swap" },
  { sig: "4d6SmZqUj9dtdPJT5CqrTxwSbxAi3ecvHZjiiC9KoX3XjpGfi9rDNnbiF3yqhoZFwVD7bXauTXhPfoCyi6hW5pYu", mint: "QWUTMPUxNaxs9Cq4Ut6YCTXjdbwEsVVz6wuFVqR19QW", slot: 479540733, seen_ms: 1796850185196, user: "CrpkzhuoPeUaAy7PZt1rPjLZ9aenu5cvTm3MzLTz58Fn", is_buy: 0, tokens: "1129890800", quote: "293709", price: 0.00025994405100298034, ix: "sell" },
];

/** `n` trades one second apart from `t0`, starting at rowid `first` (a pruned table's rowids don't start at 1). */
function table(n: number, t0: number, first = 39_852_114) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE trades (
    sig TEXT, mint TEXT, slot INTEGER, seen_ms INTEGER, user TEXT, is_buy INTEGER, tokens TEXT, quote TEXT, price REAL, ix TEXT,
    PRIMARY KEY (sig, mint, user, is_buy, tokens))`);
  const ins = db.prepare(`INSERT INTO trades (rowid, sig, mint, slot, seen_ms, user, is_buy, tokens, quote, price, ix) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (let i = 0; i < n; i++) {
    const r = REAL[i % 3];
    ins.run(first + i, r.sig.slice(0, 80) + i, r.mint, r.slot + i, t0 + i * 1000, r.user, r.is_buy, r.tokens, r.quote, r.price, r.ix);
  }
  let probes = 0;
  const at = db.prepare(TRADE_AT_SQL), bounds = db.prepare(TRADE_BOUNDS_SQL), chunk = db.prepare(PRUNE_CHUNK_SQL);
  const keep = (cutoff: number) => firstKeep(bounds.get() as any, (x) => { probes++; return at.get(x) as any; }, cutoff);
  const prune = (cutoff: number) => { const k = keep(cutoff); if (k == null) return; while (Number(chunk.run(k, 2_000).changes) > 0); };
  const left = () => (db.prepare(`SELECT COUNT(*) AS n, MIN(seen_ms) AS oldest FROM trades`).get() as { n: number; oldest: number | null });
  return { db, keep, prune, left, probes: () => probes, first };
}

const T0 = REAL[0].seen_ms - 10_000 * 1000;

test("keeps exactly the rows at or after the cutoff; a few probes, never a scan", () => {
  const t = table(10_000, T0);
  const cutoff = T0 + 6_000 * 1000 + 1;                     // rows 0..6000 are older; 6001.. stay
  assert.equal(t.keep(cutoff), t.first + 6_001);
  assert.ok(t.probes() <= 16, `${t.probes()} probes for 10,000 rows`);
  t.prune(cutoff);
  assert.deepEqual({ ...t.left() }, { n: 3_999, oldest: T0 + 6_001 * 1000 });
});

test("every row older than the cutoff: all of them go (the old scan answered nothing and kept them all)", () => {
  const t = table(5_000, T0);
  assert.equal(t.keep(T0 + 10_000 * 1000), t.first + 5_000);
  t.prune(T0 + 10_000 * 1000);
  assert.equal(t.left().n, 0);
});

test("nothing old enough: nothing goes; an empty table: no prune at all", () => {
  const t = table(1_000, T0);
  assert.equal(t.keep(T0), t.first);
  t.prune(T0);
  assert.equal(t.left().n, 1_000);
  const e = table(0, T0);
  assert.equal(e.keep(T0), null);
});

test("rowid gaps from earlier chunked deletes don't move the answer", () => {
  const t = table(3_000, T0);
  t.db.exec(`DELETE FROM trades WHERE rowid % 7 = 0 OR (rowid > ${t.first + 1_000} AND rowid < ${t.first + 1_500})`);
  const cutoff = T0 + 1_200 * 1000;                         // falls inside the deleted run: the first keeper is the run's end
  const want = (t.db.prepare(`SELECT MIN(rowid) AS id FROM trades WHERE seen_ms >= ?`).get(cutoff) as { id: number }).id;
  assert.equal(t.keep(cutoff), want);
  t.prune(cutoff);
  assert.equal((t.db.prepare(`SELECT COUNT(*) AS n FROM trades WHERE seen_ms < ?`).get(cutoff) as { n: number }).n, 0);
});

test("the bounds query takes SQLite's min/max shortcut: two searches, no full scan", () => {
  const t = table(10, T0);
  const plan = (t.db.prepare(`EXPLAIN QUERY PLAN ${TRADE_BOUNDS_SQL}`).all() as { detail: string }[]).map((r) => r.detail).join(" | ");
  assert.doesNotMatch(plan, /SCAN trades/, plan);          // the one-SELECT form plans "SCAN trades USING COVERING INDEX …"
  assert.match(plan, /SEARCH trades.*SEARCH trades/, plan);
});

// ── the paced prune (12-13): the hourly run held the thread 3–4 minutes and the trade stream fell minutes behind ──────
/** A fake clock: each chunk takes `cost(i)` ms and deletes up to 100 of `rows`; sleeps advance the clock. */
function fake(rows: number, cost: (i: number) => number) {
  let t = 0, i = 0, left = rows, busy = 0;
  const rests: number[] = [];
  const chunk = () => { const c = cost(i++); t += c; busy += c; const n = Math.min(100, left); left -= n; return n; };
  const o = { now: () => t, sleep: async (ms: number) => { rests.push(ms); t += ms; } };
  return { chunk, o, rests, left: () => left, t: () => t, busy: () => busy };
}

test("paced prune: rests twice as long as each chunk took, so the thread is free two thirds of the time", async () => {
  const f = fake(1_000_000, () => 140);                     // 100 rows at ~1.4 ms a row on the Volume
  const r = await pacedPrune(f.chunk, { budgetMs: 20_000, minRestMs: 25, ...f.o });
  assert.ok(f.rests.every((ms) => ms === 280), String(f.rests.slice(0, 3)));
  assert.equal(r.done, false);
  // stops at the budget (checked after each chunk: at most one rest and one chunk past it); the next run carries on
  assert.ok(f.t() >= 20_000 && f.t() <= 20_000 + 280 + 140, `ran ${f.t()} ms`);
  assert.ok(f.busy() / f.t() < 0.35, `busy ${f.busy()} of ${f.t()} ms`);
  assert.equal(r.deleted, r.chunks * 100);
});

test("paced prune: a slow chunk gets a longer rest; a fast one still rests the minimum", async () => {
  const f = fake(1_000, (i) => [1, 400, 1][i % 3]);
  await pacedPrune(f.chunk, { budgetMs: 60_000, minRestMs: 25, ...f.o });
  assert.deepEqual(f.rests.slice(0, 3), [25, 800, 25]);
});

test("paced prune: stops when a chunk deletes nothing, with every row counted", async () => {
  const f = fake(250, () => 5);
  assert.deepEqual(await pacedPrune(f.chunk, { budgetMs: 60_000, minRestMs: 25, ...f.o }), { deleted: 250, chunks: 3, done: true });
  assert.equal(f.rests.length, 3);
  const none = fake(0, () => 5);
  assert.deepEqual(await pacedPrune(none.chunk, { budgetMs: 60_000, minRestMs: 25, ...none.o }), { deleted: 0, chunks: 0, done: true });
});

test("paced prune with the service's SQL: 100-row chunks clear exactly the old rows", async () => {
  const t = table(10_000, T0);
  const cutoff = T0 + 6_000 * 1000 + 1;
  const keep = t.keep(cutoff)!;
  const chunk = t.db.prepare(PRUNE_CHUNK_SQL);
  const r = await pacedPrune(() => Number(chunk.run(keep, 100).changes), { budgetMs: 60_000, minRestMs: 0, sleep: async () => {} });
  assert.deepEqual(r, { deleted: 6_001, chunks: 61, done: true });
  assert.deepEqual({ ...t.left() }, { n: 3_999, oldest: T0 + 6_001 * 1000 });
});
