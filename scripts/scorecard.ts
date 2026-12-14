// The scorecard: did the verdicts written at 0:30 say anything about what happened next? Run it on a RESTORED COPY
// (scripts/restore.py), never on the live database: it reads the whole history.
//
//   ASSAY_RPC_URL=<solana JSON-RPC url> node scripts/scorecard.ts --db <restored assay.db> [--out scorecard.json]
//                                       [--cache outcomes.db] [--min-age-days 3]
//
// The outcome is graduation: the coin's bonding curve reached `complete` (pump.fun moved it to its AMM). It is read from
// the chain now, for every coin that was alive at 0:30 and is at least --min-age-days old, 100 accounts a call, only
// the first 49 bytes of each (the discriminator and the flag), and cached in --cache so a rerun reads only new coins.
// Graduation isn't "a good coin"; it is an outcome the 0:30 verdict never saw, so it can test the verdict.
// The trade feed's gaps are found from the data and left out, and named in the output (src/dark.ts): first each verdict
// written before our trade feed reached its coin (or on a feed far behind, or for a coin it never reached), then the hours when the feed was
// dark (every coin reads dead at 0:30, so almost none are alive). No prices anywhere.
//
// Posted vs control: run.ts holds back a fixed share of pure coins by the hash of the mint (post.control_share in
// config/assay.yaml) and watches them unposted. The control group is picked by that same hash, not by the post's state:
// a held-back coin reads 'capped' when the hourly cap was also hit, and any watched coin later reads 'broken' or 'dead'.
import { DatabaseSync } from "node:sqlite";
import { PublicKey } from "@solana/web3.js";
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "yaml";
import { PUMP } from "../src/pump.ts";
import { isControl as isControlBy } from "../src/group.ts";
import { darkHours, spans, feedGap, type FeedGap } from "../src/dark.ts";

const arg = (k: string, d?: string) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : d; };
const DB = arg("db"), OUT = arg("out", "scorecard.json")!, CACHE = arg("cache", "outcomes.db")!, MIN_AGE = Number(arg("min-age-days", "3"));
const TAKEN = arg("taken"), CONFIG = arg("config", new URL("../config/assay.yaml", import.meta.url).pathname)!;
const RPC = process.env.ASSAY_RPC_URL;
if (!DB) { console.error("usage: node scripts/scorecard.ts --db <restored assay.db> [--out f] [--cache f] [--min-age-days n] [--taken <iso|ms>] [--config assay.yaml]"); process.exit(2); }

const DISC = Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]);   // BondingCurve, idl/pump.json
const HOUR = 3_600_000, DAY = 86_400_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = new DatabaseSync(DB, { readOnly: true });

// ---- when the copy was taken. A restored copy says so in _backup; a file without it may be the live database, which
// this must never read whole, so it is refused unless --taken says when the copy was made.
const hasMeta = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_backup'`).get();
const meta = hasMeta ? Object.fromEntries((db.prepare(`SELECT key, value FROM _backup`).all() as any[]).map((r) => [r.key, JSON.parse(r.value)])) : {};
const taken: number = TAKEN != null ? (/^\d+$/.test(TAKEN) ? Number(TAKEN) : Date.parse(TAKEN)) : meta.taken_ms;
if (!Number.isFinite(taken)) {
  console.error(hasMeta ? `${DB}: _backup has no taken_ms; pass --taken <iso|ms>`
    : `${DB} has no _backup table, so it isn't a copy made by scripts/backup.py + restore.py. Run this on a restored copy, never the live file; for some other copy pass --taken <iso|ms>.`);
  process.exit(2);
}
const share = Number(parse(readFileSync(CONFIG, "utf8"))?.post?.control_share);
if (!(share >= 0 && share < 1)) { console.error(`${CONFIG}: post.control_share isn't a share (${share})`); process.exit(2); }
const isControl = (mint: string) => isControlBy(mint, share);   // src/group.ts: the pick src/run.ts makes

const cache = new DatabaseSync(CACHE);
cache.exec(`CREATE TABLE IF NOT EXISTS outcomes (mint TEXT PRIMARY KEY, curve TEXT, state TEXT, read_ms INTEGER)`);   // state: graduated | open | missing

// ---- the population: every coin judged alive at 0:30, old enough to have had its chance
const rows = db.prepare(`SELECT c.mint, c.at_ms, c.result_json, l.seen_ms, l.grpc_ms FROM checks c JOIN launches l USING (mint)
  WHERE c.stage = 't30' AND l.seen_ms < ? ORDER BY l.seen_ms, c.at_ms`).all(taken - MIN_AGE * DAY) as { mint: string; at_ms: number; result_json: string; seen_ms: number; grpc_ms: number | null }[];

