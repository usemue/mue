// The in-memory limit helpers (ratelimit.ts), as pure units.
import { describe, expect, test } from "bun:test";
import { putCapped } from "../src/server/ratelimit.ts";

describe("putCapped", () => {
  test("FM: a full deferral map drops its oldest entry, never all: the newer ones keep their place", () => {
    const m = new Map<string, number>();
    for (const [i, k] of ["a", "b", "c"].entries()) putCapped(m, k, i, 3);
    putCapped(m, "d", 3, 3);
    expect([...m.entries()]).toEqual([["b", 1], ["c", 2], ["d", 3]]);
    // Deferred again: it moves last, and nothing else goes.
    putCapped(m, "b", 9, 3);
    expect([...m.entries()]).toEqual([["c", 2], ["d", 3], ["b", 9]]);
  });
});
