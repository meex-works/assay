// A coin in its first minutes: every trade, every wallet's net position, and the funding behind its buyers.
import { cfg, mod } from "./config.ts";
import { KNOWN, type Launch, type Trade } from "./pump.ts";
import { funderOf, rpc, type Funding } from "./rpc.ts";
import { bumpEarly, funderCoins, getHub, getWallet, insEarly, setFunder, setHub } from "./store.ts";
import type { Meta } from "./meta.ts";
import { mcUsd } from "./price.ts";
import { Lookups } from "./lookups.ts";
import { clockOf } from "./clock.ts";

export type Holder = { wallet: string; firstMs: number; firstSlotOffset: number; bought: bigint; sold: bigint; peak: bigint; buyQuote: bigint };

// ── funding, cached across coins (the cross-coin index in miniature) ───────────────────────────────────────────────
// 🔴 The answers live in SQLite (wallets.funder, hubs). Memory holds only lookups in flight and recent failures (lookups.ts):
// the old per-wallet memos grew with every holder and ran the heap out about once a day (12-01 → 12-03).
const RETRY_MS = 10 * 60_000;                 // a failed lookup is retried after this, not on every call
const HUB_RECHECK_MS = 7 * 86_400_000;        // a hub verdict is good for a week
const fundLookups = new Lookups<Funding>(RETRY_MS);
const hubLookups = new Lookups<boolean>(RETRY_MS);
export const fundStats = { lookups: 0, cached: 0, hubChecks: 0, hubCached: 0 };
/** What the lookups hold in memory now (in flight, recent failures): should stay small however long assay runs. */
export const fundMemory = () => ({ funding: fundLookups.size, hubs: hubLookups.size });

const none = (): Funding => ({ class: null, funder: null, firstActiveS: null });
export function fundingOf(wallet: string): Promise<Funding> {
  if (!mod.funding) return Promise.resolve(none());   // funding: false — no lookups, no funder-based rules
  const row = getWallet.get(wallet) as any;
  if (row?.checked_ms) { fundStats.cached++; return Promise.resolve({ class: row.class, funder: row.funder, firstActiveS: row.first_active_s }); }
  return fundLookups.get(wallet, () => {
    fundStats.lookups++;
    return funderOf(wallet).then((f) => { setFunder.run(wallet, f.class, f.funder, f.firstActiveS, Date.now()); return f; });
  }, none);
}

/**
 * Is a funder a hub (an exchange or a router: thousands of transactions an hour)? Wallets funded by the same hub are not
 * linked by it. A full page of signatures spanning under 6 hours = hub. The verified disperser (0.1 tx/min) isn't one.
 * The verdict is kept in SQLite for a week (it used to be redone after every restart); a failed check answers the last
 * verdict, or "not a hub" when there is none.
 */
export function isHub(funder: string): Promise<boolean> {
  const row = getHub.get(funder) as any;
  if (row && Date.now() - row.checked_ms < HUB_RECHECK_MS) { fundStats.hubCached++; return Promise.resolve(!!row.is_hub); }
  const last = row ? !!row.is_hub : false;
  return hubLookups.get(funder, () => {
    fundStats.hubChecks++;
    return rpc<{ blockTime: number | null }[]>("getSignaturesForAddress", [funder, { limit: 1000 }]).then((s) => {
      const t = s.map((x) => x.blockTime ?? 0);
      const hub = s.length >= 1000 && Math.max(...t) - Math.min(...t) < 6 * 3600;
      setHub.run(funder, +hub, Date.now());
      return hub;
    });
  }, () => last);
}

export function isDisperser(funder: string): boolean {
  return ((funderCoins.get(funder, cfg.disperserCoins) as any)?.n ?? 0) >= cfg.disperserCoins;
}

// ── the coin ────────────────────────────────────────────────────────────────────────────────────────────────────────
export class Coin {
  launch: Launch;
  holders = new Map<string, Holder>();
  trades: Trade[] = [];
  firstPrice = 0;
  lastPrice = 0;
  meta: Meta | null = null;
  metaDone: Promise<void> | null = null;
  tracing = false;            // funder lookups started for this coin's early buyers
  evaluated = false;
  devWallets: Set<string>;
  feedMs: number | null = null;   // when the trade feed reached the launch (src/clock.ts): trades are timed from here
  upToSlot: number | null = null;   // a verdict's view (window()): the last slot of the chain's first min_age it counts

  constructor(l: Launch) {
    this.launch = l;
    this.devWallets = new Set([l.creator, l.signer]);
  }

  /** The time trades are measured from (src/clock.ts). */
  clock() { return clockOf({ seenMs: this.launch.seenMs, feedMs: this.feedMs }); }
  age(ms = Date.now()) { return ms - this.clock(); }
  share(tokens: bigint) { return Number((tokens * 1_000_000n) / this.launch.supply) / 1_000_000; }
  net(w: string) { const h = this.holders.get(w); return h ? h.bought - h.sold : 0n; }

  add(t: Trade, replay = false) {
    this.trades.push(t);
    if (t.price) { if (!this.firstPrice) this.firstPrice = t.price; this.lastPrice = t.price; }
    let h = this.holders.get(t.user);
    if (!h) {
      h = { wallet: t.user, firstMs: t.seenMs, firstSlotOffset: t.slot - this.launch.slot, bought: 0n, sold: 0n, peak: 0n, buyQuote: 0n };
      this.holders.set(t.user, h);
      if (!replay && t.isBuy && t.seenMs - this.clock() <= cfg.earlyWindow && !KNOWN[t.user]) {
        insEarly.run(this.launch.mint, t.user, t.seenMs, h.firstSlotOffset);
        bumpEarly.run(t.user);
      }
    }
    if (t.isBuy) { h.bought += t.tokens; h.buyQuote += t.quote; } else h.sold += t.tokens;
    const n = h.bought - h.sold;
    if (n > h.peak) h.peak = n;
  }

