// scripts/backup.py and scripts/restore.py (12-10): a copy of every table but trades, taken while assay writes, and the
// rebuild of a working database from it. The database is built from the service's own schema (src/schema.ts), with
// rowid gaps, generated columns and the WITHOUT ROWID table, so the round trip is checked against the real shapes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA } from "../src/schema.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const py = (args: string[]) => spawnSync("python3", args, { cwd: ROOT, encoding: "utf8" });

function build(dir: string, launches = 12_000) {
  const path = join(dir, "assay.db");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  const L = db.prepare(`INSERT INTO launches (mint, sig, slot, seen_ms, creator, signer, name, symbol, uri, quote_mint, mayhem, image_sha, meta_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const C = db.prepare(`INSERT INTO checks (mint, at_ms, stage, pure, result_json) VALUES (?,?,?,?,?)`);
  const E = db.prepare(`INSERT INTO early_buyers (mint, wallet, first_ms, slot_offset) VALUES (?,?,?,?)`);
  const W = db.prepare(`INSERT INTO wallets (wallet, first_trade_ms, early_buys, funder) VALUES (?,?,?,?)`);
  const T = db.prepare(`INSERT INTO trades (sig, mint, slot, seen_ms, user, is_buy, tokens, quote, price, ix) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  db.exec("BEGIN");
  for (let i = 0; i < launches; i++) {
    const mint = `M${((i * 7919) % 1_000_003).toString(36)}x${i}pump`;     // not in rowid order, like real mints
    L.run(mint, `sig${i}`, 1000 + i, 1_796_000_000_000 + i * 1000, `C${i % 97}`, `S${i % 89}`, `Coin ${i}`, `$C ${i % 50}`, `ipfs://u${i % 300}`, "So11111111111111111111111111111111111111112", i % 3 === 0 ? 1 : 0, `img${i % 400}`, JSON.stringify({ i, d: "x".repeat(i % 60) }));
    C.run(mint, 1_796_000_000_000 + i * 1000 + 30_000, "t30", i % 11 === 0 ? 1 : 0, JSON.stringify({ checks: [{ check: "original", result: i % 5 ? "pass" : "fail" }] }));
    for (let k = 0; k < 3; k++) E.run(mint, `W${(i * 3 + k) % 5000}`, 1_796_000_000_000 + i * 1000 + k, k);
    T.run(`t${i}`, mint, 1000 + i, 1_796_000_000_000 + i * 1000, `U${i % 70}`, 1, "100", "5", 0.5, "buy");
  }
  for (let w = 0; w < 5000; w++) W.run(`W${w}`, 1_796_000_000_000 + w, w % 4, `F${w % 31}`);
  db.exec(`INSERT INTO hubs VALUES ('F1', 1, 5), ('F2', 0, 6), ('F3', 1, 7)`);
  db.exec(`INSERT INTO posts (mint, posted_ms, channel_msg, state) SELECT mint, seen_ms, rowid, 'live' FROM launches WHERE rowid % 400 = 0`);
  db.exec(`INSERT INTO timeline (mint, at_ms, kind, text, posted, latency_ms) SELECT mint, posted_ms, 'dev_sold', 'x', 1, 200 FROM posts`);
  db.exec(`INSERT INTO gaps (at_ms, kind, sig, detail) SELECT seen_ms, 'grpc_only', sig, NULL FROM launches WHERE rowid % 7 = 0`);
  db.exec(`INSERT INTO metrics (at_ms, json) SELECT seen_ms, '{}' FROM launches WHERE rowid % 60 = 0`);
  db.exec(`DELETE FROM checks WHERE rowid % 13 = 0; DELETE FROM wallets WHERE rowid % 17 = 0`);     // rowid gaps must survive
  db.exec("COMMIT");
  return { db, path };
}

const TABLES = ["launches", "wallets", "hubs", "early_buyers", "checks", "posts", "timeline", "gaps", "metrics"];
const dump = (db: DatabaseSync, t: string, schema = "main") =>
  JSON.stringify(db.prepare(t === "hubs" ? `SELECT * FROM ${schema}.hubs ORDER BY funder` : `SELECT rowid AS _r, * FROM ${schema}."${t}" ORDER BY rowid`).all());

test("a quiet copy restores to the same database: rows, rowids, schema, keys, indexes; trades come back empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "assay-bk-"));
  try {
    const { db, path } = build(dir);
    const out = join(dir, "bk", "assay-backup.db");
    const b = py(["scripts/backup.py", "--db", path, "--out", out, "--pause-ms", "0", "--min-free-gb", "0"]);
    assert.equal(b.status, 0, b.stderr);
    const m = JSON.parse(b.stdout.trim().split("\n").at(-1)!);
    assert.equal(m.tables.launches, 12_000);
    assert.equal(m.tables.trades, undefined);
    assert.ok(existsSync(out + ".json") && !existsSync(out + ".tmp"));

    const restored = join(dir, "restored.db");
    const r = py(["scripts/restore.py", out, restored, "--cache-mb", "64"]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const nw = new DatabaseSync(restored);
    const master = (d: DatabaseSync) => JSON.stringify(d.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name != '_backup' ORDER BY type, name`).all());
    assert.equal(master(nw), master(db));
    assert.equal(JSON.parse((nw.prepare(`SELECT value FROM _backup WHERE key = 'taken_ms'`).get() as any).value), m.taken_ms, "the manifest comes along");
    for (const t of TABLES) assert.equal(dump(nw, t), dump(db, t), `table ${t}`);
    assert.equal((nw.prepare(`SELECT COUNT(*) n FROM trades`).get() as any).n, 0);
    // generated columns, keys and the indexes the API relies on all work on the rebuilt file
    assert.equal((nw.prepare(`SELECT sym_n FROM launches WHERE rowid = 3`).get() as any).sym_n, "c2");
    assert.throws(() => nw.prepare(`INSERT INTO launches (mint) SELECT mint FROM launches LIMIT 1`).run(), /UNIQUE/);
    assert.throws(() => nw.prepare(`INSERT INTO early_buyers SELECT * FROM early_buyers LIMIT 1`).run(), /UNIQUE/);
    const plan = JSON.stringify(nw.prepare(`EXPLAIN QUERY PLAN SELECT mint FROM launches WHERE image_sha = ?`).all("img1"));
    assert.match(plan, /launches_image/);
    assert.equal((nw.prepare(`PRAGMA journal_mode`).get() as any).journal_mode, "wal");
    nw.close();
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 12-10: one long read over every table held SQLite's write-ahead log open for 9.5 minutes on the live server, the log grew
// inside assay's memory and its trade stream stalled for ~5 minutes. The copy now reads in short chunks, dependents first.
test("a copy taken while assay writes: assay can checkpoint throughout, every copied check has its launch, and the copy ends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assay-bk-"));
  try {
    const { db, path } = build(dir, 30_000);
    const out = join(dir, "assay-backup.db");
    const child = spawn("python3", ["scripts/backup.py", "--db", path, "--out", out, "--pause-ms", "20", "--min-free-gb", "0"], { cwd: ROOT });
    let stderr = "", done = false, written = 0;
    const tries: [number, boolean][] = [];   // [when, did the checkpoint get all the way through]
    child.stderr.on("data", (d) => (stderr += d));
    const exited = new Promise<number>((res) => child.on("close", (c) => { done = true; res(c ?? -1); }));
    const L = db.prepare(`INSERT INTO launches (mint, seen_ms) VALUES (?, ?)`), C = db.prepare(`INSERT INTO checks (mint, at_ms, stage, pure) VALUES (?, ?, 't30', 0)`);
    const ckpt = db.prepare(`PRAGMA wal_checkpoint(TRUNCATE)`);
    // a deadline, because a copy that chases the writer's new rows never finishes
    const deadline = Date.now() + 45_000;
    while (!done && Date.now() < deadline) {
      // like assay: a launch, and in a later transaction its check
      db.exec("BEGIN IMMEDIATE"); L.run(`live${written}`, written); db.exec("COMMIT");
      db.exec("BEGIN IMMEDIATE"); C.run(`live${written}`, written); db.exec("COMMIT");
      written++;
      if (written % 10 === 0 && !done) tries.push([Date.now(), (ckpt.get() as any).busy === 0]);
      await new Promise((r) => setTimeout(r, 2));
    }
    if (!done) child.kill();
    const code = await exited;
    assert.ok(Date.now() < deadline, "the copy never finished: it is chasing the writer");
    assert.equal(code, 0, stderr);
    assert.ok(written > 20, `the writer only got ${written} transactions in; the test proves nothing`);
    const copy = new DatabaseSync(out, { readOnly: true });
    const n = (sql: string) => (copy.prepare(sql).get() as any).n;
    // only checkpoints tried while the tables were being read count: python's start and the copy's own checks don't hold the log
    const spans = Object.values(JSON.parse((copy.prepare(`SELECT value FROM _backup WHERE key = 'copied_ms'`).get() as any).value)) as [number, number][];
    const from = Math.min(...spans.map((s) => s[0])), to = Math.max(...spans.map((s) => s[1]));
    const during = tries.filter(([t]) => t >= from && t <= to);
    assert.ok(during.length > 3, `only ${during.length} checkpoints were tried during the copy; the test proves nothing`);
    assert.ok(during.some(([, clean]) => clean), `no full checkpoint got through during the copy (${during.length} tried): a long read is holding the log`);
    assert.equal(n(`SELECT COUNT(*) n FROM checks c LEFT JOIN launches l USING (mint) WHERE l.mint IS NULL`), 0, "a copied check without its launch");
    assert.equal(n(`SELECT COUNT(*) n FROM early_buyers e LEFT JOIN launches l USING (mint) WHERE l.mint IS NULL`), 0);
    assert.ok(n(`SELECT COUNT(*) n FROM launches WHERE mint LIKE 'live%'`) < written, "the copy should stop at each table's end as its copy began");
    copy.close();
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a failed copy leaves the last good copy alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "assay-bk-"));
  try {
    const out = join(dir, "assay-backup.db");
    writeFileSync(out, "the last good copy");
    const before = statSync(out).mtimeMs;
    const b = py(["scripts/backup.py", "--db", join(dir, "missing.db"), "--out", out, "--pause-ms", "0", "--min-free-gb", "0"]);
    assert.notEqual(b.status, 0);
    assert.equal(statSync(out).mtimeMs, before);
    assert.ok(!existsSync(out + ".tmp"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
