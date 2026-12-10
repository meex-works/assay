// The silent run's tables and indexes, in one place so the store (src/store.ts) builds them and the tests (test/api-plan.test.ts)
// can check every query the site's API makes against the same definitions. Every statement is IF NOT EXISTS: the store runs
// them all at each startup, so an index added here is built on the box by the next restart (a long build means a longer
// start; see the runbook's engine page).
export const SCHEMA = `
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
-- 12-09: the site's API (src/api.ts, src/queries.ts) asked for "the last 24 h" and "this coin's latest check" with no index on
-- either: every summary scanned 1.47M launches, 1.42M checks with their JSON, 947k gaps and 48k metrics, and the overlay's
-- batch scanned checks once per mint (up to 100 a request). On the Volume, inside assay-api's 300 MB, a summary took
-- minutes and the site's data stopped answering. launches_seen also covers resume() (the ~3 min startup scan) and the
-- summary's feed counts (grpc_ms, helius_ms) without reading the rows. Built once at startup, like launches_signer.
CREATE INDEX IF NOT EXISTS launches_seen ON launches(seen_ms, grpc_ms, helius_ms);
CREATE INDEX IF NOT EXISTS checks_mint ON checks(mint, at_ms);
CREATE INDEX IF NOT EXISTS checks_at ON checks(at_ms);
CREATE INDEX IF NOT EXISTS gaps_at ON gaps(at_ms, kind);
CREATE INDEX IF NOT EXISTS metrics_at ON metrics(at_ms);
CREATE INDEX IF NOT EXISTS timeline_mint ON timeline(mint, at_ms);
`;
