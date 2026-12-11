// The silent run: both feeds → coins → the pure checklist at min_age → Assay Office posts (or a held-out control) →
// the tape's 15-minute watch. Everything is written to data/assay.db for the week's analysis (src/report.ts).
//
//   npm run silent                     everything config/assay.yaml switches on
//   npm run silent -- --dry            prints posts, edits and comments instead of sending them
//   npm run silent -- --set feeds.websocket=false --set checks.links=false     any setting, for this run only
import { cfg, mod } from "./config.ts";
import { Coin, fundMemory, fundStats, fundingOf } from "./coin.ts";
import { cancelGrpc, feedStats, runGrpc, runWebsocket } from "./feeds.ts";
import { fetchMeta, metaStats } from "./meta.ts";
import { KNOWN, type Decoded, type Launch } from "./pump.ts";
import { evaluate, postText } from "./pure.ts";
import { rpcStats } from "./rpc.ts";
import { priceStats } from "./price.ts";
import { db, insCheck, insGap, insMetric, insPost, pruneTradesChunk, saveLaunch, saveTrade, setMeta, tradeAt, tradeBounds, tx } from "./store.ts";
import { firstKeep } from "./prune.ts";
import { isControl as isControlBy } from "./group.ts";

// 12-03: SQLite's default cache is 2 MB; against a large database on network storage nearly every index write was a disk
// read on the only thread. 128 MB keeps the hot index pages in memory (inside the service's memory limit; the API process keeps its own).
db.exec("PRAGMA cache_size = -131072");
import { onTrade, startWatch, tick, watches } from "./tape.ts";
import * as tg from "./telegram.ts";

const coins = new Map<string, Coin>();
const stats = { deadMc: 0, launches: 0, grpcLaunches: 0, heliusLaunches: 0, evaluated: 0, dead: 0, pure: 0, alive: 0, posted: 0, control: 0, capped: 0 };
const postTimes: number[] = [];
const CONTROL_SHARE = mod.controlShare;   // this share of pure coins is watched but not posted: the comparison set for H7
const isControl = (mint: string) => isControlBy(mint, CONTROL_SHARE);   // the same pick the site and the scorecard use

// ── launches ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const seenBy = new Map<string, { grpc?: number; helius?: number }>();
function onLaunch(l: Launch, source: "grpc" | "helius") {
  const s = seenBy.get(l.mint) ?? {};
  s[source] = l.seenMs; seenBy.set(l.mint, s);
  saveLaunch(l, source);
  source === "grpc" ? stats.grpcLaunches++ : stats.heliusLaunches++;
  if (coins.has(l.mint)) return;
  stats.launches++;
  const c = new Coin(l);
  coins.set(l.mint, c);
  if (mod.metadata) c.metaDone = fetchMeta(l.uri, l.mint).then((m) => { c.meta = m; setMeta.run(m.imageSha, JSON.stringify({ links: m.links, website: m.website, telegram: m.telegram, twitter: m.twitterShape }), l.mint); });
  setTimeout(() => judge(c).catch((e) => console.error(`[judge] ${l.mint}: ${e.message}`)), cfg.minAge);
}

// ── trades ───────────────────────────────────────────────────────────────────────────────────────────────────────────
let batch: Decoded[] = [];
function onTx(d: Decoded) {
  for (const l of d.launches) onLaunch(l, "grpc");
  for (const t of d.trades) {
    const c = coins.get(t.mint);
    if (!c) continue;
    c.add(t);
    // start tracing funders once a coin has three outside buyers: below that it can't pass the alive gate
    if (mod.funding && !c.tracing && c.age(t.seenMs) <= cfg.earlyWindow && c.early().length >= 3) {
      c.tracing = true;
      for (const h of c.early()) void fundingOf(h.wallet);
      void fundingOf(c.launch.signer);
    } else if (mod.funding && c.tracing && t.isBuy && c.age(t.seenMs) <= cfg.earlyWindow && !KNOWN[t.user] && !c.devWallets.has(t.user)) void fundingOf(t.user);
    const w = watches.get(t.mint);
    if (w) onTrade(w, t.seenMs);
  }
  batch.push(d);
}
setInterval(() => {
  if (!batch.length) return;
  const b = batch; batch = [];
  tx(() => { for (const d of b) for (const t of d.trades) { const c = coins.get(t.mint); saveTrade(t, !!c && c.age(t.seenMs) <= cfg.trackFor); } });
}, 1000);

