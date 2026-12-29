import { describe, expect, test } from "bun:test";
import { kept } from "../src/web/resource.ts";

// A stand-in for a Solid resource: what `kept` reads (latest, error, state), set by hand.
type State = "unresolved" | "pending" | "ready" | "refreshing" | "errored";
const fake = <T>() => {
  const r = { latest: undefined as T | undefined, error: undefined as unknown, state: "unresolved" as State };
  return {
    r,
    load: (v: T) => Object.assign(r, { latest: v, error: undefined, state: "ready" }),
    fetching: () => Object.assign(r, { state: r.latest === undefined ? "pending" : "refreshing" }),
    fail: (e: unknown) => Object.assign(r, { error: e, state: "errored" }),
  };
};

describe("kept", () => {
  test("a failed refetch for the same key keeps the last good value", () => {
    const f = fake<string>();
    let key = "A";
    const read = kept(f.r, () => key);
    f.load("a"); expect(read()).toBe("a");
    f.fetching(); expect(read()).toBe("a");
    f.fail(new Error("503")); expect(read()).toBe("a");
    expect(read.error()).toBeInstanceOf(Error);
  });

  test("a change of key drops the value: loading or failing for B never shows A's", () => {
    const f = fake<string>();
    let key = "A";
    const read = kept(f.r, () => key);
    f.load("a"); expect(read()).toBe("a");
    key = "B"; f.fetching();
    expect(read()).toBeUndefined();
    f.fail(new Error("503"));
    expect(read()).toBeUndefined();
    f.load("b"); expect(read()).toBe("b");
  });

  test("a value known for a key comes back when the page returns to it and that fetch fails", () => {
    const f = fake<string>();
    let key = "A";
    const read = kept(f.r, () => key);
    f.load("a"); read();
    key = "B"; f.fetching(); f.fail(new Error("503")); expect(read()).toBeUndefined();
    key = "A"; f.fetching(); expect(read()).toBe("a");
    f.fail(new Error("503")); expect(read()).toBe("a");
  });

  test("a value is recorded for the key it was read under, not for a key that has not loaded", () => {
    const f = fake<string>();
    let key = "A";
    const read = kept(f.r, () => key);
    f.load("a"); read();
    // Never read while B was ready: B's value was never seen, so a failure for B shows nothing.
    key = "B"; f.fetching(); f.fail(new Error("503"));
    expect(read()).toBeUndefined();
  });

  test("no key (null or false, as a resource source) means no value", () => {
    const f = fake<string>();
    let key: string | null = "A";
    const read = kept(f.r, () => key);
    f.load("a"); read();
    // Solid ends a load with no source by keeping the old value, as ready.
    key = null; expect(read()).toBeUndefined();
    key = "A"; expect(read()).toBe("a");
  });

  test("without a key it keeps the last good value across every refetch", () => {
    const f = fake<number>();
    const read = kept(f.r);
    expect(read()).toBeUndefined();
    f.load(1); expect(read()).toBe(1);
    f.fetching(); f.fail("down"); expect(read()).toBe(1);
    f.load(2); expect(read()).toBe(2);
  });
});