// per-hour judged and alive counts → the dark hours, over the verdicts the trade feed could support
const hours = new Map<number, { judged: number; alive: number }>();
const coins: { mint: string; seen: number; hour: number; v: any }[] = [];
const seenMint = new Set<string>();
const gapsOut: Record<FeedGap, number> = { no_feed: 0, before_feed: 0, judged_late: 0 };
const gapWeek = new Map<number, number>();   // by hour, for the weekly series
let gapAlive = 0;
for (const r of rows) {
  if (seenMint.has(r.mint)) continue;   // one verdict per coin: the first at 0:30
  seenMint.add(r.mint);
  const h = Math.floor(r.seen_ms / HOUR) * HOUR, j = JSON.parse(r.result_json);
  const g = feedGap({ seenMs: r.seen_ms, grpcMs: r.grpc_ms, atMs: r.at_ms });
  const s = hours.get(h) ?? { judged: 0, alive: 0 };
  hours.set(h, s);   // an hour whose every verdict is a gap stays, with nothing judged: dark (an outage stays named)
  if (g) { gapsOut[g]++; gapWeek.set(h, (gapWeek.get(h) ?? 0) + 1); if (j.alive === true) gapAlive++; continue; }
  s.judged++;
  // alive = past the independent-buyers gate. A verdict that isn't dead can still be alive: false (too few independent
  // buyers once the clusters are counted); those coins were never candidates, so they aren't in the population.
  if (j.alive === true) { s.alive++; coins.push({ mint: r.mint, seen: r.seen_ms, hour: h, v: j }); }
}
// the dark hours (src/dark.ts: under 100 verdicts the feed supported, or far fewer alive than the hours around it)
const hourList = [...hours].sort((a, b) => a[0] - b[0]);
const dark = darkHours(hours);
const ranges = spans(dark);
const pop = coins.filter((c) => !dark.has(c.hour));

// ---- outcomes from the chain (cached)
const curveOf = (mint: string) => PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()], new PublicKey(PUMP))[0].toBase58();
const known = new Map((cache.prepare(`SELECT mint, state FROM outcomes`).all() as any[]).map((r) => [r.mint, r.state as string]));
// every watched coin: posted (it reached the channel), held back by the hash (control), or neither (capped by the hourly
// limit, or unposted with telegram off), which is in neither group
const posts = (db.prepare(`SELECT p.mint, p.channel_msg, p.state, p.broke_ms, l.seen_ms FROM posts p JOIN launches l USING (mint)`).all() as any[])
  .map((p) => ({ ...p, control: isControl(p.mint) }));
const postedRows = posts.filter((p) => p.channel_msg != null && !p.control), controlRows = posts.filter((p) => p.control);
const want = [...new Set([...pop.map((c) => c.mint), ...[...postedRows, ...controlRows].filter((p) => p.seen_ms < taken - MIN_AGE * DAY).map((p) => p.mint)])]
  .filter((m) => !known.has(m) || known.get(m) === "open");
