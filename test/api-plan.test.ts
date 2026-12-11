// The site's API queries hold to indexes (12-09). With no index on "the last 24 h" or "this coin's latest check", each
// summary scanned 1.47M launches, 1.42M checks, 947k gaps and 48k metrics on the box (sizes read 12-09), and the overlay's
// batch scanned checks once per mint. These plans are SQLite's own, on the real schema (src/schema.ts) and the API's own
// SQL (src/queries.ts); the last test runs the same check on the schema as it was and must find the scans.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA } from "../src/schema.ts";
import { Q } from "../src/queries.ts";

// Any scan except the two small tables (posts ~200 rows, aliased p; timeline ~500) and json_each over one row's JSON,
// so a new alias (FROM checks ck) still counts.
const BIG = /^SCAN (?!(posts|p|timeline)\b)\w+(?! VIRTUAL TABLE)\b/;
/** Walked newest-first under a LIMIT: a scan in index order that stops after a few rows. */
const ORDERED: Record<string, string> = { tape: "checks_at", lastMetric: "metrics_at" };

const plan = (db: DatabaseSync, sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail);
function problems(schema: string) {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const out: string[] = [];
  for (const [name, sql] of Object.entries(Q)) {
    const p = plan(db, sql);
    for (const line of p) {
      if (!BIG.test(line)) continue;
      if (ORDERED[name] && line.includes(`USING INDEX ${ORDERED[name]}`)) continue;
      out.push(`${name}: ${line}`);
    }
    if (["latestCheck", "lastMetric", "tape"].includes(name) && p.some((l) => l.includes("TEMP B-TREE FOR ORDER BY"))) out.push(`${name}: sorts instead of reading an index in order`);
  }
  return out;
}

test("no API query scans a big table", () => {
  assert.deepEqual(problems(SCHEMA), []);
});

test("the queries that ran for minutes now read an index", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  const uses = (name: keyof typeof Q, index: string) => assert.ok(plan(db, Q[name]).some((l) => l.includes(index)), `${name}: ${plan(db, Q[name]).join(" ; ")}`);
  uses("firstLaunch", "launches_seen");
  uses("launches24h", "COVERING INDEX launches_seen (seen_ms>?)");   // the feed counts come from the index alone
  uses("lead24h", "COVERING INDEX launches_seen (seen_ms>?)");
  uses("gaps24h", "COVERING INDEX gaps_at (at_ms>?)");
  uses("judged24h", "checks_at (at_ms>?)");
  uses("fails24h", "checks_at (at_ms>?)");
  uses("latestCheck", "checks_mint (mint=?)");                         // coin pages, and the overlay's batch once per mint
  uses("timelineOf", "timeline_mint (mint=?)");
  uses("lastMetric", "metrics_at");
  uses("tape", "checks_at");
  uses("copiesOf", "launches_image (image_sha=?)");                   // first seen: one picture's launches, not all of them
  uses("firstOfImage", "launches_image (image_sha=?)");               // the overlay's copy badge, once per picture
});

test("the engine's resume reads the last 30 minutes through launches_seen, not a scan (src/run.ts:142)", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  assert.deepEqual(plan(db, `SELECT * FROM launches WHERE seen_ms > ?`), ["SEARCH launches USING INDEX launches_seen (seen_ms>?)"]);
});

test("the same check finds the scans on the schema as it was before 12-09", () => {
  const before = SCHEMA.split("\n").filter((l) => !/launches_seen|checks_mint|checks_at|gaps_at|metrics_at|timeline_mint/.test(l)).join("\n");
  const found = problems(before);
  // firstLaunch isn't in this list: before 12-09 SQLite answered MIN(seen_ms) from launches_signer (signer, seen_ms),
  // a walk over every signer that EXPLAIN still calls a SEARCH. The uses() test above pins it to launches_seen.
  for (const q of ["launches24h", "lead24h", "gaps24h", "judged24h", "fails24h", "latestCheck", "lastMetric", "tape"])
    assert.ok(found.some((f) => f.startsWith(`${q}:`)), `${q} should scan without the 12-09 indexes; found: ${found.join(" | ")}`);
});
