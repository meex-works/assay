// Every query the site's API (src/api.ts) runs, as constants so test/api-plan.test.ts can hold each one to an index on the
// real schema (src/schema.ts). 12-09: with no index on "the last 24 h" or "this coin's latest check", the summary scanned
// every launch, check, gap and metric, and the site's data stopped answering (see src/schema.ts).
export const Q = {
  firstLaunch: `SELECT MIN(seen_ms) t FROM launches`,
  launches24h: `SELECT COUNT(*) n, SUM(grpc_ms IS NOT NULL AND helius_ms IS NOT NULL) both FROM launches WHERE seen_ms > ?`,
  lead24h: `SELECT helius_ms - grpc_ms d FROM launches WHERE seen_ms > ? AND grpc_ms IS NOT NULL AND helius_ms IS NOT NULL`,
  gaps24h: `SELECT kind, COUNT(*) n FROM gaps WHERE at_ms > ? GROUP BY kind`,
  judged24h: `SELECT COUNT(*) n, SUM(result_json LIKE '%"dead":true%') dead, SUM(pure) pure FROM checks WHERE stage = 't30' AND at_ms > ?`,
  fails24h: `SELECT j.value ->> 'check' c, COUNT(*) n FROM checks, json_each(checks.result_json, '$.checks') j
    WHERE checks.at_ms > ? AND j.value ->> 'result' = 'fail' GROUP BY c ORDER BY n DESC LIMIT 8`,
  // every coin watched in the window; posted and held back are split by the mint hash in src/group.ts, not here
  watched24h: `SELECT p.mint, p.channel_msg, p.state, p.broke_ms, l.seen_ms FROM posts p JOIN launches l USING (mint) WHERE p.posted_ms > ?`,
  editLatency24h: `SELECT latency_ms l FROM timeline WHERE posted = 1 AND kind IN ('late_bundle', 'dev_sold') AND at_ms > ?`,
  lastMetric: `SELECT at_ms, json FROM metrics ORDER BY at_ms DESC LIMIT 1`,
  tape: `SELECT c.mint, c.at_ms, c.pure, c.result_json, l.symbol, l.name, l.seen_ms, l.mayhem FROM checks c JOIN launches l USING (mint)
    WHERE c.stage = 't30' ORDER BY c.at_ms DESC LIMIT ?`,
  timelineOf: `SELECT at_ms, kind, text FROM timeline WHERE mint = ? ORDER BY at_ms`,
  posts: `SELECT p.mint, p.posted_ms, p.channel_msg, p.state, p.broke_ms, p.broke_reason, p.events, l.symbol, l.name, l.seen_ms
    FROM posts p JOIN launches l USING (mint) ORDER BY p.posted_ms DESC LIMIT ?`,
  coinLaunch: `SELECT mint, sig, slot, seen_ms, creator, signer, name, symbol, uri, quote_mint, mayhem, holder_reward, creator_fee_bps, depth, image_sha, meta_json FROM launches WHERE mint = ?`,
  // every launch with the same picture, for "first seen" (src/copies.ts); a few thousand rows at most, through launches_image
  copiesOf: `SELECT mint, symbol, name, seen_ms, creator FROM launches WHERE image_sha = ? ORDER BY seen_ms`,
  latestCheck: `SELECT at_ms, pure, result_json FROM checks WHERE mint = ? ORDER BY at_ms DESC LIMIT 1`,
  postOf: `SELECT posted_ms, channel_msg, text, state, broke_ms, broke_reason FROM posts WHERE mint = ?`,
  earlyBuyers: `SELECT COUNT(*) n FROM early_buyers WHERE mint = ?`,
  batchLaunch: `SELECT symbol, seen_ms, image_sha FROM launches WHERE mint = ?`,
  // the earliest launch with a picture, for the overlay's "copy" badge; read once per picture and kept (it never changes)
  firstOfImage: `SELECT mint, symbol, seen_ms FROM launches WHERE image_sha = ? ORDER BY seen_ms, rowid LIMIT 1`,
  batchPost: `SELECT channel_msg, state, broke_ms, broke_reason FROM posts WHERE mint = ?`,
} as const;
