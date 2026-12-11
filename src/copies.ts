// "First seen" for a coin's picture: every launch on record (since 4 Nov 2026) whose image hashes the same, oldest first,
// summed up for the coin page and the landing page's lookup. The rows come through the launches_image index
// (src/queries.ts copiesOf); the most-copied picture so far has ~5k launches, so this stays a small read.
export type CopyRow = { mint: string; symbol: string | null; name: string | null; seen_ms: number; creator: string | null };
export type Copies = {
  first: { mint: string; symbol: string | null; name: string | null; at: number };
  isFirst: boolean;
  launches: number;
  creators: number;
  perDay: [day: number, launches: number][];   // UTC day starts in ms, every day from the first to the last, zeros included
};
const DAY = 86_400_000;

export function copies(rows: CopyRow[], self: string): Copies | null {
  if (!rows.length) return null;
  const first = rows.reduce((a, b) => (b.seen_ms < a.seen_ms ? b : a));
  const counts = new Map<number, number>();
  for (const r of rows) { const d = Math.floor(r.seen_ms / DAY) * DAY; counts.set(d, (counts.get(d) ?? 0) + 1); }
  const days = [...counts.keys()];
  const perDay: [number, number][] = [];
  for (let d = Math.min(...days); d <= Math.max(...days); d += DAY) perDay.push([d, counts.get(d) ?? 0]);
  return {
    first: { mint: first.mint, symbol: first.symbol, name: first.name, at: first.seen_ms },
    isFirst: first.mint === self,
    launches: rows.length,
    creators: new Set(rows.map((r) => r.creator).filter(Boolean)).size,
    perDay,
  };
}
