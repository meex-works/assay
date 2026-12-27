// The silent run: both feeds → coins → the pure checklist at min_age → Assay Office posts (or a held-out control) →
// the tape's 15-minute watch. Everything is written to data/assay.db for the week's analysis (src/report.ts).
//
//   npm run silent                     everything config/assay.yaml switches on
//   npm run silent -- --dry            prints posts, edits and comments instead of sending them
//   npm run silent -- --set feeds.websocket=false --set checks.links=false     any setting, for this run only
import { cfg, mod } from "./config.ts";
import { Coin, fundMemory, fundStats, fundingOf } from "./coin.ts";
import { cancelGrpc, feedStats, grpcSlots, runGrpc, runWebsocket } from "./feeds.ts";
import { fetchMeta, metaStats } from "./meta.ts";
import { KNOWN, type Decoded, type Launch } from "./pump.ts";
import { evaluate, postText } from "./pure.ts";
import { rpcStats } from "./rpc.ts";
import { priceStats } from "./price.ts";
import { db, insCheck, insGap, insMetric, insPost, pruneTradesChunk, saveLaunch, saveTrade, setMeta, tradeAt, tradeBounds, tx } from "./store.ts";
import { firstKeep, pacedPrune } from "./prune.ts";
import { chainClock, judgeWhen, reached, reconcile, verdictUpTo } from "./clock.ts";
import { isControl as isControlBy } from "./group.ts";

// 12-03: SQLite's default cache is 2 MB; against a large database on network storage nearly every index write was a disk
// read on the only thread. 128 MB keeps the hot index pages in memory (inside the service's memory limit; the API process keeps its own).
db.exec("PRAGMA cache_size = -131072");
import { handOver, onTrade, startWatch, tick, watches, type Watch } from "./tape.ts";
import { stayPure } from "./stay.ts";
import * as tg from "./telegram.ts";

const coins = new Map<string, Coin>();
const stats = { deadMc: 0, launches: 0, grpcLaunches: 0, heliusLaunches: 0, evaluated: 0, dead: 0, pure: 0, alive: 0, posted: 0, control: 0, capped: 0, behind: 0, late: 0, brokeInWait: 0 };
const postTimes: number[] = [];
const CONTROL_SHARE = mod.controlShare;   // this share of pure coins is watched but not posted: the comparison set for H7
const isControl = (mint: string) => isControlBy(mint, CONTROL_SHARE);   // the same pick the site and the scorecard use

// ── launches ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const seenBy = new Map<string, { grpc?: number; helius?: number; slot: number }>();
let heliusSlot = 0;   // the newest launch slot Helius has shown: how far behind the trade feed is, in the per-minute metric
const chain = chainClock();   // Helius's slots by time: the slot a coin's first 30 s end at (src/clock.ts)
function onLaunch(l: Launch, source: "grpc" | "helius") {
  // one reconciliation per launch: a copy that comes after its launch was reconciled (a stream over 10 min late) starts no
  // second one, or a helius_only would be followed by a grpc_only for the same mint
  const s = seenBy.get(l.mint);
  if (s) s[source] = l.seenMs;
  else if (!coins.has(l.mint)) seenBy.set(l.mint, { slot: l.slot, [source]: l.seenMs });
  saveLaunch(l, source);
  source === "grpc" ? stats.grpcLaunches++ : stats.heliusLaunches++;
  if (source === "helius" && l.slot > heliusSlot) heliusSlot = l.slot;
  if (source === "helius") chain.saw(l.slot, l.seenMs);
  const known = coins.get(l.mint);
  if (known) { if (source === "grpc") known.feedMs ??= l.seenMs; return; }   // set once: a replayed copy never moves the clock
  stats.launches++;
  const c = new Coin(l);
  if (source === "grpc") c.feedMs = l.seenMs;
  coins.set(l.mint, c);
  if (mod.metadata) c.metaDone = fetchMeta(l.uri, l.mint).then((m) => { c.meta = m; setMeta.run(m.imageSha, JSON.stringify({ links: m.links, website: m.website, telegram: m.telegram, twitter: m.twitterShape }), l.mint); });
  scheduleJudge(c);
}

