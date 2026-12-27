// The open dataset: every coin assay judged at 0:30, one row each, one file per month of launches. Built from a
// RESTORED COPY (scripts/restore.py), never the live database, right after scripts/scorecard.ts has run on that same
// copy: the dark hours come from its JSON and the outcomes from its cache, so the rows add up to the published scorecard
// (checked below; the build stops, and publishes nothing, if they don't).
//
//   node scripts/dataset.ts --db <restored assay.db> --scorecard <scorecard.json> --cache <outcomes.db> --out <dir>
//
// Writes <dir>/assay-YYYY-MM.csv.gz (UTC month of launch; the last one runs to the backup's time), README.md (the
// columns and the licence), manifest.json (for the Data page) and SHA256SUMS; scripts/publish-data.sh uploads them.
// No wallet addresses, no creators or signers, no fact text, no names, no prices or market caps: what each check said,
// not the evidence behind it. Licence CC BY 4.0, credit "Assay Office".
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync, renameSync } from "node:fs";
import { once } from "node:events";
import { createGzip } from "node:zlib";
import { join } from "node:path";
import { parse } from "yaml";
import { kindOf } from "../src/group.ts";
import { darkHours, spans, feedGap, HOUR, type HourCount } from "../src/dark.ts";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const DB = arg("--db"), SC = arg("--scorecard"), CACHE = arg("--cache"), OUT = arg("--out");
const CONFIG = arg("--config") ?? new URL("../config/assay.yaml", import.meta.url).pathname;
if (!DB || !SC || !CACHE || !OUT) { console.error("usage: node scripts/dataset.ts --db <restored assay.db> --scorecard <scorecard.json> --cache <outcomes.db> --out <dir>"); process.exit(2); }

const db = new DatabaseSync(DB, { readOnly: true });
const hasMeta = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_backup'`).get();
if (!hasMeta) { console.error(`${DB} has no _backup table, so it isn't a restored copy. Run this on a copy made by scripts/backup.py + restore.py, never the live file.`); process.exit(2); }
const meta = Object.fromEntries((db.prepare(`SELECT key, value FROM _backup`).all() as any[]).map((r) => [r.key, JSON.parse(r.value)]));
const sc = JSON.parse(readFileSync(SC, "utf8"));
const share = Number(parse(readFileSync(CONFIG, "utf8"))?.post?.control_share);
if (share !== sc.controlShare) { console.error(`${CONFIG} control_share ${share} isn't the scorecard's ${sc.controlShare}`); process.exit(2); }
// the copy's own time, to the millisecond (the scorecard's JSON shows it to the minute), and the scorecard's window end
const DAY = 86_400_000, taken = Number(meta.taken_ms), windowTo = taken - sc.minAgeDays * DAY;
const minute = (ms: number) => new Date(ms).toISOString().slice(0, 16) + "Z";   // = scripts/scorecard.ts iso()
if (!Number.isFinite(taken) || minute(taken) !== sc.backupTaken || minute(windowTo) !== sc.window.to) {
  console.error(`${SC} wasn't made from this copy: it says taken ${sc.backupTaken}, window to ${sc.window.to}; the copy was taken ${Number.isFinite(taken) ? new Date(taken).toISOString() : "?"}`);
  process.exit(2);
}

const outcomes = new Map((new DatabaseSync(CACHE, { readOnly: true }).prepare(`SELECT mint, state, read_ms FROM outcomes`).all() as any[]).map((r) => [r.mint, r]));
const posts = new Map((db.prepare(`SELECT p.mint, p.channel_msg, p.state, p.broke_ms, l.seen_ms FROM posts p JOIN launches l USING (mint)`).all() as any[]).map((p) => [p.mint, p]));
const GROUP = { posted: "posted", control: "held_back", capped: "neither", unposted: "neither" } as const;

