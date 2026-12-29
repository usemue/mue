// The over-time charts' columns (pages/analytics.tsx, `Columns`): a series longer than a card has room for is merged.

/** A column of a chart: the first and last time it covers (the same for one point) and its value, null when nothing was reported. */
export interface Column { from: string; to: string; n: number | null }

/** The most columns drawn: at least 2px each in a chart of two cards across (401px). */
export const MAX_COLUMNS = 180;

/** `points` in at most `most` columns: equal runs of neighbours, each its peak, so a maximum shared by several series still holds. */
export function mergeColumns(points: { time: string; n: number | null }[], most = MAX_COLUMNS): Column[] {
  const size = Math.max(1, Math.ceil(points.length / most));
  return Array.from({ length: Math.ceil(points.length / size) }, (_, i) => {
    const run = points.slice(i * size, (i + 1) * size);
    const reported = run.flatMap((p) => (p.n === null ? [] : [p.n]));
    return { from: run[0]!.time, to: run.at(-1)!.time, n: reported.length ? Math.max(...reported) : null };
  });
}
