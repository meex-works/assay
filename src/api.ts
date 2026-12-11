// Read-only JSON over the silent run's database, for the front end at assayoffice.xyz. A separate process from the run,
// so a busy site can never slow the poster. Listens on 127.0.0.1 only; reached through a Cloudflare Tunnel by
// the site's Worker, which sends a shared key and caches every response for a few seconds.
//
//   node src/api.ts            (systemd: assay-api)
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { secret } from "./keys.ts";
import { mod } from "./config.ts";
import { Q } from "./queries.ts";
import { copies, type Copies, type CopyRow } from "./copies.ts";
import { outcomes } from "./outcome.ts";

const PORT = Number(process.env.PORT ?? mod.api.port);
const KEY = secret("api");
const db = new DatabaseSync(mod.dbPath, { readOnly: true });
const all = (sql: string, ...a: any[]) => db.prepare(sql).all(...a) as any[];
const one = (sql: string, ...a: any[]) => db.prepare(sql).get(...a) as any;
const med = (a: number[]) => (a.length ? a.sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)] : null);
const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const parse = (s: string | null) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

function summary() {
  const since = Date.now() - 86_400_000;
  const start = one(Q.firstLaunch)?.t ?? null;
  const l = one(Q.launches24h, since);
  const lead = all(Q.lead24h, since).map((r) => r.d);
  const gaps = Object.fromEntries(all(Q.gaps24h, since).map((g) => [g.kind, g.n]));
  const j = one(Q.judged24h, since);
  const fails = all(Q.fails24h, since);
  const watched = (posted: boolean) => {
    const rows = all(posted ? Q.watchedPosted : Q.watchedControl, since);
    return { n: rows.length, broke: rows.filter((r) => r.broke_ms).length, broke5: rows.filter((r) => r.broke_ms && r.broke_ms - r.seen_ms <= 300_000).length };
  };
  const lat = all(Q.editLatency24h, since).map((r) => r.l);
  const lm = one(Q.lastMetric);
  const m = parse(lm?.json ?? null);
  const lastMetric = lm?.at_ms ?? null;
  return {
    now: Date.now(), runningSince: start, window: "24h",
    launches: l.n, bothFeeds: l.n ? l.both / l.n : null, gaps, leadMs: med(lead),
    judged: j.n, dead: j.dead ?? 0, pureAlive: j.pure ?? 0, fails,
    posted: watched(true), control: watched(false), editLatencyMs: med(lat),
    feedback: mod.feedback, deadMcUsd: mod.dead.enabled ? mod.dead.mcUsd : null,
    health: { lastMetric, rssMb: m?.rssMb ?? null, grpcReconnects: m?.feeds?.grpc?.reconnects ?? null, metaOk: m?.meta ? m.meta.ok / Math.max(1, m.meta.ok + m.meta.failed) : null },
  };
}

function tape(limit: number) {
  return all(Q.tape, limit).map((r) => {
    const v = parse(r.result_json) ?? {};
    const fails = (v.checks ?? []).filter((x: any) => x.result === "fail").map((x: any) => ({ check: x.check, fact: x.fact }));
    return { mint: r.mint, symbol: r.symbol, name: r.name, at: r.at_ms, launched: r.seen_ms, mayhem: !!r.mayhem,
      verdict: v.dead ? "dead" : r.pure ? "pure" : fails.length ? "impure" : "not_alive", buyers: v.dead ? v.buyers : null,
      deadReason: v.dead ? (v.reason ?? "buyers") : null, mcUsd: v.mcUsd ?? null,
      independent: v.independent ?? null, fails };
  });
}

function timelineOf(mint: string) {
  return all(Q.timelineOf, mint);
}

function posts(limit: number) {
  return all(Q.posts, limit).map((p) => ({
    mint: p.mint, symbol: p.symbol, name: p.name, launched: p.seen_ms, posted: p.posted_ms, channelMsg: p.channel_msg,
    kind: p.channel_msg ? "posted" : "control", state: p.state === "broken" || p.state === "dead" ? p.state : "pure", broke: p.broke_ms, reason: p.broke_reason,
    timeline: timelineOf(p.mint),
  }));
}

const outcomeOf = outcomes();

