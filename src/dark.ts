// The dark hours: hours when our trade feed was down or mostly down, found from the verdicts themselves (every coin judged
// without its trades reads dead at 0:30, so almost none are alive). One rule for scripts/scorecard.ts and
// scripts/dataset.ts. An hour is dark when it saw under 100 launches, or far fewer coins alive than the hours around it
// (within 3.5 days, among hours that had any). The neighbourhood, not the whole run: the alive share moves with the
// market, and a long outage (11-10 → 11-23 every coin read dead, the trade feed was down) drags a whole-run median to
// zero, which flags nothing. An hour with no lit hour near it is dark when it has no coin alive.
export const HOUR = 3_600_000;
export type HourCount = { judged: number; alive: number };

export function darkHours(hours: Map<number, HourCount>): Set<number> {
  const hourList = [...hours].sort((a, b) => a[0] - b[0]);
  const lit = hourList.filter(([, s]) => s.judged >= 100 && s.alive > 0).map(([h, s]) => [h, s.alive / s.judged] as [number, number]);
  const localMedian = (h: number) => {
    const xs = lit.filter(([t]) => Math.abs(t - h) <= 84 * HOUR).map(([, x]) => x).sort((a, b) => a - b);
    return xs.length ? xs[xs.length >> 1] : null;
  };
  return new Set(hourList.filter(([h, s]) => {
    if (s.judged < 100) return true;
    const m = localMedian(h);
    return m == null ? s.alive === 0 : s.alive / s.judged < 0.2 * m;
  }).map(([h]) => h));
}

/** Dark hours as [from, to) spans, neighbouring hours joined. */
export function spans(dark: Iterable<number>): [number, number][] {
  const out: [number, number][] = [];
  for (const h of [...dark].sort((a, b) => a - b)) { const last = out.at(-1); if (last && last[1] === h) last[1] = h + HOUR; else out.push([h, h + HOUR]); }
  return out;
}
