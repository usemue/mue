import { expect, test } from "bun:test";
import { defaultPicks, revBefore, revInput } from "../src/web/doc-compare.ts";

test("a typed revision: a bare number gains its r, anything else goes to the server as typed", () => {
  expect(revInput("12")).toBe("r12");
  expect(revInput(" r12 ")).toBe("r12");
  expect(revInput("abc1234")).toBe("abc1234");
  expect(revInput("not a rev")).toBe("not a rev");
});

test("the revision before: the previous workspace revision, none before the first", () => {
  expect(revBefore(7)).toBe(6);
  expect(revBefore(2)).toBe(1);
  expect(revBefore(1)).toBeNull();
});

test("default picks: the latest change, and a one-revision file compares its creation", () => {
  expect(defaultPicks([9, 4, 2])).toEqual({ from: "r4", to: "r9" });
  expect(defaultPicks([5])).toEqual({ from: "r4", to: "r5" });
  expect(defaultPicks([1])).toBeNull();
  expect(defaultPicks([])).toBeNull();
});
