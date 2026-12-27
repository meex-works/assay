// Posted against held back, picked one way everywhere. src/run.ts holds back a fixed share of pure coins
// (post.control_share in config/assay.yaml) by the first byte of the mint's SHA-256, and watches them unposted. The
// summary, the report, the API's labels and scripts/scorecard.ts all pick the groups by that same hash, never by the
// post's state: a held-back coin can also be capped, and a capped or unposted coin can later break or die, and its
// state then says nothing about which group it was in.
import { createHash } from "node:crypto";

export const isControl = (mint: string, share: number) => createHash("sha256").update(mint).digest()[0] < 256 * share;

// posted: it reached the channel. control: held back by the hash. capped: still marked capped (the hourly limit).
// unposted: not held back and never sent (the hourly limit before it broke or died, or posting was off). A coin judged
// over a minute late (the trade feed was behind) gets no post row in either group: a `judged_late` gap; so does one
// that broke in the stay_pure_for wait (src/stay.ts): a `broke_before_post` gap. Only posted and control are compared;
// the other two are in neither group.
export type Kind = "posted" | "control" | "capped" | "unposted";
export function kindOf(p: { mint: string; channel_msg: unknown; state: string }, share: number): Kind {
  if (isControl(p.mint, share)) return "control";
  if (p.channel_msg != null) return "posted";
  return p.state === "capped" ? "capped" : "unposted";
}
