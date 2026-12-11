// How a coin ended, for its page and the landing page's lookup: graduated (its pump.fun bonding curve reached `complete`
// and the coin moved to the AMM) or still open. Read from the chain on demand, one account through the run's RPC; the
// scorecard (scripts/scorecard.ts) reads the same flag in bulk. Graduation is final, so it is kept for good; "open" is
// read again after ten minutes, "missing" (a curve the RPC can't see yet, right after launch) after one. Reads share the
// engine's RPC key, so they are rationed to about one a second: a crawler walking coin pages can't push the engine into
// 429 backoff. The page never waits long on the chain: past the ration, on an RPC error, or when the read takes over
// 2.5 s, the answer is the last one we had, or "unread"; a slow read still lands in the cache for the next request.
import { PublicKey } from "@solana/web3.js";
import { PUMP } from "./pump.ts";
import { rpc } from "./rpc.ts";

export type Curve = "graduated" | "open" | "missing";
export type Outcome = { state: Curve | "unread"; readMs: number | null };
type Read = (method: string, params: unknown[]) => Promise<any>;

const DISC = Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]);   // BondingCurve's account discriminator (idl/pump.json)
const OPEN_MS = 10 * 60_000, MISSING_MS = 60_000, KEEP = 50_000, PER_SECOND = 1, BURST = 3, WAIT_MS = 2_500;

export const curveOf = (mint: string) =>
  PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()], new PublicKey(PUMP))[0].toBase58();

/** One getAccountInfo answer (base64, the first 49 bytes) → the curve's state. Anything not a pump curve throws. */
export function parseCurve(a: { owner: string; data: [string, string] } | null): Curve {
  if (!a) return "missing";
  const d = Buffer.from(a.data[0], "base64");
  if (a.owner !== PUMP || d.length < 49 || !d.subarray(0, 8).equals(DISC)) throw new Error(`not a pump bonding curve (owner ${a.owner})`);
  return d[48] === 1 ? "graduated" : "open";
}

export function outcomes(read: Read = rpc, now = () => Date.now(), waitMs = WAIT_MS) {
  const known = new Map<string, { state: Curve; at: number }>();
  const reading = new Map<string, Promise<Outcome>>();   // one read per mint at a time
  let tokens = BURST, filled = now();
  const fresh = (h: { state: Curve; at: number }) => h.state === "graduated" || now() - h.at < (h.state === "missing" ? MISSING_MS : OPEN_MS);
  return async function outcomeOf(mint: string): Promise<Outcome> {
    const hit = known.get(mint);
    if (hit && fresh(hit)) return { state: hit.state, readMs: hit.at };
    const stale: Outcome = hit ? { state: hit.state, readMs: hit.at } : { state: "unread", readMs: null };
    let p = reading.get(mint);
    if (!p) {
      const t = now();
      tokens = Math.min(BURST, tokens + ((t - filled) / 1000) * PER_SECOND);
      filled = t;
      if (tokens < 1) return stale;
      tokens -= 1;
      p = (async (): Promise<Outcome> => {
        try {
          const res = await read("getAccountInfo", [curveOf(mint), { encoding: "base64", dataSlice: { offset: 0, length: 49 }, commitment: "confirmed" }]);
          const state = parseCurve(res?.value ?? null);
          if (!known.has(mint) && known.size >= KEEP) known.delete(known.keys().next().value!);   // oldest first
          const at = now();
          known.set(mint, { state, at });
          return { state, readMs: at };
        } catch (e) {
          console.error(`[outcome] ${mint}: ${(e as Error).message}`);
          return stale;
        } finally { reading.delete(mint); }
      })();
      reading.set(mint, p);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Outcome>((r) => { timer = setTimeout(() => r(stale), waitMs); });
    try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
  };
}
