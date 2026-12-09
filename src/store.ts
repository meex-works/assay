// SQLite store for the silent run. Everything the week's analysis needs is written here: every launch, the trades of
// each coin's first 30 minutes, a running summary of every wallet, every check evaluation, every post and edit, and
// every gap between the two feeds. Postgres replaces it once there's more than one process.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import type { Launch, Trade } from "./pump.ts";

import { dirname } from "node:path";
import { mod } from "./config.ts";
import { PRUNE_CHUNK_SQL, TRADE_AT_SQL, TRADE_BOUNDS_SQL } from "./prune.ts";

mkdirSync(dirname(mod.dbPath), { recursive: true });
export const db = new DatabaseSync(mod.dbPath);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS launches (
  mint TEXT PRIMARY KEY, sig TEXT, slot INTEGER, seen_ms INTEGER, creator TEXT, signer TEXT, name TEXT, symbol TEXT,
  uri TEXT, quote_mint TEXT, mayhem INTEGER, holder_reward INTEGER, cashback INTEGER, creator_fee_bps INTEGER,
  depth INTEGER, token_program TEXT, supply TEXT, grpc_ms INTEGER, helius_ms INTEGER,
  image_sha TEXT, meta_json TEXT,
  sym_n TEXT GENERATED ALWAYS AS (lower(replace(replace(symbol, '$', ''), ' ', ''))) VIRTUAL,
  name_n TEXT GENERATED ALWAYS AS (lower(replace(replace(replace(name, '$', ''), ' ', ''), '.', ''))) VIRTUAL
);
CREATE INDEX IF NOT EXISTS launches_sym_n ON launches(sym_n, seen_ms);
CREATE INDEX IF NOT EXISTS launches_name_n ON launches(name_n, seen_ms);
CREATE INDEX IF NOT EXISTS launches_creator ON launches(creator, seen_ms);
-- 12-03: creatorLaunches asks (creator = ? OR signer = ?); with no signer index SQLite scanned all 1.2M launches, 40.9 s a
-- call on the server, once per judged coin, on assay's only thread. That stall tripped the 30 s stream watchdog, lost launches
-- on the replay and backed the stream up into memory until the heap ran out (the daily crash). Built once at startup.
CREATE INDEX IF NOT EXISTS launches_signer ON launches(signer, seen_ms);
CREATE INDEX IF NOT EXISTS launches_uri ON launches(uri);
CREATE INDEX IF NOT EXISTS launches_image ON launches(image_sha);
CREATE TABLE IF NOT EXISTS trades (
  sig TEXT, mint TEXT, slot INTEGER, seen_ms INTEGER, user TEXT, is_buy INTEGER, tokens TEXT, quote TEXT, price REAL, ix TEXT,
  PRIMARY KEY (sig, mint, user, is_buy, tokens)
);
CREATE INDEX IF NOT EXISTS trades_mint ON trades(mint, seen_ms);
CREATE TABLE IF NOT EXISTS wallets (
  wallet TEXT PRIMARY KEY, first_trade_ms INTEGER, trades INTEGER DEFAULT 0, early_buys INTEGER DEFAULT 0,
  class TEXT, funder TEXT, first_active_s INTEGER, checked_ms INTEGER
);
CREATE INDEX IF NOT EXISTS wallets_funder ON wallets(funder);
CREATE TABLE IF NOT EXISTS hubs ( funder TEXT PRIMARY KEY, is_hub INTEGER, checked_ms INTEGER ) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS early_buyers ( mint TEXT, wallet TEXT, first_ms INTEGER, slot_offset INTEGER, PRIMARY KEY (mint, wallet) );
CREATE INDEX IF NOT EXISTS early_buyers_wallet ON early_buyers(wallet);
CREATE TABLE IF NOT EXISTS checks ( mint TEXT, at_ms INTEGER, stage TEXT, pure INTEGER, result_json TEXT );
CREATE TABLE IF NOT EXISTS posts (
  mint TEXT PRIMARY KEY, posted_ms INTEGER, channel_msg INTEGER, group_msg INTEGER, text TEXT, state TEXT,
  broke_ms INTEGER, broke_reason TEXT, events INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS timeline ( mint TEXT, at_ms INTEGER, kind TEXT, text TEXT, posted INTEGER, latency_ms INTEGER );
CREATE TABLE IF NOT EXISTS gaps ( at_ms INTEGER, kind TEXT, sig TEXT, detail TEXT );
CREATE TABLE IF NOT EXISTS metrics ( at_ms INTEGER, json TEXT );
`);

const insLaunch = db.prepare(`INSERT OR IGNORE INTO launches (mint, sig, slot, seen_ms, creator, signer, name, symbol, uri,
  quote_mint, mayhem, holder_reward, cashback, creator_fee_bps, depth, token_program, supply, grpc_ms, helius_ms)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const setHelius = db.prepare(`UPDATE launches SET helius_ms = ? WHERE mint = ? AND helius_ms IS NULL`);
const setGrpc = db.prepare(`UPDATE launches SET grpc_ms = ? WHERE mint = ? AND grpc_ms IS NULL`);
export function saveLaunch(l: Launch, source: "grpc" | "helius") {
  const r = insLaunch.run(l.mint, l.sig, l.slot, l.seenMs, l.creator, l.signer, l.name, l.symbol, l.uri, l.quoteMint,
    +l.mayhem, +l.holderReward, +l.cashback, l.creatorFeeBps, l.depth, l.tokenProgram, l.supply.toString(),
    source === "grpc" ? l.seenMs : null, source === "helius" ? l.seenMs : null);
  if (!r.changes) (source === "grpc" ? setGrpc : setHelius).run(l.seenMs, l.mint);
  return r.changes > 0;
}

const insTrade = db.prepare(`INSERT OR IGNORE INTO trades VALUES (?,?,?,?,?,?,?,?,?,?)`);
// 12-03: every trade on the stream (8–9M a day) used to upsert its wallet's row to bump `trades` and `first_trade_ms`.
// Nothing reads either column, and those random writes into a 1M-row table, synchronous on assay's only thread, kept it
// waiting on disk until the stream backed up into memory and the heap ran out (daily, 12-01 → 12-03). A wallet row now
// appears when its funding is looked up (setFunder) or it buys early (bumpEarly). The two columns stay, unwritten.
export function saveTrade(t: Trade, keep: boolean) {
  if (keep) insTrade.run(t.sig, t.mint, t.slot, t.seenMs, t.user, +t.isBuy, t.tokens.toString(), t.quote.toString(), t.price, t.ixName);
}

export const insEarly = db.prepare(`INSERT OR IGNORE INTO early_buyers VALUES (?,?,?,?)`);
export const bumpEarly = db.prepare(`INSERT INTO wallets (wallet, early_buys) VALUES (?, 1)
  ON CONFLICT(wallet) DO UPDATE SET early_buys = early_buys + 1`);   // an upsert: the row no longer comes from saveTrade
export const getWallet = db.prepare(`SELECT * FROM wallets WHERE wallet = ?`);
// An upsert (12-03): the lookup can finish before the wallet's first trade is written (trades are saved in batches), and a
// creator may never trade at all. The old UPDATE wrote nothing for those, so only the in-memory memo had the answer.
export const setFunder = db.prepare(`INSERT INTO wallets (wallet, class, funder, first_active_s, checked_ms) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(wallet) DO UPDATE SET class = excluded.class, funder = excluded.funder, first_active_s = excluded.first_active_s,
  checked_ms = excluded.checked_ms`);
export const getHub = db.prepare(`SELECT is_hub, checked_ms FROM hubs WHERE funder = ?`);
export const setHub = db.prepare(`INSERT INTO hubs (funder, is_hub, checked_ms) VALUES (?, ?, ?)
  ON CONFLICT(funder) DO UPDATE SET is_hub = excluded.is_hub, checked_ms = excluded.checked_ms`);
/** How many distinct coins a funder's wallets bought early in (the disperser test). */
// 12-03: counts at most `?` coins. The full COUNT(DISTINCT) took 0.5–1.1 s for an exchange-sized funder (28–50k coins), once
// per early buyer per check, on assay's only thread; isDisperser only asks "at least disperserCoins?", so stop there (~1 ms).
export const funderCoins = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT DISTINCT e.mint FROM early_buyers e JOIN wallets w ON w.wallet = e.wallet
  WHERE w.funder = ? LIMIT ?)`);
export const creatorLaunches = db.prepare(`SELECT COUNT(*) AS n FROM launches WHERE (creator = ? OR signer = ?) AND seen_ms > ? AND mint != ?`);
export const sameUri = db.prepare(`SELECT mint FROM launches WHERE uri = ? AND mint != ? LIMIT 1`);
export const sameImage = db.prepare(`SELECT mint FROM launches WHERE image_sha = ? AND mint != ? ORDER BY seen_ms LIMIT 1`);
// a sibling: the same ticker or the same name once case, spaces, "$" and dots are ignored ("$Pins GTAPins" ~ "$GP GTA Pins")
export const sameTicker = db.prepare(`SELECT mint, creator, signer FROM launches
  WHERE (sym_n = lower(replace(replace(?, '$', ''), ' ', '')) OR name_n = lower(replace(replace(replace(?, '$', ''), ' ', ''), '.', '')))
  AND mint != ? AND seen_ms > ? ORDER BY seen_ms LIMIT 1`);
export const setMeta = db.prepare(`UPDATE launches SET image_sha = ?, meta_json = ? WHERE mint = ?`);
export const insCheck = db.prepare(`INSERT INTO checks VALUES (?,?,?,?,?)`);
export const insPost = db.prepare(`INSERT OR REPLACE INTO posts (mint, posted_ms, channel_msg, group_msg, text, state) VALUES (?,?,?,?,?,?)`);
export const setPostGroup = db.prepare(`UPDATE posts SET group_msg = ? WHERE channel_msg = ?`);
export const setPostBroke = db.prepare(`UPDATE posts SET state = 'broken', broke_ms = ?, broke_reason = ?, text = ? WHERE mint = ?`);
export const setPostDead = db.prepare(`UPDATE posts SET state = 'dead', broke_ms = COALESCE(broke_ms, ?), broke_reason = COALESCE(broke_reason, ?), text = ? WHERE mint = ?`);
export const bumpPostEvents = db.prepare(`UPDATE posts SET events = events + 1 WHERE mint = ?`);
export const insTimeline = db.prepare(`INSERT INTO timeline VALUES (?,?,?,?,?,?)`);
export const insGap = db.prepare(`INSERT INTO gaps VALUES (?,?,?,?)`);
export const insMetric = db.prepare(`INSERT INTO metrics VALUES (?,?)`);
// 12-03: the hourly prune was one `DELETE … WHERE seen_ms < ?` with no seen_ms index: a scan of ~11M rows on network
// storage, synchronous on assay's only thread. Rows go in insert order, so rowid order is time order: find the first row
// to keep (12-09: a binary search over rowid, src/prune.ts), then delete below it in small chunks with the stream served
// in between.
export const tradeBounds = db.prepare(TRADE_BOUNDS_SQL);   // the SQL and why it's shaped so: src/prune.ts
export const tradeAt = db.prepare(TRADE_AT_SQL);
export const pruneTradesChunk = db.prepare(PRUNE_CHUNK_SQL);

/** Run fn inside one transaction (the trade stream writes in batches). */
export function tx<T>(fn: () => T): T {
  db.exec("BEGIN");
  try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
}
