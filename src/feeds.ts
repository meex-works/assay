// The two feeds. A: Alchemy Yellowstone gRPC, every successful transaction that touches pump's event authority (every
// pump instruction that emits an event), at PROCESSED. B: a Helius websocket on the mint-authority account, launches
// only: an independent second source for the launches, reconciled against A.
// Both reconnect with backoff; A resumes from the last slot it saw when the provider still holds it (Alchemy replays up
// to 6000 slots, Chainstack ~100); a provider that answers "too old" gets a fresh subscription instead (a gap).
import ClientModule, { CommitmentLevel } from "@triton-one/yellowstone-grpc";
import WebSocket from "ws";
import { secret, websocketUrl } from "./keys.ts";
import { mod } from "./config.ts";
import { EVENT_AUTHORITY, MINT_AUTHORITY, decodeGrpc, decodeLogs, type Decoded } from "./pump.ts";
import { feedSlots, txOnce } from "./clock.ts";

// lastSlot: the last transaction's slot (a reconnect replays from it). maxSlot: the highest slot delivered, which never
// steps back on a replay: how far the trade feed has got (src/clock.ts). skips: subscriptions that left slots never
// delivered (grpcSlots.holes).
export const feedStats = { grpc: { txs: 0, reconnects: 0, lastSlot: 0, maxSlot: 0, lastMs: 0, skips: 0, dupes: 0 }, helius: { notes: 0, reconnects: 0, lastMs: 0 } };
/** The stream's slots and the ranges it jumped over (src/clock.ts `feedSlots`): a coin with a hole in its trades gets no verdict. */
export const grpcSlots = feedSlots();
const grpcTxs = txOnce();   // a reconnect's replay sends the last slots again: each transaction counts once
// the package is CommonJS; its default export is the client class at runtime
const Client: any = (ClientModule as any).default ?? ClientModule;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// "11 OUT_OF_RANGE: broadcast from <slot> is not available" (Chainstack) and the like: replaying that far is impossible,
// and retrying the same slot would never connect.
const TOO_OLD = /out_of_range|not available|from.?slot/i;

/**
 * The gRPC channel's options. 12-27: grpc-js leaves HTTP/2 at Node's default 64 KB flow-control window, and the server
 * may send only a window's worth per round trip: ~1.4 MB/s from the box (20 ms). pump.fun outgrew that by late December
 * (~55 tx/s on 11-24, ~480 tx/s on 12-27) and the stream fell further behind every minute: 850 slots before the
 * 12-27 restart, every pure coin judged late, no post from 12-24 on. A Mac probe the same day, the same subscription for
 * 45 s each: 64 KB fell 10 slots behind every 5 s (185 tx/s); 16 MB stayed at the tip (384 tx/s).
 */
export const GRPC_OPTIONS = { "grpc.max_receive_message_length": 64 * 1024 * 1024, "grpc-node.flow_control_window": 16 * 1024 * 1024 };

// 11-26 (confirmed with the provider's support): destroy()/end() only close OUR side, so the server kept the subscription,
// and one of the plan's two stream slots, for ~40 s after each drop ("8 RESOURCE_EXHAUSTED: Concurrent Yellowstone
// Geyser stream limit reached" on the reconnect). cancel() ends it server-side; our own cancel echoes back as CANCELLED,
// which is a normal stop, not an error.
let current: any = null;
/** Cancel the open stream so its slot frees now (shutdown calls this). */
export function cancelGrpc(): void { try { current?.cancel(); } catch {} }

