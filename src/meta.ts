// L1: the coin's metadata JSON, its image, and its links. Every fetch is bounded; a fetch that fails or times out is
// recorded as "unknown", never as a fail, because a slow gateway says nothing about the coin.
import { createHash } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream";
import { constants as z, createBrotliDecompress, createUnzip } from "node:zlib";

// Measured 2026-11-04: ipfs.io, dweb.link, w3s.link and nftstorage.link rate-limit at assay's volume (429 in 0.1 s);
// pump's own Pinata gateway is fast but only serves what pump pinned (403 otherwise); Filebase (0.2 s) and 4everland
// (0.4 s) serve anything. So those three race first, and the slow or rate-limited ones are the fallback.
const FIRST = ["https://pump.mypinata.cloud/ipfs/", "https://ipfs.filebase.io/ipfs/", "https://4everland.io/ipfs/"];
const REST = ["https://gateway.pinata.cloud/ipfs/", "https://ipfs.io/ipfs/"];
export const metaStats = { ok: 0, failed: 0 };
const UA = { "user-agent": "assay/0.1 (+https://github.com/meex-works/assay)" };

/** At most `max` bytes of a body; the rest is never downloaded (`stop` closes what's under it). */
async function capped(body: AsyncIterable<Uint8Array>, max: number, stop: () => void): Promise<Buffer> {
  const parts: Buffer[] = [];
  let n = 0;
  for await (const c of body) {
    parts.push(Buffer.from(c)); n += c.length;
    if (n >= max) { stop(); break; }
  }
  const b = Buffer.concat(parts);
  return b.length > max ? b.subarray(0, max) : b;
}

const until = (ms: number, cancel?: AbortSignal) => (cancel ? AbortSignal.any([cancel, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

/** The fixed IPFS gateways only: fetch keeps one pool per origin, and these are five origins. A refused body is
 *  cancelled, not left to the garbage collector (an unread body holds its connection), and `cancel` stops a gateway
 *  that lost the race. Redirects aren't followed by fetch: 4everland answers every CID with a 301 to
 *  <cid>.ipfs.4everland.io (checked 12-13), a new origin per coin, so the hop goes over its own connection. */
export async function get(url: string, ms: number, max = 2_000_000, cancel?: AbortSignal): Promise<Buffer | null> {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: until(ms, cancel), redirect: "manual", headers: UA });
    if (r.status >= 300 && r.status < 400) {
      const to = r.headers.get("location");
      await r.body?.cancel().catch(() => {});
      const left = ms - (Date.now() - t0);
      return to && left > 0 ? getOnce(new URL(to, url).href, left, max, cancel) : null;
    }
    if (!r.ok) { await r.body?.cancel().catch(() => {}); return null; }
    return r.body ? await capped(r.body, max, () => {}) : Buffer.alloc(0);
  } catch { return null; }
}

/** Any other host (a coin's website, its Telegram link, metadata or an image off IPFS): one connection, closed after
 *  the request. 12-13: Node 22's fetch keeps a connection pool for every origin it has ever called and never drops it;
 *  ~700 coin websites an hour grew the heap ~34 MB an hour until V8 ran out (the near-daily restarts). Like fetch, it
 *  follows up to 20 redirects and decodes a slightly broken gzip or brotli body instead of refusing it. */