// ── judgement at min_age ─────────────────────────────────────────────────────────────────────────────────────────────
async function judge(c: Coin) {
  const l = c.launch;
  if (c.early().length < 3) { stats.dead++; insCheck.run(l.mint, Date.now(), "t30", 0, JSON.stringify({ dead: true, buyers: c.early().length })); return; }
  // dead on arrival: still at (or back at) the curve's floor
  const mc = c.mc();
  if (mod.dead.enabled && mc != null && mc < mod.dead.mcUsd) {
    stats.dead++; stats.deadMc++;
    insCheck.run(l.mint, Date.now(), "t30", 0, JSON.stringify({ dead: true, reason: "mc", mcUsd: Math.round(mc), buyers: c.early().length }));
    return;
  }
  if (c.metaDone) await Promise.race([c.metaDone, new Promise((r) => setTimeout(r, 5000))]);
  const v = await evaluate(c);
  const at = Date.now();
  stats.evaluated++; if (v.pure) stats.pure++; if (v.alive) stats.alive++;
  insCheck.run(l.mint, at, "t30", +(v.pure && v.alive), JSON.stringify({ ...v, mcUsd: mc == null ? null : Math.round(mc) }));
  if (!v.pure || !v.alive) return;
  const text = postText(c, v, at);
  while (postTimes.length && at - postTimes[0] > 3_600_000) postTimes.shift();
  const capped = postTimes.length >= cfg.maxPostsPerHour;
  if (isControl(l.mint) || capped) {
    capped ? stats.capped++ : stats.control++;
    insPost.run(l.mint, at, null, null, text, capped ? "capped" : "control");
    if (mod.watch) startWatch(c, false, null, text, at);
    return;
  }
  const msg = await tg.post(cfg.channel, text);   // null when post.telegram is off
  postTimes.push(at); stats.posted++;
  insPost.run(l.mint, at, msg, null, text, msg == null ? "unposted" : "pure");
  if (mod.watch) startWatch(c, msg != null, msg, text, at);
  console.log(`[post] ${l.symbol} ${l.mint} at ${((at - l.seenMs) / 1000).toFixed(1)}s, ${v.independent} independent buyers`);
}

// ── housekeeping ─────────────────────────────────────────────────────────────────────────────────────────────────────
setInterval(() => { tick().catch((e) => console.error(`[tick] ${e.message}`)); }, 1000);
setInterval(() => {
  const now = Date.now();
  for (const [m, c] of coins) if (c.age(now) > cfg.trackFor && !watches.has(m)) coins.delete(m);
  // reconciliation: a launch one feed saw and the other didn't within 30 s (only when both feeds run)
  for (const [m, s] of seenBy) {
    if (!(mod.grpc && mod.websocket)) { seenBy.delete(m); continue; }
    const first = Math.min(s.grpc ?? Infinity, s.helius ?? Infinity);
    if (now - first < 30_000) continue;
    if (!s.grpc) insGap.run(now, "helius_only", m, "");
    else if (!s.helius) insGap.run(now, "grpc_only", m, "");
    seenBy.delete(m);
  }
}, 10_000);
let pruning = false;
async function pruneTrades() {
  if (pruning) return;
  pruning = true;
  try {
    const keep = firstKeep(tradeBounds.get() as { lo: number | null; hi: number | null } | undefined,
      (x) => tradeAt.get(x) as { id: number; seen: number } | undefined, Date.now() - mod.keepTradesDays * 86_400_000);
    if (keep == null) return;   // no trades at all
    // 2,000 rows a chunk, then back to the event loop: the stream keeps flowing while an hour's ~150k old rows go
    while (Number(pruneTradesChunk.run(keep, 2_000).changes) > 0) await new Promise((r) => setTimeout(r, 0));
  } catch (e) { console.error(`[prune] ${(e as Error).message}`); }
  finally { pruning = false; }
}
setInterval(() => void pruneTrades(), 3_600_000);
setInterval(() => {
  const m = { ...stats, coins: coins.size, watches: watches.size, feeds: feedStats, rpc: rpcStats, funding: { ...fundStats, memory: fundMemory() }, meta: metaStats, prices: priceStats, telegram: tg.tgStats, rssMb: Math.round(process.memoryUsage().rss / 1e6) };
  insMetric.run(Date.now(), JSON.stringify(m));
  console.log(`[${new Date().toISOString().slice(11, 19)}] launches ${stats.launches} (grpc ${stats.grpcLaunches}, helius ${stats.heliusLaunches}) · judged ${stats.evaluated} · dead ${stats.dead} (under $${mod.dead.mcUsd}: ${stats.deadMc}) · pure+alive ${stats.posted + stats.control + stats.capped} (posted ${stats.posted}, control ${stats.control}, capped ${stats.capped}) · meta ${metaStats.ok}/${metaStats.ok + metaStats.failed} · rpc ${rpcStats.calls} (429 ${rpcStats.throttled}) · watches ${watches.size} · ${m.rssMb} MB`);
}, 60_000);

