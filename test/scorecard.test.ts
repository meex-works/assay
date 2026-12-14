// scripts/scorecard.ts (12-10) and scripts/dataset.ts (12-13): the outcome read (bonding curve `complete`, 49 bytes a curve, 100 a call), the dark
// hours left out, the per-check rates, posted vs control, and the cache. The run goes end to end like the real one: a
// database with the service's schema and the verdict and post rows run.ts writes → scripts/backup.py → scripts/restore.py
// → the scorecard on the restored copy. A planted pattern goes in (alive coins that pass `original` graduate 1 in 10,
// those that fail it 1 in 100) and has to come out; the chain is a local mock of getMultipleAccounts that also drops a
// connection and rate-limits once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { parse } from "yaml";
import { SCHEMA } from "../src/schema.ts";
import { PUMP } from "../src/pump.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const DISC = Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]);
const HOUR = 3_600_000, DAY = 86_400_000;
const T0 = Math.floor((Date.now() - 20 * DAY) / HOUR) * HOUR;   // backup.py stamps the real time, so the world is 20 days old
const SHARE = Number(parse(readFileSync(join(ROOT, "config/assay.yaml"), "utf8")).post.control_share);
const isControl = (mint: string) => createHash("sha256").update(mint).digest()[0] < 256 * SHARE;
const curveOf = (mint: string) => PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()], new PublicKey(PUMP))[0].toBase58();
// dev_holding is written only when it fails (pure.ts), like the real verdicts
const checks = (original: string, devSold = false) => [{ check: "original", result: original, fact: "" }, { check: "dev_buy", result: "pass", fact: "" },
  ...(devSold ? [{ check: "dev_holding", result: "fail", fact: "Dev sold 100% of their buy." }] : [])];