  /** Buyers other than the dev and known program agents. */
  buyers(until = Infinity): Holder[] {
    return [...this.holders.values()].filter((h) => h.bought > 0n && !this.devWallets.has(h.wallet) && !KNOWN[h.wallet] && h.firstMs - this.clock() <= until);
  }
  /** The first buyers: within `earlyWindow` of the coin's clock, by arrival; in a verdict's view, every buyer in it. */
  early(): Holder[] { return this.upToSlot == null ? this.buyers(cfg.earlyWindow) : this.buyers(); }
  /**
   * The coin as the chain had it at the end of `upToSlot`: its trades in that slot and before, however late the feed
   * delivered them, and none after. A verdict takes its first buyers from this, so they're the chain's first min_age
   * whatever the feed did (src/clock.ts verdictUpTo), and none that arrive while it runs. Writes nothing.
   */
  window(upToSlot: number): Coin {
    const v = new Coin(this.launch);
    v.devWallets = this.devWallets; v.feedMs = this.feedMs; v.meta = this.meta; v.metaDone = this.metaDone; v.upToSlot = upToSlot;
    for (const t of this.trades) if (t.slot <= upToSlot) v.add(t, true);
    return v;
  }
  devNet(): bigint { let n = 0n; for (const w of this.devWallets) n += this.net(w); return n; }
  devBought(): bigint { let n = 0n; for (const w of this.devWallets) n += this.holders.get(w)?.bought ?? 0n; return n; }
  /** Market cap in USD at the last trade; null until there's a trade and a USD price for the quote coin. */
  mc(): number | null { return mcUsd(this.lastPrice, this.launch.supply, this.launch.quoteMint); }
  knownShare(): number { let n = 0n; for (const w of Object.keys(KNOWN)) n += this.net(w); return this.share(n); }
}

export type Cluster = { kind: "creator_funded" | "shared_funder" | "same_slot_fresh" | "funded_together"; wallets: string[]; share: number; funder?: string; spreadS?: number };

/**
 * Group a set of buyers into clusters, each a candidate bundle. Shared funders alone miss bundles funded from separate
 * sources, and timing alone misses patient ones (both verified on mainnet), so every rule runs.
 */
export async function clusters(c: Coin, hs: Holder[], opts: { sameSlot: boolean }): Promise<Cluster[]> {
  const fs = new Map<string, Funding>();
  await Promise.all(hs.map(async (h) => fs.set(h.wallet, await fundingOf(h.wallet))));
  const shareOf = (ws: string[]) => c.share(ws.reduce((a, w) => a + (c.net(w) > 0n ? c.net(w) : 0n), 0n));
  const out: Cluster[] = [];
  // 1. funded by the dev
  const byDev = hs.filter((h) => { const f = fs.get(h.wallet)?.funder; return f && c.devWallets.has(f); }).map((h) => h.wallet);
  if (byDev.length) out.push({ kind: "creator_funded", wallets: byDev, share: shareOf(byDev) });
  // 2. a shared funder that isn't a hub
  const byFunder = new Map<string, string[]>();
  for (const h of hs) { const f = fs.get(h.wallet)?.funder; if (f && !c.devWallets.has(f)) byFunder.set(f, [...(byFunder.get(f) ?? []), h.wallet]); }
  for (const [f, ws] of byFunder) if (ws.length >= 2 && !(await isHub(f))) out.push({ kind: "shared_funder", wallets: ws, share: shareOf(ws), funder: f });
  // fresh = first active less than an hour before its first buy, and not a busy wallet
  const fresh = hs.filter((h) => { const f = fs.get(h.wallet); return f?.class !== "busy" && f?.firstActiveS != null && h.firstMs / 1000 - f.firstActiveS < cfg.freshWallet / 1000; });
  // 3. fresh wallets buying in the launch's first slots (any wallets, when funding lookups are off)
  if (opts.sameSlot) {
    const ss = (mod.funding ? fresh : hs.filter((h) => !KNOWN[h.wallet])).filter((h) => h.firstSlotOffset <= 2).map((h) => h.wallet);
    if (ss.length >= 2) out.push({ kind: "same_slot_fresh", wallets: ss, share: shareOf(ss) });
  }
  // 4. fresh wallets funded within a few minutes of each other. Three or more: two fresh wallets funded minutes apart
  //    happens by chance at pump's volume, three is a pattern. (Tunable; the silent week records every cluster.)
  const timed = fresh.map((h) => ({ w: h.wallet, t: fs.get(h.wallet)!.firstActiveS! })).sort((a, b) => a.t - b.t);
  let run: typeof timed = [];
  const flush = () => {
    if (run.length >= 3) out.push({ kind: "funded_together", wallets: run.map((x) => x.w), share: shareOf(run.map((x) => x.w)), spreadS: run[run.length - 1].t - run[0].t });
    run = [];
  };
  for (const x of timed) { if (run.length && x.t - run[run.length - 1].t > cfg.fundedTogether / 1000) flush(); run.push(x); }
  flush();
  return out;
}
