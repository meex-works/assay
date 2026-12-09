// The trades prune (lite review 12-09): the first row to keep comes from a binary search over rowid, everything below it
// goes in chunks. Rows are shaped like the box's (three real trades read 12-09, rowids 50,695,229-231), on SQLite with
// the real table definition and the service's own SQL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { firstKeep, PRUNE_CHUNK_SQL, TRADE_AT_SQL, TRADE_BOUNDS_SQL } from "../src/prune.ts";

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
