import { expect, test } from "bun:test";
import { grouped } from "../src/web/grouped.ts";

test("runs at once after a quiet spell, then once per spell for everything meanwhile; an urgent call never waits", async () => {
  const at: number[] = [];
  const start = performance.now();
  const call = grouped(() => at.push(performance.now() - start), 200);
  call();
  expect(at).toHaveLength(1);
  for (let i = 0; i < 10; i++) call();
  expect(at).toHaveLength(1);
  await Bun.sleep(260);
  expect(at).toHaveLength(2);
  expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(195);
  call();
  call(true);
  expect(at).toHaveLength(3);
  // The urgent run took the waiting one with it.
  await Bun.sleep(260);
  expect(at).toHaveLength(3);
  call();
  expect(at).toHaveLength(4);
});