/** `savedSlot`: the last saved trade's slot, where a process start's first subscription leaves off from. */
export async function runGrpc(onTx: (d: Decoded) => void, savedSlot = 0): Promise<never> {
  const token = secret("grpc");
  let replay = true;
  // 12-03: ONE client for the process. A new Client on every reconnect opened a new gRPC channel each time and never closed
  // the old one; grpc-js keeps open channels registered, so ~8 reconnects an hour stranded ~8 channels an hour. A channel
  // reconnects its own transport; it's replaced (and the old one closed) only after a failed connect.
  let client: InstanceType<typeof Client> | null = null;
  const dropClient = () => { try { (client as any)?._client?.close?.(); } catch {} client = null; };
  for (let attempt = 0; ; attempt++) {
    let stream: any = null;
    let stopping: string | null = null;
    const stop = (why: string) => { if (stopping) return; stopping = why; try { stream?.cancel(); } catch {} };
    try {
      client ??= new Client(mod.providers.grpc_endpoint, token, GRPC_OPTIONS);
      stream = await client.subscribe();
      current = stream;
      const done = new Promise<void>((resolve) => {
        stream.on("error", (e: Error) => { if (!stopping) console.error(`[grpc] ${e.message.slice(0, 160)}`); if (TOO_OLD.test(e.message)) replay = false; resolve(); });
        stream.on("end", () => resolve());
        stream.on("close", () => resolve());
      });
      stream.on("data", (u: any) => {
        if (!u.transaction) return;
        const seen = Date.now();
        const slot = Number(u.transaction.slot);
        feedStats.grpc.txs++; feedStats.grpc.lastMs = seen; feedStats.grpc.lastSlot = slot; replay = true;
        const h = grpcSlots.delivered(slot);   // records a hole before max moves past it
        feedStats.grpc.maxSlot = grpcSlots.max;
        if (h) { feedStats.grpc.skips++; console.error(`[grpc] ${h.why === "tip" ? "started at the tip" : "replayed from later than asked"}: slots ${h.lo}–${h.hi} (${h.hi - h.lo + 1}) not delivered in full; coins launched up to ${h.hi} and not yet judged get no verdict`); }
        const d = decodeGrpc(u, seen);
        if (!d || !(d.launches.length || d.trades.length)) return;
        if (grpcTxs.first(slot, d.sig)) onTx(d); else feedStats.grpc.dupes++;
      });
      const req: any = {
        accounts: {}, slots: {}, blocks: {}, blocksMeta: {}, entry: {}, transactionsStatus: {}, accountsDataSlice: [],
        transactions: { pump: { vote: false, failed: false, accountInclude: [EVENT_AUTHORITY], accountExclude: [], accountRequired: [] } },
        commitment: CommitmentLevel.PROCESSED,
      };
      const from = feedStats.grpc.lastSlot && replay ? feedStats.grpc.lastSlot - 2 : null;
      if (from != null) req.fromSlot = String(from);
      grpcSlots.subscribe(from, savedSlot);   // null: starts at the tip
      await new Promise<void>((res, rej) => stream.write(req, (e: Error | null) => (e ? rej(e) : res())));
      const ping = setInterval(() => stream.write({ ping: { id: 1 }, accounts: {}, slots: {}, transactions: {}, transactionsStatus: {}, blocks: {}, blocksMeta: {}, entry: {}, accountsDataSlice: [] }), 10_000);
      // a stream that goes silent for 30 s is dead even if nobody said so
      const watchdog = setInterval(() => {
        if (Date.now() - feedStats.grpc.lastMs > 30_000) { console.error("[grpc] stream went quiet; cancelling"); stop("quiet"); }
      }, 5_000);
      attempt = 0;
      await done;
      clearInterval(ping); clearInterval(watchdog);
      // a silent stream may sit on a dead connection (a NAT or load balancer dropped it without a word, and the channel
      // has no keepalive): replace the channel, or every reconnect rides the same dead socket until the kernel gives up
      // (~15 min on Linux). dropClient closes the old one, so nothing is stranded (lite review 12-09)
      if ((stopping as string | null) === "quiet") dropClient();
    } catch (e) {
      console.error(`[grpc] connect failed: ${(e as Error).message.slice(0, 160)}`);
      if (TOO_OLD.test((e as Error).message)) replay = false;
      else dropClient();   // a fresh channel next time; a replay that's too old isn't the channel's fault
    }
    stop("closed");   // whatever ended it, make sure the server lets the slot go before we reconnect
    if (current === stream) current = null;
    feedStats.grpc.reconnects++;
    await sleep(Math.min(30_000, 1000 * 2 ** attempt));
  }
}

export async function runWebsocket(onLaunch: (d: Decoded) => void): Promise<never> {
  const url = websocketUrl(mod.providers.websocket);
  for (let attempt = 0; ; attempt++) {
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(url);
      const ping = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), 20_000);
      ws.on("open", () => {
        attempt = 0;
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "logsSubscribe", params: [{ mentions: [MINT_AUTHORITY] }, { commitment: "processed" }] }));
      });
      ws.on("message", (buf) => {
        const m = JSON.parse(String(buf));
        if (m.method !== "logsNotification") return;
        const seen = Date.now();
        feedStats.helius.notes++; feedStats.helius.lastMs = seen;
        const v = m.params.result.value;
        if (v.err) return;
        const d = decodeLogs(v.signature, m.params.result.context.slot, seen, v.logs);
        if (d.launches.length) onLaunch(d);
      });
      const end = () => { clearInterval(ping); resolve(); };
      ws.on("close", end);
      ws.on("error", (e) => { console.error(`[helius] ${e.message.slice(0, 160)}`); ws.close(); });
    });
    feedStats.helius.reconnects++;
    await sleep(Math.min(30_000, 1000 * 2 ** attempt));
  }
}