// ── resume after a restart: rebuild the last 30 minutes of coins from disk, and the watches of their posts ──────────
function resume() {
  const since = Date.now() - cfg.trackFor;
  const ls = db.prepare(`SELECT * FROM launches WHERE seen_ms > ?`).all(since) as any[];
  for (const r of ls) {
    const l: Launch = { sig: r.sig, slot: r.slot, seenMs: r.seen_ms, mint: r.mint, curve: "", creator: r.creator, signer: r.signer, name: r.name,
      symbol: r.symbol, uri: r.uri, quoteMint: r.quote_mint, mayhem: !!r.mayhem, holderReward: !!r.holder_reward, cashback: !!r.cashback,
      creatorFeeBps: r.creator_fee_bps, depth: r.depth, tokenProgram: r.token_program, supply: BigInt(r.supply) };
    const c = new Coin(l);
    c.tracing = true; c.evaluated = true;
    for (const t of db.prepare(`SELECT * FROM trades WHERE mint = ? ORDER BY slot, seen_ms`).all(r.mint) as any[])
      c.add({ sig: t.sig, slot: t.slot, seenMs: t.seen_ms, mint: t.mint, user: t.user, isBuy: !!t.is_buy, tokens: BigInt(t.tokens), quote: BigInt(t.quote), price: t.price, ixName: t.ix }, true);
    coins.set(r.mint, c);
    if (c.age() < cfg.minAge) {       // not judged yet when the process stopped
      c.tracing = false; c.evaluated = false;
      if (mod.metadata) c.metaDone = fetchMeta(l.uri, l.mint).then((m) => { c.meta = m; });
      setTimeout(() => judge(c).catch((e) => console.error(`[judge] ${l.mint}: ${e.message}`)), cfg.minAge - c.age());
    }
  }
  let watched = 0;
  for (const p of db.prepare(`SELECT * FROM posts WHERE posted_ms > ?`).all(since) as any[]) {
    const c = coins.get(p.mint);
    if (!c || c.age() > cfg.minAge + cfg.watchFor) continue;
    const w = startWatch(c, p.channel_msg != null, p.channel_msg, p.text, p.posted_ms);
    w.pure = p.state !== "broken"; w.brokeReason = p.broke_reason; w.events = p.events ?? 0;
    for (const at of cfg.confirmAt) if (c.age() >= at) w.confirmed.add(at);   // past confirmations aren't sent late
    const kinds = new Set((db.prepare(`SELECT kind FROM timeline WHERE mint = ?`).all(p.mint) as any[]).map((x) => x.kind));
    if (kinds.has("dev_sold")) w.devSoldNoted = 1;
    if (kinds.has("bundle_selling")) w.bundleSoldNoted = true;
    watched++;
  }
  if (ls.length) console.log(`resumed ${ls.length} coins and ${watched} watches from disk`);
}

// ── start ────────────────────────────────────────────────────────────────────────────────────────────────────────────
resume();
await tg.init(cfg.channel);
const onoff = (b: boolean) => (b ? "on" : "off");
console.log(`assay silent run · config ${mod.file} · ${!mod.telegram ? "posting OFF" : tg.DRY ? "DRY (printing posts)" : `posting to ${cfg.channel}`}`);
console.log(`  feeds: grpc ${onoff(mod.grpc)}, websocket ${onoff(mod.websocket)} · funding ${onoff(mod.funding)} · metadata ${onoff(mod.metadata)} · watch ${onoff(mod.watch)} · control ${mod.controlShare * 100}%`);
console.log(`  checks off: ${Object.entries(mod.checks).filter(([, v]) => !v).map(([k]) => k).join(", ") || "none"} · min_age ${cfg.minAge / 1000}s · watch ${cfg.watchFor / 60_000}m`);
if (!mod.grpc && !mod.websocket) { console.error("both feeds are off: nothing to do (feeds.grpc / feeds.websocket in the config)"); process.exit(1); }
if (!mod.grpc) console.warn("feeds.grpc is off: launches only, no trades. Every coin will read as dead at 0:30.");
if (mod.grpc) void runGrpc(onTx);
// systemd's restart sends SIGTERM: cancel the gRPC stream first so the next process gets the slot at once (11-26)
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { cancelGrpc(); setTimeout(() => process.exit(0), 300); });
if (mod.websocket) void runWebsocket((d: Decoded) => { for (const l of d.launches) onLaunch(l, "helius"); });
