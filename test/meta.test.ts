// meta.ts's fetching (12-13 heap fix): any host other than the IPFS gateways goes over its own connection, so the global
// fetch dispatcher never gains a pool per coin website (Node 22 kept every one forever: the near-daily heap OOM).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { anyOf, fetchMeta, get, getOnce } from "../src/meta.ts";

const MINT = "MintAddr1111111111111111111111111111111pump";
const BIG = 20_000_000;

type Srv = { server: Server; base: string; sent: { big: number }; closedAt: { slow: number | null } };

function serve(other?: string): Promise<Srv> {
  const sent = { big: 0 }, closedAt: { slow: number | null } = { slow: null };
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    const port = (server.address() as AddressInfo).port;
    if (path === "/ok") return res.end(`<html>hello ${MINT}</html>`);
    if (path === "/big") {   // 20 MB, written only as fast as the reader takes it
      res.writeHead(200, { "content-type": "application/octet-stream" });
      const more = () => { while (sent.big < BIG) { sent.big += 64_000; if (!res.write(Buffer.alloc(64_000, 97))) return res.once("drain", more); } res.end(); };
      res.on("close", () => res.removeAllListeners("drain"));
      return more();
    }
    if (path === "/missing") { res.writeHead(404); return res.end("no"); }
    if (path === "/moved") { res.writeHead(302, { location: "/ok" }); return res.end(); }
    if (path.startsWith("/hop/")) {   // /hop/6 → /hop/5 → … → /ok
      const n = Number(path.slice(5));
      res.writeHead(302, { location: n > 1 ? `/hop/${n - 1}` : "/ok" }); return res.end();
    }
    if (path === "/loop") { res.writeHead(302, { location: "/loop" }); return res.end(); }
    if (path === "/away" && other) { res.writeHead(301, { location: `${other}/ok` }); return res.end(); }
    if (path === "/gz") { res.writeHead(200, { "content-encoding": "gzip" }); return res.end(gzipSync(`zipped ${MINT}`)); }
    if (path === "/gz-cut") { const g = gzipSync(`cut ${MINT}`); res.writeHead(200, { "content-encoding": "gzip" }); return res.end(g.subarray(0, g.length - 8)); }
    if (path === "/gz-empty") { res.writeHead(200, { "content-encoding": "gzip" }); return res.end(); }
    if (path === "/br") { res.writeHead(200, { "content-encoding": "br" }); return res.end(brotliCompressSync(`brotli ${MINT}`)); }
    if (path === "/slow") { req.on("close", () => { closedAt.slow = Date.now(); }); return; }   // never answers
    if (path === "/meta.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ description: "d", image: `http://127.0.0.1:${port}/br`, website: `http://127.0.0.1:${port}/ok`, twitter: "https://x.com/someone" }));
    }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, sent, closedAt })));
}
const shut = (...ss: Srv[]) => { for (const s of ss) { s.server.closeAllConnections(); s.server.close(); } };

/** Pools held by fetch's global dispatcher, one per origin it has called. Throws if the probe can't see them. */
async function pools(): Promise<number> {
  const key = Symbol.for("undici.globalDispatcher.1");
  if (!(globalThis as any)[key]) await fetch("data:,x");   // make the dispatcher exist
  const agent = (globalThis as any)[key];
  const clients = Object.getOwnPropertySymbols(agent).find((s) => s.description === "clients");
  assert.ok(clients, "undici's pool map wasn't found: the pool assertions below would prove nothing");
  return (agent[clients] as Map<unknown, unknown>).size;
}

test("the pool probe sees a fetch to a new origin", async () => {
  const s = await serve();
  try {
    const before = await pools();
    await (await fetch(`${s.base}/ok`)).arrayBuffer();
    assert.equal(await pools(), before + 1);
  } finally { shut(s); }
});