const CHECKS = ["dev_buy", "dev_holding", "no_bundle", "no_known_actors", "clean_creator", "original", "honest_config", "telegram"];
const COLS = ["mint", "launched_ms", "judged_ms", "feed_reached_ms", "verdict", "dead_reason", "outside_buyers", "independent_buyers", "alive", "pure",
  ...CHECKS, "group", "broke_after_s", "dark_hour", "feed_gap", "outcome", "outcome_read_ms", "scored"];
const csv = (v: unknown) => (v == null ? "" : String(v));   // every value is a number, a base58 mint or a fixed word: nothing to quote
// one verdict per coin: its first at 0:30, as the scorecard reads it
const rows = db.prepare(`SELECT c.mint, c.at_ms, c.pure, c.result_json, l.seen_ms, l.grpc_ms FROM checks c JOIN launches l USING (mint)
  WHERE c.stage = 't30' AND l.seen_ms < ? ORDER BY l.seen_ms, c.at_ms`);
const hourOf = (ms: number) => Math.floor(ms / HOUR) * HOUR, MIN = 60_000;
const gapOf = (r: any) => feedGap({ seenMs: r.seen_ms, grpcMs: r.grpc_ms, atMs: r.at_ms });

// ---- pass 1: the dark hours. In the scorecard's window, the scorecard's own (so the rows add up to it); after it, the
// same rule (src/dark.ts) over every hour of the copy, counting only the verdicts the trade feed supported, as the
// scorecard does, and the same gaps (checked against it below).
const hours = new Map<number, HourCount>();
const gapsInWindow = { no_feed: 0, before_feed: 0, judged_late: 0 };
let judgedInWindow = 0;
{
  const seen = new Set<string>();
  for (const r of rows.iterate(taken) as Iterable<any>) {
    if (seen.has(r.mint)) continue;
    seen.add(r.mint);
    if (r.seen_ms < windowTo) judgedInWindow++;
    const v = JSON.parse(r.result_json), h = hourOf(r.seen_ms), s = hours.get(h) ?? { judged: 0, alive: 0 }, gap = gapOf(r);
    hours.set(h, s);
    if (!gap) { s.judged++; if (v.alive === true) s.alive++; }
    else if (r.seen_ms < windowTo) gapsInWindow[gap]++;
  }
}
if (judgedInWindow !== sc.judged) { console.error(`the rows don't match ${SC}: ${judgedInWindow} judged in its window, the scorecard says ${sc.judged}`); process.exit(1); }
for (const k of Object.keys(gapsInWindow) as (keyof typeof gapsInWindow)[])
  if (gapsInWindow[k] !== sc.feedGapsLeftOut?.[k]) { console.error(`the rows don't match ${SC}: ${gapsInWindow[k]} ${k} in its window, the scorecard says ${sc.feedGapsLeftOut?.[k]} (made before the feed gaps?)`); process.exit(1); }
const scDark = new Set<number>();
for (const [a, b] of sc.darkHoursLeftOut.map(([a, b]: [string, string]) => [Date.parse(a), Date.parse(b)])) for (let h = a; h < b; h += HOUR) scDark.add(h);
const afterDark = new Set([...darkHours(hours)].filter((h) => h >= hourOf(windowTo)));
const isDark = (seen: number) => (seen < windowTo ? scDark : afterDark).has(hourOf(seen));