// the RPC: calls spaced across all workers, a timeout on each, and retries for dropped connections, 5xx and rate limits
const GAP_MS = 150, TRIES = 6;
let calls = 0, nextSlot = 0;
async function rpc(method: string, params: unknown[]) {
  for (let attempt = 1; ; attempt++) {
    const now = Date.now(), slot = Math.max(now, nextSlot);
    nextSlot = slot + GAP_MS;
    if (slot > now) await sleep(slot - now);
    let why = "", wait = 1000 * 2 ** attempt;
    try {
      const r = await fetch(RPC!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
      calls++;
      const j: any = await r.json().catch(() => null);
      if (r.ok && j?.result) return j.result;
      if (r.status === 429) { const ra = Number(r.headers.get("retry-after")); wait = ra > 0 ? ra * 1000 : 5000 * 2 ** attempt; }
      why = `HTTP ${r.status} ${JSON.stringify(j?.error ?? j).slice(0, 200)}`;
    } catch (e) { why = (e as Error).message; }
    if (attempt >= TRIES) throw new Error(`${method}: ${why} (gave up after ${attempt} tries)`);
    console.error(`  rpc: ${why}; again in ${Math.min(wait, 60_000) / 1000}s`);
    await sleep(Math.min(wait, 60_000));
  }
}
if (want.length) {
  if (!RPC) { console.error(`${want.length} outcomes to read and no ASSAY_RPC_URL`); process.exit(2); }
  const put = cache.prepare(`INSERT OR REPLACE INTO outcomes VALUES (?, ?, ?, ?)`);
  const batches: string[][] = [];
  for (let i = 0; i < want.length; i += 100) batches.push(want.slice(i, i + 100));
  let done = 0;
  const work = async () => {
    for (let b = batches.shift(); b; b = batches.shift()) {
      const curves = b.map(curveOf);
      const res = await rpc("getMultipleAccounts", [curves, { encoding: "base64", dataSlice: { offset: 0, length: 49 }, commitment: "confirmed" }]);
      if (!Array.isArray(res?.value) || res.value.length !== b.length) throw new Error(`getMultipleAccounts: ${res?.value?.length} accounts for ${b.length} asked`);
      const states = res.value.map((a: any, i: number) => {
        if (!a) return "missing";
        const d = Buffer.from(a.data[0], "base64");
        if (a.owner !== PUMP || d.length < 49 || !d.subarray(0, 8).equals(DISC)) throw new Error(`${curves[i]} isn't a pump bonding curve (owner ${a.owner})`);
        return d[48] === 1 ? "graduated" : "open";
      }) as string[];
      cache.exec("BEGIN");
      states.forEach((state, i) => { put.run(b[i], curves[i], state, Date.now()); known.set(b[i], state); });
      cache.exec("COMMIT");
      done += b.length;
      if (done % 10_000 < 100) console.error(`  outcomes ${done}/${want.length}`);
    }
  };
  await Promise.all([work(), work(), work()]);
}

// ---- the numbers
const wilson = (k: number, n: number) => {
  if (!n) return null;
  const z = 1.96, p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { lo: +((c - m) / d).toFixed(5), hi: +((c + m) / d).toFixed(5) };
};
const rate = (xs: { mint: string }[]) => {
  const k = xs.filter((x) => known.get(x.mint) === "graduated").length, n = xs.filter((x) => known.get(x.mint) !== "missing").length;
  return { n, graduated: k, rate: n ? +(k / n).toFixed(5) : null, ci95: wilson(k, n) };
};
const checkNames = [...new Set(pop.flatMap((c) => (c.v.checks ?? []).map((x: any) => x.check)))].sort();
// Per check: graduation when it passed vs when it failed. Some checks write only failures (dev_holding: pure.ts adds it
// only when the dev sold over half), so a coin with no entry passed or wasn't asked; for those the comparison is failed
// vs every coin that didn't fail, and says so.
const byCheck = Object.fromEntries(checkNames.map((name) => {
  const res = (r: string) => pop.filter((c) => (c.v.checks ?? []).some((x: any) => x.check === name && x.result === r));
  const failed = new Set(res("fail").map((c) => c.mint));
  const pass = rate(res("pass")), fail = rate(res("fail")), unknown = rate(res("unknown")), notFailed = rate(pop.filter((c) => !failed.has(c.mint)));
  const failOnly = pass.n === 0 && fail.n > 0, base = failOnly ? notFailed : pass;
  return [name, { pass, fail, unknown, notFailed, compare: failOnly ? "not failed" : "pass",
    failShare: +(fail.n / Math.max(1, pass.n + fail.n + unknown.n)).toFixed(4),
    lift: base.rate != null && fail.rate ? +(base.rate / fail.rate).toFixed(2) : null }];
}));
// week by week (weeks start Monday, UTC): how many were judged, how many of those the trade feed couldn't support, how
// many of the rest were alive (outside the dark hours too: aliveShare), and how the population did
const weekOf = (ms: number) => { const d = new Date(ms); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const weeks = new Map<string, { judged: number; feedGaps: number; alive: number; darkHours: number; lit: number; litAlive: number; pop: { mint: string }[] }>();
const week = (h: number) => { const k = weekOf(h); let w = weeks.get(k); if (!w) weeks.set(k, (w = { judged: 0, feedGaps: 0, alive: 0, darkHours: 0, lit: 0, litAlive: 0, pop: [] })); return w; };
for (const [h, s] of hourList) {
  const w = week(h);
  w.judged += s.judged; w.alive += s.alive;
  if (dark.has(h)) w.darkHours++; else { w.lit += s.judged; w.litAlive += s.alive; }
}
for (const [h, n] of gapWeek) { const w = week(h); w.judged += n; w.feedGaps += n; }
for (const c of pop) weeks.get(weekOf(c.hour))!.pop.push(c);
const weekly = [...weeks].sort().map(([week, w]) => ({ week, judged: w.judged, feedGaps: w.feedGaps, alive: w.alive, darkHours: w.darkHours,
  aliveShare: w.lit ? +(w.litAlive / w.lit).toFixed(4) : null, ...rate(w.pop) }));
const pure = pop.filter((c) => c.v.pure === true), notPure = pop.filter((c) => c.v.pure !== true);   // everyone here is alive
const group = (ps: any[]) => {
  const old = ps.filter((p) => p.seen_ms < taken - MIN_AGE * DAY);
  return { n: ps.length, broke: ps.filter((p) => p.broke_ms).length, broke5: ps.filter((p) => p.broke_ms && p.broke_ms - p.seen_ms <= 300_000).length,
    brokeRate: ps.length ? +(ps.filter((p) => p.broke_ms).length / ps.length).toFixed(3) : null, broke5Ci: wilson(ps.filter((p) => p.broke_ms && p.broke_ms - p.seen_ms <= 300_000).length, ps.length),
    graduation: rate(old) };
};
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + "Z";
const out = {
  made: new Date().toISOString(), backupTaken: iso(taken), takenFrom: TAKEN != null ? "--taken" : "_backup", minAgeDays: MIN_AGE, controlShare: share,
  window: { from: rows.length ? iso(rows[0].seen_ms) : null, to: iso(taken - MIN_AGE * DAY) },
  judged: seenMint.size, feedGapsLeftOut: { ...gapsOut, alive: gapAlive }, aliveAt30s: coins.length, darkHoursLeftOut: ranges.map(([a, b]) => [iso(a), iso(b)]), darkCoinsLeftOut: coins.length - pop.length,
  population: pop.length, outcomes: { graduated: pop.filter((c) => known.get(c.mint) === "graduated").length, open: pop.filter((c) => known.get(c.mint) === "open").length, missing: pop.filter((c) => known.get(c.mint) === "missing").length },
  overall: rate(pop), pure: rate(pure), notPure: rate(notPure), pureLift: rate(pure).rate != null && rate(notPure).rate ? +((rate(pure).rate as number) / (rate(notPure).rate as number)).toFixed(2) : null,
  byCheck, posted: group(postedRows), control: group(controlRows), neither: posts.length - postedRows.length - controlRows.length,
  weekly, rpcCalls: calls,
};
writeFileSync(OUT, JSON.stringify(out, null, 1));
const pc = (x: number | null) => (x == null ? "—" : `${(x * 100).toFixed(2)}%`);
console.log(`window ${out.window.from} → ${out.window.to} · judged ${out.judged.toLocaleString()} · left out for the trade feed: before it reached the coin ${gapsOut.before_feed.toLocaleString()}, never delivered ${gapsOut.no_feed.toLocaleString()}, on a feed far behind ${gapsOut.judged_late.toLocaleString()} (${gapAlive} alive among all of these) · alive at 0:30 ${out.aliveAt30s.toLocaleString()} · dark hours left out: ${ranges.length} spans (${out.darkCoinsLeftOut} coins)`);
console.log(`population ${out.population.toLocaleString()} · graduated ${out.outcomes.graduated} · overall ${pc(out.overall.rate)} · pure ${pc(out.pure.rate)} (n ${out.pure.n}) vs not ${pc(out.notPure.rate)} · lift ${out.pureLift}`);
console.log(`dark: ${out.darkHoursLeftOut.map(([a, b]) => `${a.slice(5, 13)}→${b.slice(5, 13)}`).join(", ") || "none"}`);
for (const [k, v] of Object.entries(byCheck) as any) {
  const base = v.compare === "pass" ? v.pass : v.notFailed;
  console.log(`  ${k.padEnd(18)} ${v.compare === "pass" ? "pass" : "not failed"} ${pc(base.rate)} (n ${base.n}) · fail ${pc(v.fail.rate)} (n ${v.fail.n}) · lift ${v.lift ?? "—"}`);
}
for (const w of weekly) console.log(`  week ${w.week}  judged ${w.judged.toLocaleString().padStart(7)} · feed gaps ${w.feedGaps.toLocaleString().padStart(7)} · alive ${String(w.alive).padStart(5)} (${pc(w.aliveShare)} of the lit rest) · dark h ${String(w.darkHours).padStart(3)} · graduated ${pc(w.rate)} (n ${w.n})`);
console.log(`posted ${JSON.stringify(out.posted)}\ncontrol ${JSON.stringify(out.control)}\nrpc calls ${calls} → ${OUT}`);