// ── when to judge: on the trade feed's clock (src/clock.ts) ──────────────────────────────────────────────────────────
// The judge waits until the feed has delivered the chain's first min_age after the launch, read off Helius's slots by
// time (chainClock); windowSlots 60 is the floor, and all there is without Helius (~13 s of chain at the ~214 ms slots
// measured 12-08→12-11). Slots the feed never delivered are the holes' job.
const JUDGE = { minAge: cfg.minAge, maxWait: 10 * 60_000, windowSlots: 60, poll: 1000 };
const PAST_SLOTS = 10;         // a feed this far past a launch's slot without its copy missed it (the gaps loop)
const LATE_POST_MS = 60_000;   // judging started this long after the first sighting: the verdict is kept, but not posted
const feedSlot = () => (mod.grpc ? feedStats.grpc.maxSlot : Infinity);   // no trade feed: judge on the first sighting, as before
function scheduleJudge(c: Coin) {
  const now = Date.now(), at = feedSlot();
  c.feedMs = reached({ seenMs: c.launch.seenMs, feedMs: c.feedMs, slot: c.launch.slot }, now, at);
  const w = judgeWhen({ seenMs: c.launch.seenMs, feedMs: c.feedMs, slot: c.launch.slot }, now, at, JUDGE, grpcSlots.holes, chain);
  // the stream jumped over some of its trades (a subscription at the tip): they never come, so no verdict
  if ("skipped" in w) { stats.behind++; insGap.run(Date.now(), "feed_behind", c.launch.mint, "skipped"); return; }
  if ("giveUp" in w) { stats.behind++; insGap.run(Date.now(), "feed_behind", c.launch.mint, ""); return; }
  if ("wait" in w) { setTimeout(() => scheduleJudge(c), w.wait); return; }
  // the verdict counts the chain's first min_age by slot (verdictUpTo); with no trade feed, or nothing from Helius to
  // time the coin by, what has reached us
  judge(c, mod.grpc ? verdictUpTo(c.launch.slot, JUDGE, chain) : null).catch((e) => console.error(`[judge] ${c.launch.mint}: ${e.message}`));
}

