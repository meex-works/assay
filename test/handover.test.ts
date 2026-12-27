// The stay_pure_for wait's watch becomes the post's (src/tape.ts handOver). A break seen while the post was still being
// sent found no post to edit and no post row to mark (light review 12-27): handOver applies it once the row exists.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "assay-hand-"));
process.env.ASSAY_STORE_PATH = join(dir, "assay.db");
process.env.ASSAY_FUNDING = "false"; process.env.ASSAY_METADATA = "false"; process.env.ASSAY_POST_DRY = "true";
const WSOL = "So11111111111111111111111111111111111111112";
globalThis.fetch = (async () => ({ json: async () => ({ [WSOL]: { usdPrice: 100, decimals: 9 } }) })) as unknown as typeof fetch;
const { Coin } = await import("../src/coin.ts");
const { db, insPost } = await import("../src/store.ts");
const { SOL_QUOTE } = await import("../src/pump.ts");
const { startWatch, onTrade, handOver } = await import("../src/tape.ts");
await new Promise((r) => setTimeout(r, 0));
const log = console.log; console.log = () => {};   // the dry Telegram prints its edits and comments
after(() => { console.log = log; db.close(); rmSync(dir, { recursive: true, force: true }); });

const M = 1_000_000n;
let n = 0;
function coin(mint: string, price: number) {
  const T0 = Date.now() - 62_000;   // launched 1:02 ago: the post is going out now
  const launch = { sig: `l-${mint}`, slot: 1000, seenMs: T0, mint, curve: "C", creator: "DEV", signer: "DEV", name: "T", symbol: "T", uri: "",
    quoteMint: SOL_QUOTE, mayhem: false, holderReward: false, cashback: false, creatorFeeBps: 0, depth: 0, tokenProgram: "", supply: 1_000_000_000n * M };
  const c = new Coin(launch);
  const tr = (user: string, ms: number, isBuy: boolean, tokens: bigint) =>
    c.add({ sig: `t${n++}`, slot: 1000 + n, seenMs: T0 + ms, mint, user, isBuy, tokens, quote: tokens / 1000n, price, ixName: isBuy ? "buy" : "sell" });
  tr("DEV", 0, true, 20_000_000n * M);
  for (const [i, w] of ["A", "B", "C"].entries()) tr(w, 2_000 + i * 1000, true, 10_000_000n * M);
  return { c, tr, T0 };
}
const row = (mint: string) => db.prepare(`SELECT state, broke_ms, broke_reason, text FROM posts WHERE mint = ?`).get(mint) as any;

test("the dev sells while the post is being sent: once posted, the post is edited and its row reads broken", async () => {
  const { c, tr } = coin("SELLpump", 100);
  const w = startWatch(c, false, null, "PURE LAUNCH  $T", Date.now() - 32_000, ["A", "B", "C"]);
  tr("DEV", 61_000, false, 20_000_000n * M);   // the whole buy, mid-send
  onTrade(w, Date.now());
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.pure, false);
  assert.equal(row("SELLpump"), undefined, "no post row yet: event() had nothing to mark");
  insPost.run("SELLpump", Date.now(), 77, null, "PURE LAUNCH  $T", "pure");
  await handOver(w, 77, "PURE LAUNCH  $T");
  const r = row("SELLpump");
  assert.equal(r.state, "broken");
  assert.equal(r.broke_reason, "Dev sold their whole buy.");
  assert.equal(r.broke_ms, w.brokeMs);
  assert.match(r.text, /No longer pure at 1:0\d after launch: dev sold their whole buy\./);
  assert.equal(w.posted, true);
  assert.equal(w.channelMsg, 77);
  assert.equal(w.events, 1, "the break is threaded too");
});

test("the coin dies while the post is being sent: the post and its row say dead", async () => {
  const { c, tr } = coin("DEADpump", 1e-7);   // market cap far under $2.75K
  const w = startWatch(c, false, null, "PURE LAUNCH  $T", Date.now() - 32_000, ["A", "B", "C"]);
  tr("A", 61_000, true, 1n * M);
  onTrade(w, Date.now());
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.dead, true);
  insPost.run("DEADpump", Date.now(), 78, null, "PURE LAUNCH  $T", "pure");
  await handOver(w, 78, "PURE LAUNCH  $T");
  const r = row("DEADpump");
  assert.equal(r.state, "dead");
  assert.match(r.text, /Dead at 1:0\d after launch: market cap fell under \$2\.75K\. No longer watched\./);
});

test("nothing happened during the send: the row stays pure and the post isn't edited", async () => {
  const { c } = coin("CALMpump", 100);
  const w = startWatch(c, false, null, "PURE LAUNCH  $T", Date.now() - 32_000, ["A", "B", "C"]);
  insPost.run("CALMpump", Date.now(), 79, null, "PURE LAUNCH  $T", "pure");
  await handOver(w, 79, "PURE LAUNCH  $T, as posted");
  assert.equal(row("CALMpump").state, "pure");
  assert.equal(w.text, "PURE LAUNCH  $T, as posted");
  assert.equal(w.events, 0);
});

test("held back (control): a break is recorded on its row, nothing is edited or threaded", async () => {
  const { c, tr } = coin("CTRLpump", 100);
  const w = startWatch(c, false, null, "PURE LAUNCH  $T", Date.now() - 32_000, ["A", "B", "C"]);
  tr("DEV", 61_000, false, 20_000_000n * M);
  onTrade(w, Date.now());
  await new Promise((r) => setTimeout(r, 10));
  insPost.run("CTRLpump", Date.now(), null, null, "PURE LAUNCH  $T", "control");
  await handOver(w, null, "PURE LAUNCH  $T");
  assert.equal(row("CTRLpump").state, "broken");
  assert.equal(row("CTRLpump").text, "PURE LAUNCH  $T", "the held-back text isn't edited");
  assert.equal(w.events, 0);
});