export async function getOnce(url: string, ms: number, max = 2_000_000, cancel?: AbortSignal): Promise<Buffer | null> {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return get(url, ms, max, cancel);   // data: and the like: no host, no pool
  const signal = until(ms, cancel);
  for (let hop = 0; hop <= 20; hop++) {
    let res: IncomingMessage;
    try {
      res = await new Promise<IncomingMessage>((resolve, reject) => {
        const send = u.protocol === "https:" ? httpsRequest : httpRequest;
        const req = send(u, { agent: false, signal, headers: { ...UA, "accept-encoding": "gzip, deflate, br" } }, resolve);
        req.on("error", reject);
        req.end();
      });
    } catch { return null; }
    const code = res.statusCode ?? 0;
    if (code >= 300 && code < 400 && res.headers.location) {
      res.destroy();
      try { u = new URL(res.headers.location, u); } catch { return null; }
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      continue;
    }
    if (code < 200 || code >= 300) { res.destroy(); return null; }
    const enc = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
    const unzip = enc === "br" ? createBrotliDecompress({ flush: z.BROTLI_OPERATION_FLUSH, finishFlush: z.BROTLI_OPERATION_FLUSH })
      : enc === "gzip" || enc === "x-gzip" || enc === "deflate" ? createUnzip({ flush: z.Z_SYNC_FLUSH, finishFlush: z.Z_SYNC_FLUSH }) : null;
    // pipeline, not pipe: a response that dies mid-body must end the decompressor too, or the read below waits forever
    const body = unzip ? pipeline(res, unzip, () => {}) : res;
    try { return await capped(body, max, () => res.destroy()); } catch { return null; } finally { res.destroy(); }
  }
  return null;
}

export function anyOf(urls: string[], ms: number, max?: number): Promise<Buffer | null> {
  const losers = new AbortController();
  return new Promise((resolve) => {
    let left = urls.length;
    for (const u of urls) get(u, ms, max, losers.signal).then((b) => {
      if (b) { resolve(b); losers.abort(); } else if (--left === 0) resolve(null);
    });
  });
}

/** IPFS content: pump's gateway first (1.5 s), then the others raced. Anything else: fetched as given, on its own connection. */
async function race(url: string, ms: number, max?: number): Promise<Buffer | null> {
  const cid = /\/ipfs\/([^?#]+)/.exec(url)?.[1] ?? (url.startsWith("ipfs://") ? url.slice(7) : null);
  if (!cid) return getOnce(url, ms, max);
  return (await anyOf(FIRST.map((g) => g + cid), Math.min(ms, 2500), max)) ?? (await anyOf(REST.map((g) => g + cid), ms, max));
}

export type Meta = {
  ok: boolean; description: string | null; image: string | null; imageSha: string | null;
  links: { twitter: string | null; telegram: string | null; website: string | null };
  website: "shows_mint" | "no_mint" | "unknown" | null;
  telegram: "resolves" | "missing" | "unknown" | null;
  twitterShape: "profile" | "post" | "community" | "other" | null;
};

const clean = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

export async function fetchMeta(uri: string, mint: string): Promise<Meta> {
  const out: Meta = { ok: false, description: null, image: null, imageSha: null, links: { twitter: null, telegram: null, website: null }, website: null, telegram: null, twitterShape: null };
  const raw = await race(uri, 4000, 200_000);
  if (!raw) { metaStats.failed++; return out; }
  let j: Record<string, unknown>;
  try { j = JSON.parse(raw.toString("utf8")); } catch { metaStats.failed++; return out; }
  out.ok = true; metaStats.ok++;
  out.description = clean(j.description);
  out.image = clean(j.image);
  out.links = { twitter: clean(j.twitter), telegram: clean(j.telegram), website: clean(j.website) };
  const [img, site, tg] = await Promise.all([
    out.image ? race(out.image, 5000) : null,
    out.links.website ? getOnce(out.links.website, 5000, 1_000_000) : null,
    out.links.telegram ? getOnce(out.links.telegram, 4000, 200_000) : null,
  ]);
  if (img) out.imageSha = createHash("sha256").update(img).digest("hex");
  // A site that doesn't show the mint in its HTML may render it with JavaScript: that's "unknown", not "no".
  if (out.links.website) out.website = site ? (site.toString("utf8").includes(mint) ? "shows_mint" : "unknown") : "unknown";
  if (out.links.telegram) out.telegram = tg ? (/tgme_page_title/.test(tg.toString("utf8")) ? "resolves" : "missing") : "unknown";
  if (out.links.twitter) {
    const t = out.links.twitter;
    out.twitterShape = /\/i\/communities\//.test(t) ? "community" : /\/status\/\d+/.test(t) ? "post" : /^(https?:\/\/)?(www\.)?(x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/?$/.test(t) ? "profile" : "other";
  }
  return out;
}
