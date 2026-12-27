// stay_pure_for (config/lenses/pure.yaml, docs/pure.md): the verdict is still written at min_age, but a pure coin is
// posted only once the checklist has held for stay_pure_for more. Posting at 0:30 walked readers into the dev's sell;
// the wait gives that sell (and a late bundle) the time to show before anyone is sent in. During the wait the coin is
// watched unposted (src/tape.ts), so the same checks that edit a post can stop one; then the checklist runs again on
// the coin as it stands. A coin that breaks in the wait gets no post row in either group (src/group.ts): posted and
// held-back coins lose it alike.
import type { Verdict } from "./pure.ts";

/** The part of a watch (src/tape.ts) the wait reads. */
export type Watched = { pure: boolean; dead: boolean; brokeReason: string | null; checking: boolean };
export type Stayed = { ok: true; verdict: Verdict } | { ok: false; reason: string };

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const CHECKING_MAX_MS = 5_000;   // a late-bundle lookup still running at the end of the wait: its answer, up to this long

/**
 * Waits `stayFor`, then says whether the coin may be posted. Not if its watch broke (the dev sold, a late bundle, dead)
 * or the checklist, run again (`recheck`: the coin as it stands), no longer passes. The verdict to post is the recheck's,
 * so the post's facts are as of the post.
 */
export async function stayPure(o: { stayFor: number; watch: Watched | null; recheck: () => Promise<Verdict | { dead: string }>;
  sleep?: (ms: number) => Promise<void> }): Promise<Stayed> {
  const sleep = o.sleep ?? pause;
  await sleep(o.stayFor);
  for (let waited = 0; o.watch?.checking && waited < CHECKING_MAX_MS; waited += 100) await sleep(100);
  const broke = (w: Watched) => (w.dead ? "dead" : !w.pure ? (w.brokeReason ?? "no longer pure") : null);
  if (o.watch && broke(o.watch)) return { ok: false, reason: broke(o.watch)! };
  const v = await o.recheck();
  if ("dead" in v) return { ok: false, reason: v.dead };
  if (!v.pure) return { ok: false, reason: v.checks.find((c) => c.result === "fail")?.fact ?? "a check could no longer be confirmed" };
  if (!v.alive) return { ok: false, reason: "no longer alive" };
  // the watch may have broken while the checklist ran
  if (o.watch && broke(o.watch)) return { ok: false, reason: broke(o.watch)! };
  return { ok: true, verdict: v };
}