test("getOnce reads a body, follows redirects (20 like fetch) and decodes gzip and brotli", async () => {
  const s = await serve();
  try {
    assert.match(String(await getOnce(`${s.base}/ok`, 2000)), new RegExp(MINT));
    assert.match(String(await getOnce(`${s.base}/moved`, 2000)), new RegExp(MINT));
    assert.match(String(await getOnce(`${s.base}/hop/6`, 2000)), new RegExp(MINT));
    assert.equal(String(await getOnce(`${s.base}/gz`, 2000)), `zipped ${MINT}`);
    assert.equal(String(await getOnce(`${s.base}/br`, 2000)), `brotli ${MINT}`);
  } finally { shut(s); }
});

test("getOnce reads a gzip body that's cut short or empty, as fetch does", async () => {
  const s = await serve();
  try {
    assert.equal(String(await getOnce(`${s.base}/gz-cut`, 2000)), `cut ${MINT}`);
    assert.equal((await getOnce(`${s.base}/gz-empty`, 2000))?.length, 0);
  } finally { shut(s); }
});

test("getOnce refuses a non-2xx, a redirect loop, a bad URL and a host that never answers", async () => {
  const s = await serve();
  try {
    assert.equal(await getOnce(`${s.base}/missing`, 2000), null);
    assert.equal(await getOnce(`${s.base}/loop`, 2000), null);
    assert.equal(await getOnce("not a url", 2000), null);
    const t = Date.now();
    assert.equal(await getOnce(`${s.base}/slow`, 300), null);
    assert.ok(Date.now() - t < 2000, "the timeout ends a host that never answers");
  } finally { shut(s); }
});

test("getOnce and get stop at the cap: the rest of the body is never sent", async () => {
  for (const read of [getOnce, get]) {
    const s = await serve();
    try {
      assert.equal((await read(`${s.base}/big`, 5000, 100_000))?.length, 100_000);
      await new Promise((r) => setTimeout(r, 200));
      assert.ok(s.sent.big < BIG / 2, `${read.name}: the server sent ${s.sent.big} of ${BIG} bytes`);
    } finally { shut(s); }
  }
});

test("a data: URL still reads (no host, so no pool)", async () => {
  assert.equal(String(await getOnce("data:,hello", 2000)), "hello");
});

test("many hosts leave no pools behind in fetch's dispatcher", async () => {
  const servers = await Promise.all(Array.from({ length: 12 }, () => serve()));
  try {
    const before = await pools();
    for (const { base } of servers) assert.ok(await getOnce(`${base}/ok`, 2000));
    assert.equal(await pools(), before, "getOnce never touches the global dispatcher");
  } finally { shut(...servers); }
});

test("a gateway that redirects to another host is followed without a pool for that host", async () => {
  const far = await serve();
  const gw = await serve(far.base);
  try {
    await (await fetch(`${gw.base}/ok`)).arrayBuffer();   // the gateway's own pool, as in production
    const before = await pools();
    assert.match(String(await get(`${gw.base}/away`, 2000)), new RegExp(MINT));
    assert.equal(await pools(), before, "the redirect's host got no pool");
    assert.equal(await get(`${gw.base}/missing`, 2000), null);
  } finally { shut(gw, far); }
});

test("anyOf returns the first answer and cancels the gateways still going", async () => {
  const s = await serve();
  try {
    const t = Date.now();
    assert.match(String(await anyOf([`${s.base}/slow`, `${s.base}/ok`], 5000)), new RegExp(MINT));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(s.closedAt.slow != null && s.closedAt.slow - t < 1000, "the slow gateway was cancelled, not left to its 5 s timeout");
  } finally { shut(s); }
});

test("fetchMeta checks the website and image over their own connections", async () => {
  const s = await serve();
  try {
    const before = await pools();
    const m = await fetchMeta(`${s.base}/meta.json`, MINT);
    assert.equal(m.ok, true);
    assert.equal(m.website, "shows_mint");
    assert.ok(m.imageSha);
    assert.equal(m.twitterShape, "profile");
    assert.equal(await pools(), before);
  } finally { shut(s); }
});
