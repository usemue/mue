// The over-time charts' merge (src/web/columns.ts): a long series drawn in the columns a card has room for.
import { expect, test } from "bun:test";
import { MAX_COLUMNS, mergeColumns } from "../src/web/columns.ts";

const series = (n: number, f: (i: number) => number | null = (i) => i) => Array.from({ length: n }, (_, i) => ({ time: `t${i}`, n: f(i) }));

test("a series that fits is left as it is", () => {
  expect(mergeColumns(series(3))).toEqual([{ from: "t0", to: "t0", n: 0 }, { from: "t1", to: "t1", n: 1 }, { from: "t2", to: "t2", n: 2 }]);
  expect(mergeColumns(series(MAX_COLUMNS))).toHaveLength(MAX_COLUMNS);
  expect(mergeColumns([])).toEqual([]);
});

test("a longer one is merged by neighbours: each column has its first and last time and the peak, never more columns than fit", () => {
  expect(mergeColumns(series(7, (i) => [5, 1, null, 2, 9, 0, 3][i]!), 3)).toEqual([{ from: "t0", to: "t2", n: 5 }, { from: "t3", to: "t5", n: 9 }, { from: "t6", to: "t6", n: 3 }]);
  for (const n of [MAX_COLUMNS + 1, 721, 1441, 1500]) {
    const cols = mergeColumns(series(n));
    expect(cols.length).toBeLessThanOrEqual(MAX_COLUMNS);
    expect([cols[0]!.from, cols.at(-1)!.to, Math.max(...cols.map((c) => c.n!))]).toEqual(["t0", `t${n - 1}`, n - 1]);
  }
});

test("nothing reported stays apart from a reported 0", () => {
  expect(mergeColumns(series(4, (i) => (i < 2 ? null : i === 2 ? 0 : null)), 2).map((c) => c.n)).toEqual([null, 0]);
});