// ---- pass 2: the files, built beside the output and moved in only when everything adds up
const BUILD = `${OUT.replace(/\/+$/, "")}.building`;
rmSync(BUILD, { recursive: true, force: true });
mkdirSync(BUILD, { recursive: true });
const files = new Map<string, { gz: ReturnType<typeof createGzip>; done: Promise<void>; rows: number }>();
async function put(month: string, line: string) {
  let f = files.get(month);
  if (!f) {
    const gz = createGzip({ level: 9 }), ws = createWriteStream(join(BUILD, `assay-${month}.csv.gz`));
    gz.pipe(ws);
    f = { gz, done: new Promise((ok, no) => { ws.on("finish", () => ok()); ws.on("error", no); }), rows: 0 };
    files.set(month, f);
    gz.write(COLS.join(",") + "\n");
  }
  f.rows++;
  if (!f.gz.write(line)) await once(f.gz, "drain");   // let gzip keep up: memory stays flat however long the history
}
const seen = new Set<string>();
// each minute's verdicts by when they were written (coins launched in a dark hour aside: those are named already), for
// the stalls below
const minutes = new Map<number, { coins: number; blind: number; dead: number }>();
let scored = 0, graduated = 0, bySlotFrom = Infinity;   // the first verdict that counted the chain's first 30 s by slot
const gapCount = { no_feed: 0, before_feed: 0, judged_late: 0 };
const unknownChecks = new Set<string>();
for (const r of rows.iterate(taken) as Iterable<any>) {
  if (seen.has(r.mint)) continue;
  seen.add(r.mint);
  const v = JSON.parse(r.result_json);
  const res = new Map<string, string>((v.checks ?? []).map((x: any) => [x.check, x.result]));
  if (v.upToSlot != null && r.at_ms < bySlotFrom) bySlotFrom = r.at_ms;
  for (const k of res.keys()) if (!CHECKS.includes(k)) unknownChecks.add(k);
  const verdict = v.dead ? "dead" : r.pure ? "pure" : v.pure === false || [...res.values()].includes("fail") ? "impure" : "not_alive";
  const p = posts.get(r.mint), o = outcomes.get(r.mint), dark = isDark(r.seen_ms), gap = gapOf(r);
  if (gap) gapCount[gap]++;
  if (!dark) {
    const mm = Math.floor(r.at_ms / MIN) * MIN, x = minutes.get(mm) ?? { coins: 0, blind: 0, dead: 0 };
    x.coins++; if (gap === "before_feed" || gap === "no_feed") x.blind++; if (v.dead) x.dead++;
    minutes.set(mm, x);
  }
  // the scorecard's population: in its window, alive at 0:30, the trade feed behind the verdict, outside the dark hours,
  // its curve found on chain
  const isScored = r.seen_ms < windowTo && v.alive === true && !gap && !dark && (o?.state === "graduated" || o?.state === "open");
  if (isScored) { scored++; if (o.state === "graduated") graduated++; }
  const row = [r.mint, r.seen_ms, r.at_ms, r.grpc_ms, verdict, v.dead ? (v.reason ?? "buyers") : null, v.dead ? (v.buyers ?? 0) : null, v.dead ? null : (v.independent ?? null),
    v.dead ? null : +(v.alive === true), v.dead ? null : +(v.pure === true), ...CHECKS.map((k) => res.get(k) ?? null),
    p ? GROUP[kindOf(p, share)] : null, p?.broke_ms ? Math.round((p.broke_ms - p.seen_ms) / 1000) : null,
    +dark, gap, o?.state ?? null, o?.read_ms ?? null, +isScored];
  await put(new Date(r.seen_ms).toISOString().slice(0, 7), row.map(csv).join(",") + "\n");
}
for (const f of files.values()) f.gz.end();
await Promise.all([...files.values()].map((f) => f.done));
if (unknownChecks.size) { console.error(`checks this script doesn't name: ${[...unknownChecks].join(", ")}; add them to CHECKS (nothing published; ${BUILD} left for a look)`); process.exit(1); }
// the rows must add up to the scorecard built from the same copy
if (scored !== sc.overall.n || graduated !== sc.overall.graduated) {
  console.error(`the rows don't match ${SC}: scored ${scored} (scorecard ${sc.overall.n}), graduated ${graduated} (scorecard ${sc.overall.graduated}); nothing published, ${BUILD} left for a look`);
  process.exit(1);
}