// 10 hours × 300 launches, each with its gRPC copy on time. Per hour: 100 alive; 50 evaluated but alive: false (and all
// of those graduate, so counting them would show); the rest dead on buyers or on market cap. Hour 4 is dark: the stream
// delivers the launches but every coin reads dead. Then the trade feed's gaps (src/dark.ts), in lit hour 6 from minute 30:
// 60 coins judged before the stream reached them (dead, 0 buyers: a stall), 20 it never reached, 10 alive with no gRPC
// copy but an early buy (still a gap: the stream may have skipped their slots and joined later), 30 alive the stream
// reached 70 s late, judged 30 s after that, and 10 alive judged on time whose evaluate took 65 s (kept: slow isn't
// late). The gaps fail `original` and all graduate, so counting them would show in the failed rate. At minute 55, alone
// in its minute, one more it never reached (a gap, but no stall); at minute 20, 12 it never reached among 28 on time
// (gaps, but under half the minute: no stall). `outage` adds that many more hours after them in which every coin is
// {dead, buyers: 0}: the first three with no gRPC copy (the stream down, like 11-10 → 11-23), the rest with copies on
// time (a stream delivering launches but no trades), so that more hours are dark than lit.
const GAPS = { before_feed: 60, no_feed: 20, lone: 1, thin: 12, thinFine: 28, copyless: 10, judged_late: 30, slow: 10 }, GAP0 = T0 + 6 * HOUR + 30 * 60_000;
function world(dir: string, outage = 0) {
  const path = join(dir, "assay.db");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  const L = db.prepare(`INSERT INTO launches (mint, seen_ms, grpc_ms) VALUES (?, ?, ?)`), C = db.prepare(`INSERT INTO checks (mint, at_ms, stage, pure, result_json) VALUES (?, ?, 't30', ?, ?)`);
  const P = db.prepare(`INSERT OR REPLACE INTO posts (mint, posted_ms, channel_msg, group_msg, text, state) VALUES (?,?,?,?,?,?)`);   // = store.ts insPost
  const broke = db.prepare(`UPDATE posts SET state = 'broken', broke_ms = ?, broke_reason = ?, text = ? WHERE mint = ?`);           // = setPostBroke
  const dead = db.prepare(`UPDATE posts SET state = 'dead', broke_ms = COALESCE(broke_ms, ?), broke_reason = COALESCE(broke_reason, ?), text = ? WHERE mint = ?`);
  const state = new Map<string, "graduated" | "open" | "missing">();   // keyed by curve address
  const watched: { mint: string; seen: number; channel: number | null; control: boolean; broke: number | null }[] = [];
  let passN = 0, failN = 0, msg = 100, aliveN = 0;
  db.exec("BEGIN");
  for (let h = 0; h < 10; h++) {
    let postsThisHour = 0;
    for (let i = 0; i < 300; i++) {
      const mint = new PublicKey(randomBytes(32)).toBase58(), seen = T0 + h * HOUR + i * 1000, at = seen + 30_000;
      L.run(mint, seen, seen);
      if (h === 4 || i % 3 === 2) {   // dead: too few buyers, or at the curve's floor
        C.run(mint, at, 0, JSON.stringify(i % 2 ? { dead: true, buyers: 2 } : { dead: true, reason: "mc", mcUsd: 3100, buyers: 7 }));
        continue;
      }
      if (i % 3 === 1) {
        if (i % 2) { C.run(mint, at, 0, JSON.stringify({ dead: true, buyers: 1 })); continue; }
        // evaluated, not alive: a cluster ate the buyers. Graduates, to show if it's counted.
        C.run(mint, at, 0, JSON.stringify({ pure: true, alive: false, checks: checks("pass"), clusters: 1, facts: {}, independent: 1, mcUsd: 6200 }));
        state.set(curveOf(mint), "graduated");
        continue;
      }
      aliveN++;
      const original = i % 2 === 0 ? "pass" : "fail", pure = original === "pass" && i % 4 === 0;
      // from hour 7 the verdicts count by slot: the README dates it from the first
      C.run(mint, at, +pure, JSON.stringify({ pure, alive: true, checks: checks(original, i % 6 === 3), clusters: 0, facts: {}, independent: 5, mcUsd: 7400, ...(h >= 7 ? { upToSlot: 1000 + i } : {}) }));
      // the planted pattern: pass → every 10th graduates; fail → every 100th; one curve in 200 is gone
      const n = original === "pass" ? passN++ : failN++;
      state.set(curveOf(mint), n % 200 === 199 ? "missing" : original === "pass" ? (n % 10 === 0 ? "graduated" : "open") : n % 100 === 0 ? "graduated" : "open");
      if (!pure) continue;
      // posting, as run.ts does it: the hash holds back the control share; hour 2 hits the hourly cap after 3 posts;
      // hour 7 runs with telegram off
      const capped = h === 2 && postsThisHour >= 3;
      if (isControl(mint) || capped) { P.run(mint, at, null, null, "t", capped ? "capped" : "control"); watched.push({ mint, seen, channel: null, control: isControl(mint), broke: null }); continue; }
      postsThisHour++;
      const m = h === 7 ? null : msg++;
      P.run(mint, at, m, null, "t", m == null ? "unposted" : "pure");
      watched.push({ mint, seen, channel: m, control: false, broke: null });
    }
  }
  const E = db.prepare(`INSERT INTO early_buyers VALUES (?, ?, ?, 0)`), key = () => new PublicKey(randomBytes(32)).toBase58(), late: string[] = [];
  for (let k = 0; k < GAPS.before_feed; k++) { const mint = key(), seen = GAP0 + k * 1000; L.run(mint, seen, seen + 120_000); C.run(mint, seen + 30_000, 0, JSON.stringify({ dead: true, buyers: 0 })); }
  for (let k = 0; k < GAPS.no_feed; k++) { const mint = key(), seen = GAP0 + 5 * 60_000 + k * 1000; L.run(mint, seen, null); C.run(mint, seen + 30_000, 0, JSON.stringify({ dead: true, buyers: 0 })); }
  { const mint = key(), seen = GAP0 + 25 * 60_000; L.run(mint, seen, null); C.run(mint, seen + 30_000, 0, JSON.stringify({ dead: true, buyers: 0 })); }
  for (let k = 0; k < GAPS.thin + GAPS.thinFine; k++) {
    const mint = key(), seen = GAP0 - 10 * 60_000 - 30_000 + k * 1000;
    L.run(mint, seen, k < GAPS.thin ? null : seen); C.run(mint, seen + 30_000, 0, JSON.stringify({ dead: true, buyers: 1 }));
  }
  const alive = (original: string) => JSON.stringify({ pure: false, alive: true, checks: checks(original), clusters: 0, facts: {}, independent: 5, mcUsd: 7400 });
  for (let k = 0; k < GAPS.copyless; k++) {
    const mint = key(), seen = GAP0 + 10 * 60_000 + k * 1000;
    L.run(mint, seen, null); E.run(mint, key(), seen + 2000); late.push(mint);
    C.run(mint, seen + 30_000, 0, alive("fail")); state.set(curveOf(mint), "graduated");
  }
  for (let k = 0; k < GAPS.judged_late; k++) {
    const mint = key(), seen = GAP0 + 15 * 60_000 + k * 1000;
    L.run(mint, seen, seen + 70_000); late.push(mint);
    C.run(mint, seen + 100_000, 0, alive("fail")); state.set(curveOf(mint), "graduated");
  }
  for (let k = 0; k < GAPS.slow; k++) {
    const mint = key(), seen = GAP0 + 18 * 60_000 + k * 1000;
    L.run(mint, seen, seen); C.run(mint, seen + 95_000, 0, alive("pass")); state.set(curveOf(mint), "open"); aliveN++;
  }
  for (let h = 10; h < 10 + outage; h++) for (let i = 0; i < 300; i++) {
    const mint = key(), seen = T0 + h * HOUR + i * 1000;
    L.run(mint, seen, h < 13 ? null : seen); C.run(mint, seen + 30_000, 0, JSON.stringify({ dead: true, buyers: 0 }));
  }
  // the watch breaks some, posted or not: every 3rd within 2 minutes, every 7th after 10; every 5th dies
  watched.forEach((w, k) => {
    if (k % 3 === 0) { w.broke = w.seen + 120_000; broke.run(w.broke, "dev_sold", "t", w.mint); }
    else if (k % 7 === 0) { w.broke = w.seen + 600_000; broke.run(w.broke, "bundle", "t", w.mint); }
    if (k % 5 === 0) { const b = w.broke ?? w.seen + 900_000; dead.run(b, "mc", "t", w.mint); w.broke = b; }
  });
  db.exec("COMMIT");
  db.close();
  return { path, state, watched, aliveN, late };
}