// A picture's copies, summed up and kept a minute: a much-copied picture's coin pages poll every ten seconds, and its
// read is thousands of rows on the API's one thread. The summary is small (a few dozen days), so 2,000 of them is cheap.
const copySeen = new Map<string, { at: number; c: Copies | null }>();
function copiesFor(sha: string, mint: string): Copies | null {
  const t = Date.now(), hit = copySeen.get(sha);
  let c = hit && t - hit.at < 60_000 ? hit.c : undefined;
  if (c === undefined) {
    c = copies(all(Q.copiesOf, sha) as CopyRow[], mint);
    copySeen.delete(sha);
    if (copySeen.size >= 2_000) copySeen.delete(copySeen.keys().next().value!);
    copySeen.set(sha, { at: t, c });
  }
  return c && { ...c, isFirst: c.first.mint === mint };
}

async function coin(mint: string) {
  const l = one(Q.coinLaunch, mint);
  if (!l) return null;
  const c = one(Q.latestCheck, mint);
  const p = one(Q.postOf, mint);
  const early = one(Q.earlyBuyers, mint).n;
  return {
    launch: { ...l, meta_json: undefined, image_sha: undefined, meta: parse(l.meta_json), mayhem: !!l.mayhem, holder_reward: !!l.holder_reward },
    check: c ? { at: c.at_ms, pure: !!c.pure, ...parse(c.result_json) } : null,
    post: p ? { ...p, kind: p.channel_msg ? "posted" : p.state === "capped" ? "capped" : "control" } : null,
    timeline: timelineOf(mint), earlyBuyers: early,
    // null when the picture couldn't be read (no metadata, or the image failed to load)
    copies: l.image_sha ? copiesFor(l.image_sha, mint) : null,
    outcome: await outcomeOf(mint),
  };
}

/**
 * Compact verdicts for up to 100 mints at once, for the overlay's badges. Mints assay hasn't seen are left out, so an
 * absent mint means "not seen", never "pure".
 */
function batch(mints: string[]) {
  const out: Record<string, unknown> = {};
  for (const m of mints) {
    const l = one(Q.batchLaunch, m);
    if (!l) continue;
    const c = one(Q.latestCheck, m);
    const p = one(Q.batchPost, m);
    const v = c ? parse(c.result_json) ?? {} : null;
    const fail = v?.checks?.find((x: any) => x.result === "fail");
    out[m] = {
      symbol: l.symbol, launched: l.seen_ms,
      verdict: !v ? "pending" : v.dead ? "dead" : c.pure ? "pure" : fail ? "impure" : "not_alive",
      reason: !v ? null : v.dead ? (v.reason === "mc" ? `market cap about $${Math.round(v.mcUsd ?? 0).toLocaleString("en-US")} at 0:30` : `${v.buyers ?? 0} outside ${v.buyers === 1 ? "buyer" : "buyers"} at 0:30`) : fail?.fact ?? null,
      post: p ? { kind: p.channel_msg ? "posted" : p.state === "capped" ? "capped" : "control", state: p.state === "broken" || p.state === "dead" ? p.state : "pure", reason: p.broke_reason } : null,
    };
  }
  return out;
}

const json = (res: any, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

createServer(async (req, res) => {
  try {
    if (req.headers["x-assay-key"] !== KEY) return json(res, 401, { error: "unauthorized" });
    const u = new URL(req.url ?? "/", "http://x");
    const limit = Math.min(200, Math.max(1, Number(u.searchParams.get("limit") ?? 50) || 50));
    if (u.pathname === "/api/summary") return json(res, 200, summary());
    if (u.pathname === "/api/tape") return json(res, 200, tape(limit));
    if (u.pathname === "/api/posts") return json(res, 200, posts(limit));
    if (u.pathname === "/api/batch") {
      const mints = (u.searchParams.get("mints") ?? "").split(",").filter((m) => MINT.test(m)).slice(0, 100);
      return json(res, 200, batch(mints));
    }
    const m = /^\/api\/coin\/([^/]+)$/.exec(u.pathname);
    if (m) {
      if (!MINT.test(m[1])) return json(res, 400, { error: "not a mint address" });
      const c = await coin(m[1]);
      return c ? json(res, 200, c) : json(res, 404, { error: "assay hasn't seen this mint" });
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    console.error(`[api] ${(e as Error).message}`);
    json(res, 500, { error: "internal" });
  }
}).listen(PORT, mod.api.host, () => console.log(`assay api on ${mod.api.host}:${PORT}`));