// The stalls, for the notes on the site (a coin judged inside one may read dead wrongly): runs of minutes in which at
// least half the verdicts saw none of the coin's trades (before_feed or no_feed, src/dark.ts), and at least STALL_MIN of
// them in the run, so a quiet minute with one dropped launch isn't a stall. Late verdicts are marked per row only.
const STALL_MIN = 10;
const stallSpans: { from: number; to: number; coins: number; blind: number; dead: number }[] = [];
for (const [mm, x] of [...minutes].sort((a, b) => a[0] - b[0])) {
  if (x.blind * 2 < x.coins) continue;
  const last = stallSpans.at(-1);
  if (last && last.to === mm) { last.to += MIN; last.coins += x.coins; last.blind += x.blind; last.dead += x.dead; }
  else stallSpans.push({ from: mm, to: mm + MIN, coins: x.coins, blind: x.blind, dead: x.dead });
}
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const stallText = (x: { from: number; to: number }) => { const a = new Date(x.from), hm = (d: Date) => d.toISOString().slice(11, 16); return `${a.getUTCDate()} ${MON[a.getUTCMonth()]}, ${hm(a)}–${hm(new Date(Math.ceil(x.to / 60_000) * 60_000))} UTC`; };
const stalls = stallSpans.filter((x) => x.blind >= STALL_MIN).map((x) => ({ from: new Date(x.from).toISOString(), to: new Date(x.to).toISOString(), when: stallText(x), why: "while it ran behind the chain", coins: x.coins, dead: x.dead }));
const gapTotal = gapCount.no_feed + gapCount.before_feed + gapCount.judged_late, n = (x: number) => x.toLocaleString("en-US");
const darkSpans = spans(new Set([...scDark, ...afterDark])).map(([a, b]) => [minute(a), minute(b)]);
const list = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([m, f]) => ({ name: `assay-${m}.csv.gz`, rows: f.rows }));
writeFileSync(join(BUILD, "README.md"), `# Assay Office: every pump.fun launch, judged at 0:30

One row per coin assay judged 30 seconds after launch, ${seen.size.toLocaleString("en-US")} coins from ${iso(Date.parse(sc.window.from))} to the
backup of ${iso(taken)}, one gzipped CSV per UTC month of launch. Built ${iso(Date.now())} from a fresh restore of that
backup, with the scorecard made from the same copy (https://assayoffice.xyz/scorecard).

Licence: CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/). Credit "Assay Office", with a link to
https://assayoffice.xyz/data. Commercial use is allowed.

${list.map((f) => `- ${f.name}: ${f.rows.toLocaleString("en-US")} coins`).join("\n")}

## Columns

| column | what it is |
|---|---|
| mint | the coin's mint address (base58) |
| launched_ms | when assay saw the launch, Unix ms (UTC) |
| judged_ms | when the verdict was written, about 30 s later |
| feed_reached_ms | when our trade feed delivered the launch, Unix ms. Every trade assay sees comes from that feed. Empty: it never did |
| verdict | dead, pure (pure and alive), impure (not pure) or not_alive (pure, but fewer than ten independent buyers) |
| dead_reason | for dead coins: buyers (fewer than three outside buyers) or mc (market cap still at the curve's floor) |
| outside_buyers | for dead coins: buyers other than the dev at 0:30 |
| independent_buyers | for coins that weren't dead: buyers left once wallets funded together are counted as one |
| alive | 1 when it had ten or more independent buyers at 0:30 |
| pure | 1 when no check failed and the picture and metadata could be read (original isn't unknown) |
| ${CHECKS.join(", ")} | each check's result: pass, fail or unknown (it couldn't be read). Empty: not asked. dev_holding is only written when it fails |
| group | for coins that were pure and alive: posted (sent to the channel), held_back (held back for the comparison, by the first byte of the mint's SHA-256) or neither (not held back and never sent: the hourly limit). Empty for a coin judged late, or (since posts moved to 1:00) one that stopped being pure before its post: neither group has those |
| broke_after_s | for those coins: seconds from launch until the watch saw it break, if it did |
| dark_hour | 1 when the coin launched in an hour our trade feed was down or mostly down, when most coins read dead. Up to ${iso(windowTo)} these are the scorecard's own dark hours; after it, the same rule run over every hour of this copy |
| feed_gap | why our trade feed couldn't support this verdict, if it couldn't: before_feed (written before the feed reached the coin, so it saw none of its trades), no_feed (the feed never delivered the launch) or judged_late (the feed reached it more than a minute after launch, so it was judged on a feed far behind) |
| outcome | graduated (its bonding curve completed), open, or missing (no curve found), read from the chain for the scorecard |
| outcome_read_ms | when that was read |
| scored | 1 when the coin is in the scorecard: launched before ${iso(windowTo)} (${sc.minAgeDays} days before the backup), alive, no feed_gap, outside the dark hours, its curve found |

What's left out on purpose: wallet addresses (creators, signers, buyers, funders), the fact text behind each check,
names, tickers, links and prices. A coin's name and ticker are on chain and at https://assayoffice.xyz/c/<mint>.
${Number.isFinite(bySlotFrom) ? `
Since ${iso(bySlotFrom)}, a verdict counts the buyers in the chain's first 30 s after the launch, by slot. Before
then, and whenever our launch feed couldn't time the coin, it counted the buyers that had reached us within a minute
of our trade feed reaching the launch, by the time it was written: usually a second or so past the 30 s, more when
the feed delivered a backlog at once, fewer when it paused part way. What the dev and those buyers hold is read as
the verdict is written, as before.
` : ""}${gapTotal ? `
Our trade feed couldn't support ${n(gapTotal)} of these verdicts (the feed_gap column): ${n(gapCount.before_feed)} were written before it reached
the coin, ${n(gapCount.no_feed)} for coins it never reached and ${n(gapCount.judged_late)} on a feed more than a minute behind. Until 13 Dec 2026, 20:43 UTC, a coin was
judged 30 s after we first saw it, whatever the feed was doing, and for a few minutes most hours the feed ran minutes
behind the chain; since then a coin waits for the feed. Nearly every verdict written before the feed reached its coin
reads dead, so leave these rows out of any count of dead coins. The stalls are listed by minute in manifest.json
(gaps.stalls: ${n(stalls.length)} outside the dark hours).
` : ""}
How each check works: https://assayoffice.xyz/how. Source: https://github.com/meex-works/assay (MIT).
`);
// what the Data page lists, and the gaps the site names on coin pages (https://assayoffice.xyz/data reads /data/manifest.json)
const sha = (f: string) => createHash("sha256").update(readFileSync(join(BUILD, f))).digest("hex");
writeFileSync(join(BUILD, "manifest.json"), JSON.stringify({
  built: new Date().toISOString(), backupTaken: new Date(taken).toISOString(), from: sc.window.from, windowTo: new Date(windowTo).toISOString(),
  coins: seen.size, scored, graduated, licence: "CC BY 4.0", credit: "Assay Office",
  files: list.map((f) => ({ ...f, bytes: statSync(join(BUILD, f.name)).size, sha256: sha(f.name) })),
  gaps: { dark: darkSpans, stalls },
}, null, 1) + "\n");
const sums = readdirSync(BUILD).filter((f) => f !== "SHA256SUMS").sort().map((f) => `${sha(f)}  ${f}`);
writeFileSync(join(BUILD, "SHA256SUMS"), sums.join("\n") + "\n");
rmSync(OUT, { recursive: true, force: true });
renameSync(BUILD, OUT);
console.log(`${seen.size.toLocaleString()} coins → ${list.map((f) => `${f.name} (${f.rows.toLocaleString()})`).join(", ")} · judged in window ${judgedInWindow} · scored ${scored} · graduated ${graduated} (= scorecard) · dark spans ${darkSpans.length} (${afterDark.size} h after the window) · feed gaps ${n(gapTotal)} (${JSON.stringify(gapCount)}) · stalls ${stalls.length} → ${OUT}`);