// backup.py → restore.py, as the real run does it
function restored(dir: string, path: string) {
  const bk = join(dir, "bk", "assay-backup.db"), out = join(dir, "restored.db");
  const b = spawnSync("python3", ["scripts/backup.py", "--db", path, "--out", bk, "--pause-ms", "0", "--min-free-gb", "0"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(b.status, 0, b.stderr);
  const r = spawnSync("python3", ["scripts/restore.py", bk, out], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return out;
}

function mockChain(state: Map<string, string>) {
  let served = 0, hits = 0;
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      hits++;
      if (hits === 2) { res.statusCode = 429; res.setHeader("retry-after", "1"); res.end("slow down"); return; }
      if (hits === 4) { req.socket.destroy(); return; }   // a dropped connection
      served++;
      const { params } = JSON.parse(body);
      assert.equal(params[1].dataSlice.length, 49);
      assert.ok(params[0].length <= 100);
      const value = params[0].map((curve: string) => {
        const s = state.get(curve);
        if (!s || s === "missing") return null;
        const d = Buffer.concat([DISC, Buffer.alloc(40), Buffer.from([s === "graduated" ? 1 : 0])]);
        return { owner: PUMP, data: [d.toString("base64"), "base64"], lamports: 1, executable: false };
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value } }));
    });
  });
  return new Promise<{ url: string; served: () => number; close: () => void }>((ok) => srv.listen(0, "127.0.0.1", () => {
    ok({ url: `http://127.0.0.1:${(srv.address() as any).port}/`, served: () => served, close: () => srv.close() });
  }));
}