// ── trades ───────────────────────────────────────────────────────────────────────────────────────────────────────────
let batch: Decoded[] = [];
function onTx(d: Decoded) {
  for (const l of d.launches) onLaunch(l, "grpc");
  for (const t of d.trades) {
    const c = coins.get(t.mint);
    if (!c) continue;
    c.feedMs ??= t.seenMs;   // a trade of the coin: the feed has reached its launch, even with the launch's copy dropped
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
async function judge(c: Coin, upTo: number | null) {
  // the coin as of the end of its first min_age by slot (Coin.window), or as it stands with nothing to time it by
  const l = c.launch, started = Date.now(), w = upTo == null ? c : c.window(upTo), win = upTo == null ? {} : { upToSlot: upTo };
  if (w.early().length < 3) { stats.dead++; insCheck.run(l.mint, Date.now(), "t30", 0, JSON.stringify({ dead: true, buyers: w.early().length, ...win })); return; }
  // dead on arrival: still at (or back at) the curve's floor, as the coin stands
  const mc = c.mc();
  if (mod.dead.enabled && mc != null && mc < mod.dead.mcUsd) {
    stats.dead++; stats.deadMc++;
    insCheck.run(l.mint, Date.now(), "t30", 0, JSON.stringify({ dead: true, reason: "mc", mcUsd: Math.round(mc), buyers: w.early().length, ...win }));
    return;
  }
  if (c.metaDone) await Promise.race([c.metaDone, new Promise((r) => setTimeout(r, 5000))]);
  w.meta = c.meta;   // set on the coin when the fetch lands, which may be after the view was taken
  const v = await evaluate(w, c);   // the view's buyers; the dev's position as it stands
  const at = Date.now();
  stats.evaluated++; if (v.pure) stats.pure++; if (v.alive) stats.alive++;
  insCheck.run(l.mint, at, "t30", +(v.pure && v.alive), JSON.stringify({ ...v, mcUsd: mc == null ? null : Math.round(mc), ...win }));
  if (!v.pure || !v.alive) return;
  // judged late (the trade feed was behind): the verdict stands, but a post now would send readers in minutes late.
  // No post row for either group, so posted and held-back lose late coins alike (the groups are picked by the hash,
  // src/group.ts); the gap row keeps the delay. Measured from when judging started: a slow evaluate (funding lookups)
  // never holds back a coin judged on time.
  if (started - l.seenMs > cfg.minAge + LATE_POST_MS) {
    stats.late++;
    insGap.run(at, "judged_late", l.mint, `${Math.round((started - l.seenMs) / 1000)}s`);
    return;
  }
  const early = w.early().map((h) => h.wallet);   // the watch's late buyers are those after the verdict's window
  // stay_pure_for (src/stay.ts): watched unposted through the wait, then the checklist again on the coin as it stands.
  // Before the group is picked, so a coin that breaks in the wait is in neither group: a `broke_before_post` gap.
  let post = v, postAt = at, watch: Watch | null = null;
  if (cfg.stayPureFor > 0) {
    watch = mod.watch ? startWatch(c, false, null, postText(c, v, at), at, early) : null;
    const s = await stayPure({ stayFor: cfg.stayPureFor, watch, recheck: async () => {
      const mcNow = c.mc();
      if (mod.dead.enabled && mcNow != null && mcNow < mod.dead.mcUsd) return { dead: `market cap about $${Math.round(mcNow)}` };
      return evaluate(w, c);
    } });
    if (!s.ok) {
      stats.brokeInWait++;
      if (watch) watch.done = true;   // its break is on the timeline; nothing after it is posted or threaded
      insGap.run(Date.now(), "broke_before_post", l.mint, s.reason.slice(0, 300));
      return;
    }
    post = s.verdict; postAt = Date.now();
  }
  const text = postText(c, post, postAt);
  while (postTimes.length && postAt - postTimes[0] > 3_600_000) postTimes.shift();
  const capped = postTimes.length >= cfg.maxPostsPerHour;
  if (isControl(l.mint) || capped) {
    capped ? stats.capped++ : stats.control++;
    insPost.run(l.mint, postAt, null, null, text, capped ? "capped" : "control");
    if (watch) await handOver(watch, null, text);
    else if (mod.watch) startWatch(c, false, null, text, postAt, early);
    return;
  }
  let msg: number | null;
  try { msg = await tg.post(cfg.channel, text); }   // null when post.telegram is off
  catch (e) { if (watch) watch.done = true; throw e; }   // no post row: the wait's watch ends with it
  postTimes.push(postAt); stats.posted++;
  insPost.run(l.mint, postAt, msg, null, text, msg == null ? "unposted" : "pure");
  // the wait's watch carries on as the post's; a break while the post was being sent is applied to it now
  if (watch) await handOver(watch, msg, text);
  else if (mod.watch) startWatch(c, msg != null, msg, text, postAt, early);
  console.log(`[post] ${l.symbol} ${l.mint} at ${((postAt - l.seenMs) / 1000).toFixed(1)}s, ${post.independent} independent buyers`);
}

// ── housekeeping ─────────────────────────────────────────────────────────────────────────────────────────────────────
setInterval(() => { tick().catch((e) => console.error(`[tick] ${e.message}`)); }, 1000);
setInterval(() => {
  const now = Date.now();
  for (const [m, c] of coins) if (c.age(now) > cfg.trackFor && !watches.has(m)) coins.delete(m);
  // reconciliation: a launch one feed saw and the other didn't within 30 s (only when both feeds run)
  for (const [m, s] of seenBy) {
    if (!(mod.grpc && mod.websocket)) { seenBy.delete(m); continue; }
    const r = reconcile(s, now, feedStats.grpc.maxSlot, { grace: 30_000, maxWait: JUDGE.maxWait, pastSlots: PAST_SLOTS });
    if (r === "wait") continue;
    if (r !== "both") insGap.run(now, r, m, "");
    seenBy.delete(m);
  }
}, 10_000);
let pruning = false;
const pruneStats = { deleted: 0, maxChunkMs: 0 };   // in the per-minute metric; maxChunkMs is the longest hold since the last one
async function pruneTrades() {
  if (pruning) return;
  pruning = true;
  try {
    const keep = firstKeep(tradeBounds.get() as { lo: number | null; hi: number | null } | undefined,
      (x) => tradeAt.get(x) as { id: number; seen: number } | undefined, Date.now() - mod.keepTradesDays * 86_400_000);
    if (keep == null) return;   // no trades at all
    // a little every minute (src/prune.ts): 100 rows a chunk, resting twice as long as each took, at most 20 s a run
    const chunk = () => {
      const t = performance.now(), n = Number(pruneTradesChunk.run(keep, 100).changes);
      pruneStats.maxChunkMs = Math.max(pruneStats.maxChunkMs, Math.round(performance.now() - t));
      return n;
    };
    pruneStats.deleted += (await pacedPrune(chunk, { budgetMs: 20_000, minRestMs: 25 })).deleted;
  } catch (e) { console.error(`[prune] ${(e as Error).message}`); }
  finally { pruning = false; }
}
setInterval(() => void pruneTrades(), 60_000);
setInterval(() => {
  const m = { ...stats, coins: coins.size, watches: watches.size, feeds: feedStats, behindSlots: mod.grpc && heliusSlot ? Math.max(0, heliusSlot - feedStats.grpc.maxSlot) : null, prune: { ...pruneStats }, rpc: rpcStats, funding: { ...fundStats, memory: fundMemory() }, meta: metaStats, prices: priceStats, telegram: tg.tgStats, rssMb: Math.round(process.memoryUsage().rss / 1e6) };
  insMetric.run(Date.now(), JSON.stringify(m));
  pruneStats.maxChunkMs = 0;
  console.log(`[${new Date().toISOString().slice(11, 19)}] launches ${stats.launches} (grpc ${stats.grpcLaunches}, helius ${stats.heliusLaunches}) · judged ${stats.evaluated} · dead ${stats.dead} (under $${mod.dead.mcUsd}: ${stats.deadMc}) · pure+alive ${stats.posted + stats.control + stats.capped} (posted ${stats.posted}, control ${stats.control}, capped ${stats.capped}) · late ${stats.late} · broke in the wait ${stats.brokeInWait} · behind ${stats.behind} (${m.behindSlots ?? "-"} slots) · prune ${m.prune.maxChunkMs} ms · meta ${metaStats.ok}/${metaStats.ok + metaStats.failed} · rpc ${rpcStats.calls} (429 ${rpcStats.throttled}) · watches ${watches.size} · ${m.rssMb} MB`);
}, 60_000);

// ── resume after a restart: rebuild the last 30 minutes of coins from disk, and the watches of their posts ──────────
/** Returns the last saved trade's slot: the new stream starts past it (src/feeds.ts). */
function resume(): number {
  const since = Date.now() - cfg.trackFor;
  const ls = db.prepare(`SELECT * FROM launches WHERE seen_ms > ?`).all(since) as any[];
  // a verdict is a t30 check row. A coin without one, younger than maxWait, was still waiting (on its 30 s, or on a trade
  // feed behind). Older ones already have their feed_behind gap, or their judge failed (logged).
  const judged = new Set((db.prepare(`SELECT mint FROM checks WHERE at_ms > ? AND stage = 't30'`).all(since) as any[]).map((x) => x.mint));
  for (const g of db.prepare(`SELECT sig FROM gaps WHERE at_ms > ? AND kind = 'feed_behind'`).all(since) as any[]) judged.add(g.sig);   // settled as a gap
  const waiting = (r: { mint: string; seen_ms: number }) => !judged.has(r.mint) && Date.now() - r.seen_ms < JUDGE.maxWait;
  // The new stream starts at the tip: the trades between the old stream's last saved one and the new stream's first never
  // come. A waiting coin's verdict would read across them (its first 30 s span the restart), so with a trade feed each
  // one gets a feed_behind gap, never a verdict with a hole in it (12-13 reviews; the first one judged again any coin
  // whose first 60 slots were saved, but the verdict reads ~140). Without one, a coin is judged again as before.
  const lastSaved = mod.grpc ? ((db.prepare(`SELECT slot FROM trades WHERE rowid = (SELECT MAX(rowid) FROM trades)`).get() as { slot: number } | undefined)?.slot ?? 0) : Infinity;
  let rejudged = 0, holed = 0;
  for (const r of ls) {
    const l: Launch = { sig: r.sig, slot: r.slot, seenMs: r.seen_ms, mint: r.mint, curve: "", creator: r.creator, signer: r.signer, name: r.name,
      symbol: r.symbol, uri: r.uri, quoteMint: r.quote_mint, mayhem: !!r.mayhem, holderReward: !!r.holder_reward, cashback: !!r.cashback,
      creatorFeeBps: r.creator_fee_bps, depth: r.depth, tokenProgram: r.token_program, supply: BigInt(r.supply) };
    const c = new Coin(l);
    const ts = db.prepare(`SELECT * FROM trades WHERE mint = ? ORDER BY slot, seen_ms`).all(r.mint) as any[];
    // the clock (src/clock.ts) isn't saved: the stream's copy of the launch, else its first trade, else the first sighting
    c.feedMs = r.grpc_ms ?? ts.reduce((a, t) => Math.min(a, t.seen_ms), Infinity);
    if (c.feedMs === Infinity) c.feedMs = r.seen_ms;
    c.tracing = true; c.evaluated = true;
    for (const t of ts)
      c.add({ sig: t.sig, slot: t.slot, seenMs: t.seen_ms, mint: t.mint, user: t.user, isBuy: !!t.is_buy, tokens: BigInt(t.tokens), quote: BigInt(t.quote), price: t.price, ixName: t.ix }, true);
    coins.set(r.mint, c);
    if (!waiting(r)) continue;
    if (mod.grpc) { stats.behind++; holed++; insGap.run(Date.now(), "feed_behind", l.mint, "restart"); continue; }
    rejudged++;
    c.tracing = false; c.evaluated = false;
    if (mod.metadata) c.metaDone = fetchMeta(l.uri, l.mint).then((m) => { c.meta = m; });
    scheduleJudge(c);
  }
  if (rejudged || holed) console.log(`resume: ${rejudged} coins judged from disk, ${holed} left as feed_behind gaps (their trades span the restart)`);
  // judged pure and alive, but not posted or held back when the process stopped (in the stay_pure_for wait, or its post
  // in flight): it never will be now, so it's in neither group, and the gap says why (light review 12-27)
  const cut = db.prepare(`SELECT c.mint FROM checks c WHERE c.at_ms > ? AND c.stage = 't30' AND c.pure = 1
      AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.mint = c.mint)
      AND NOT EXISTS (SELECT 1 FROM gaps g WHERE g.sig = c.mint AND g.kind IN ('judged_late', 'broke_before_post', 'restart_before_post'))`).all(since) as { mint: string }[];
  for (const r of cut) insGap.run(Date.now(), "restart_before_post", r.mint, "");
  if (cut.length) console.log(`resume: ${cut.length} pure coins were waiting to be posted: restart_before_post gaps`);
  let watched = 0;
  const verdict = db.prepare(`SELECT result_json, at_ms FROM checks WHERE mint = ? AND stage = 't30' ORDER BY at_ms DESC LIMIT 1`);
  for (const p of db.prepare(`SELECT * FROM posts WHERE posted_ms > ?`).all(since) as any[]) {
    const c = coins.get(p.mint);
    // watches run on the launch's own time, like src/tape.ts (not the coin's trade clock)
    const sinceLaunch = c ? Date.now() - c.launch.seenMs : Infinity;
    if (!c || sinceLaunch > cfg.minAge + cfg.watchFor) continue;
    const v = verdict.get(p.mint) as { result_json: string; at_ms: number } | undefined;
    const upTo = JSON.parse(v?.result_json ?? "{}").upToSlot;   // its view, as judged
    // judged at the verdict, as the live watch is (with stay_pure_for the post comes after it)
    const w = startWatch(c, p.channel_msg != null, p.channel_msg, p.text, v?.at_ms ?? p.posted_ms, (upTo == null ? c : c.window(upTo)).early().map((h) => h.wallet));
    w.pure = p.state !== "broken"; w.brokeReason = p.broke_reason; w.events = p.events ?? 0;
    for (const at of cfg.confirmAt) if (sinceLaunch >= at) w.confirmed.add(at);   // past confirmations aren't sent late
    const kinds = new Set((db.prepare(`SELECT kind FROM timeline WHERE mint = ?`).all(p.mint) as any[]).map((x) => x.kind));
    if (kinds.has("dev_sold")) w.devSoldNoted = 1;
    if (kinds.has("bundle_selling")) w.bundleSoldNoted = true;
    watched++;
  }
  if (ls.length) console.log(`resumed ${ls.length} coins and ${watched} watches from disk`);
  return lastSaved;
}

// ── start ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const savedSlot = resume();
await tg.init(cfg.channel);
const onoff = (b: boolean) => (b ? "on" : "off");
console.log(`assay silent run · config ${mod.file} · ${!mod.telegram ? "posting OFF" : tg.DRY ? "DRY (printing posts)" : `posting to ${cfg.channel}`}`);
console.log(`  feeds: grpc ${onoff(mod.grpc)}, websocket ${onoff(mod.websocket)} · funding ${onoff(mod.funding)} · metadata ${onoff(mod.metadata)} · watch ${onoff(mod.watch)} · control ${mod.controlShare * 100}%`);
console.log(`  checks off: ${Object.entries(mod.checks).filter(([, v]) => !v).map(([k]) => k).join(", ") || "none"} · min_age ${cfg.minAge / 1000}s · watch ${cfg.watchFor / 60_000}m`);
if (!mod.grpc && !mod.websocket) { console.error("both feeds are off: nothing to do (feeds.grpc / feeds.websocket in the config)"); process.exit(1); }
if (!mod.grpc) console.warn("feeds.grpc is off: launches only, no trades. Every coin will read as dead at 0:30.");
if (mod.grpc) void runGrpc(onTx, savedSlot);
// systemd's restart sends SIGTERM: cancel the gRPC stream first so the next process gets the slot at once (11-26)
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { cancelGrpc(); setTimeout(() => process.exit(0), 300); });
if (mod.websocket) void runWebsocket((d: Decoded) => { for (const l of d.launches) onLaunch(l, "helius"); });