const run = (dir: string, db: string, url: string, extra: string[] = []) => new Promise<{ code: number; err: string }>((ok) => {
  const p = spawn("node", ["scripts/scorecard.ts", "--db", db, "--out", join(dir, "sc.json"), "--cache", join(dir, "outcomes.db"), ...extra], { cwd: ROOT, env: { ...process.env, ASSAY_RPC_URL: url, NODE_NO_WARNINGS: "1" } });
  let err = ""; p.stderr.on("data", (d) => (err += d)); p.stdout.on("data", () => {});
  p.on("close", (code) => ok({ code: code ?? -1, err }));
});

test("the planted pattern comes back out of a restored copy: alive coins only, feed gaps and dark hour out, rates per check, hash controls, cache on the rerun", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assay-sc-"));
  const w = world(dir);
  const chain = await mockChain(w.state);
  try {
    const db = restored(dir, w.path);
    const r = await run(dir, db, chain.url);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /429.*again in 1s/s, "a rate limit waits as long as the server says");
    const sc = JSON.parse(readFileSync(join(dir, "sc.json"), "utf8"));
    assert.equal(sc.takenFrom, "_backup");
    assert.equal(sc.judged, 3000 + GAPS.before_feed + GAPS.no_feed + GAPS.lone + GAPS.thin + GAPS.thinFine + GAPS.copyless + GAPS.judged_late + GAPS.slow);
    assert.deepEqual(sc.feedGapsLeftOut, { no_feed: GAPS.no_feed + GAPS.lone + GAPS.thin + GAPS.copyless, before_feed: GAPS.before_feed, judged_late: GAPS.judged_late, alive: GAPS.copyless + GAPS.judged_late });
    assert.equal(sc.aliveAt30s, w.aliveN, "alive: false verdicts aren't alive, nor are late ones counted");
    assert.equal(sc.darkHoursLeftOut.length, 1);
    assert.equal(sc.darkHoursLeftOut[0][0], new Date(T0 + 4 * HOUR).toISOString().slice(0, 16) + "Z");
    assert.equal(sc.population, 900 + GAPS.slow, "a slow evaluate isn't late; an early buy doesn't stand in for a missing copy");
    const o = sc.byCheck.original;
    assert.equal(o.pass.n + o.fail.n + sc.outcomes.missing, 900 + GAPS.slow);
    assert.ok(Math.abs(o.pass.rate - 0.1) < 0.006, `pass rate ${o.pass.rate}`);
    assert.ok(Math.abs(o.fail.rate - 0.01) < 0.006, `fail rate ${o.fail.rate}`);
    assert.ok(o.lift > 5, `lift ${o.lift}`);
    assert.equal(sc.byCheck.dev_buy.fail.n, 0);
    assert.ok(sc.outcomes.missing > 0 && sc.overall.n === 900 + GAPS.slow - sc.outcomes.missing, "missing curves are counted apart, not as 'didn't graduate'");
    // a check written only when it fails is compared with every coin that didn't fail it
    const dh = sc.byCheck.dev_holding;
    assert.equal(dh.compare, "not failed");
    assert.equal(dh.pass.n, 0);
    assert.equal(dh.fail.n + dh.notFailed.n, sc.overall.n);
    assert.ok(dh.lift != null);
    assert.equal(sc.byCheck.original.compare, "pass");
    assert.equal(sc.weekly.reduce((a: number, w: any) => a + w.n, 0), sc.overall.n, "the weeks add up to the whole");
    assert.equal(sc.weekly.reduce((a: number, w: any) => a + w.judged, 0), sc.judged);
    assert.equal(sc.weekly.reduce((a: number, w: any) => a + w.feedGaps, 0), GAPS.before_feed + GAPS.no_feed + GAPS.lone + GAPS.thin + GAPS.copyless + GAPS.judged_late);
    // posted = reached the channel; control = held back by the hash, whatever its state says now ('capped', 'broken', 'dead')
    const posted = w.watched.filter((x) => x.channel != null), control = w.watched.filter((x) => x.control);
    assert.ok(control.length > 3 && posted.length > 10, `the world needs both groups (posted ${posted.length}, control ${control.length})`);
    assert.equal(sc.posted.n, posted.length);
    assert.equal(sc.control.n, control.length);
    assert.equal(sc.neither, w.watched.length - posted.length - control.length);
    assert.ok(sc.neither > 0, "capped and unposted coins are in neither group");
    assert.equal(sc.posted.broke, posted.filter((x) => x.broke).length);
    assert.equal(sc.posted.broke5, posted.filter((x) => x.broke && x.broke - x.seen <= 300_000).length);
    assert.equal(sc.control.broke5, control.filter((x) => x.broke && x.broke - x.seen <= 300_000).length);
    assert.equal(chain.served(), Math.ceil((900 + GAPS.slow) / 100), "100 curves a call; every watched coin is pure, so already in the population");
    // rerun: graduated and missing come from the cache; only the still-open ones are read again
    const before = chain.served();
    const r2 = await run(dir, db, chain.url);
    assert.equal(r2.code, 0, r2.err);
    assert.equal(chain.served() - before, Math.ceil(sc.outcomes.open / 100));
  } finally { chain.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an outage longer than the lit hours is still found: dark is measured against the hours around it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assay-sc-"));
  const w = world(dir, 14);   // 15 of 24 hours dark: a whole-run median of the alive share is 0
  const chain = await mockChain(w.state);
  try {
    const r = await run(dir, restored(dir, w.path), chain.url);
    assert.equal(r.code, 0, r.err);
    const sc = JSON.parse(readFileSync(join(dir, "sc.json"), "utf8"));
    const at = (h: number) => new Date(T0 + h * HOUR).toISOString().slice(0, 16) + "Z";
    assert.deepEqual(sc.darkHoursLeftOut, [[at(4), at(5)], [at(10), at(24)]]);
    assert.equal(sc.population, 900 + GAPS.slow);
  } finally { chain.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a file that isn't a restored copy is refused, unless --taken says when it was taken", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assay-sc-"));
  const w = world(dir);
  const chain = await mockChain(w.state);
  try {
    const r = await run(dir, w.path, chain.url);
    assert.equal(r.code, 2);
    assert.match(r.err, /no _backup table/);
    assert.equal(chain.served(), 0);
    const r2 = await run(dir, w.path, chain.url, ["--taken", new Date().toISOString()]);
    assert.equal(r2.code, 0, r2.err);
    const sc = JSON.parse(readFileSync(join(dir, "sc.json"), "utf8"));
    assert.equal(sc.takenFrom, "--taken");
    assert.equal(sc.population, 900 + GAPS.slow);
  } finally { chain.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an account that isn't a pump bonding curve stops the run instead of being counted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assay-sc-"));
  const w = world(dir);
  try {
    // serve the right flag under the wrong owner
    const srv = createServer((req, res) => {
      let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
        const { params } = JSON.parse(b);
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: params[0].map(() => ({ owner: "11111111111111111111111111111111", data: [Buffer.concat([DISC, Buffer.alloc(41)]).toString("base64"), "base64"] })) } }));
      });
    });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", () => ok()));
    const r = await run(dir, restored(dir, w.path), `http://127.0.0.1:${(srv.address() as any).port}/`);
    srv.close();
    assert.notEqual(r.code, 0);
    assert.match(r.err, /isn't a pump bonding curve/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the dataset adds up to the scorecard, marks each verdict the feed couldn't support, and finds the stalls from them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "assay-sc-"));
  const w = world(dir);
  const chain = await mockChain(w.state);
  try {
    const db = restored(dir, w.path);
    const r = await run(dir, db, chain.url);
    assert.equal(r.code, 0, r.err);
    // an outcomes cache kept from an older run can know the gapped alive coins (scored before the rule): still not scored
    const cache = new DatabaseSync(join(dir, "outcomes.db"));
    for (const m of w.late) cache.prepare(`INSERT OR REPLACE INTO outcomes VALUES (?, ?, 'graduated', ?)`).run(m, curveOf(m), Date.now());
    cache.close();
    const out = join(dir, "data");
    const d = spawnSync("node", ["scripts/dataset.ts", "--db", db, "--scorecard", join(dir, "sc.json"), "--cache", join(dir, "outcomes.db"), "--out", out],
      { cwd: ROOT, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    assert.equal(d.status, 0, d.stderr);   // it stops unless its scored and graduated rows equal the scorecard's
    const rows = readdirSync(out).filter((f) => f.endsWith(".csv.gz")).flatMap((f) => gunzipSync(readFileSync(join(out, f))).toString().trim().split("\n").map((l) => l.split(",")));
    const head = rows.find((x) => x[0] === "mint")!, body = rows.filter((x) => x[0] !== "mint"), col = (k: string) => head.indexOf(k);
    assert.equal(body.length, 3000 + GAPS.before_feed + GAPS.no_feed + GAPS.lone + GAPS.thin + GAPS.thinFine + GAPS.copyless + GAPS.judged_late + GAPS.slow);
    const count = (k: string) => body.filter((x) => x[col("feed_gap")] === k).length;
    assert.deepEqual([count("before_feed"), count("no_feed"), count("judged_late")], [GAPS.before_feed, GAPS.no_feed + GAPS.lone + GAPS.thin + GAPS.copyless, GAPS.judged_late]);
    assert.equal(body.filter((x) => x[col("feed_gap")] === "" && x[col("feed_reached_ms")] === "").length, 0, "every kept verdict says when the feed reached its coin");
    assert.equal(body.filter((x) => x[col("feed_gap")] === "" && +x[col("judged_ms")] - +x[col("launched_ms")] === 95_000).length, GAPS.slow, "a slow evaluate isn't a gap");
    assert.equal(body.filter((x) => x[col("feed_gap")] === "no_feed" && x[col("feed_reached_ms")] !== "").length, 0);
    assert.equal(body.filter((x) => x[col("feed_gap")] !== "" && x[col("scored")] === "1").length, 0);
    const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    const iso = (ms: number) => new Date(ms).toISOString();
    // by when the verdicts were written: the stall's 60 from 0:30 into minute 30 to minute 31, the 20 never reached in minute
    // 35, the 10 with no copy in minute 40 (alive, but nothing shows the stream had them); the late ones are marked per
    // row, not as a stall, and neither one lone gap (minute 55) nor a minute under half gaps (minute 20) is a stall
    assert.deepEqual(m.gaps.stalls.map((x: any) => [x.from, x.to, x.coins, x.dead]),
      [[iso(GAP0), iso(GAP0 + 120_000), 60, 60], [iso(GAP0 + 300_000), iso(GAP0 + 360_000), 20, 20], [iso(GAP0 + 600_000), iso(GAP0 + 660_000), 10, 0]]);
    const readme = readFileSync(join(out, "README.md"), "utf8");
    assert.match(readme, new RegExp(`couldn't support ${GAPS.before_feed + GAPS.no_feed + GAPS.lone + GAPS.thin + GAPS.copyless + GAPS.judged_late} of these verdicts`));
    assert.ok(readme.includes(`Since ${iso(T0 + 7 * HOUR + 30_000).slice(0, 16).replace("T", " ")} UTC, a verdict counts the buyers in the chain's first 30 s`));
  } finally { chain.close(); rmSync(dir, { recursive: true, force: true }); }
});
