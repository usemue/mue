import { describe, expect, test } from "bun:test";
import { failReason } from "../src/domain/fail-reason.ts";
import { endedNow, stillShowing } from "../src/web/thread-state.ts";

describe("endedNow", () => {
  test("an ending action whose response ends an open thread has ended it", () => {
    for (const from of ["blocked", "ready", "claimed", "waiting"])
      for (const state of ["settled", "failed", "cancelled", "migrated"]) expect(endedNow(from, { state }, true)).toBe(true);
    // The exit route's response: the thread settles, its successors start elsewhere.
    expect(endedNow("claimed", { state: "settled", successors: [{ id: "th_2", channel: "a/b", state: "ready" }] }, true)).toBe(true);
  });
  test("cancel or fail ends the thread even when someone else's end rendered first", () => {
    // `from` is read before the request, so a live update that already shows the end does not hide yours.
    expect(endedNow("ready", { state: "cancelled" }, true)).toBe(true);
    expect(endedNow("claimed", { state: "failed" }, true)).toBe(true);
  });
  test("an action that leaves the thread open has not ended it", () => {
    for (const ends of [true, false])
      for (const state of ["blocked", "ready", "claimed", "waiting"]) expect(endedNow("claimed", { state }, ends)).toBe(false);
  });
  test("a response without a state (rename, follow, run) never navigates", () => {
    for (const res of [{}, { following: true }, undefined, null, { state: null }]) expect(endedNow("claimed", res, false)).toBe(false);
  });
  test("a thread that had already ended is not ended again", () => {
    for (const ends of [true, false]) {
      expect(endedNow("failed", { state: "failed" }, ends)).toBe(false);
      expect(endedNow("settled", { state: "settled" }, ends)).toBe(false);
      expect(endedNow("cancelled", { state: "failed" }, ends)).toBe(false);
    }
  });
  test("a reply or priority change processed after someone else's cancel stays put", () => {
    // The thread is ready; another session's cancel commits; then your reply or priority change is processed and
    // reports the current state. It did not end the thread, so the page stays.
    expect(endedNow("ready", { id: "ms_1", resumed: false, state: "cancelled" }, false)).toBe(false);
    expect(endedNow("ready", { state: "cancelled" }, false)).toBe(false);
    expect(endedNow("claimed", { state: "failed" }, false)).toBe(false);
  });
  test("an end someone else makes after your reply returns is not read", () => {
    // Your reply returns ready; another session cancels before the page reloads. The decision reads only your
    // response, so the later cancelled read never reaches it.
    expect(endedNow("waiting", { id: "ms_1", resumed: true, state: "ready" }, false)).toBe(false);
    expect(endedNow("claimed", { id: "ms_1", resumed: false, state: "claimed" }, false)).toBe(false);
  });
});

describe("stillShowing", () => {
  test("the page that started the action, still on its thread, may navigate", () => {
    expect(stillShowing("th_a", "th_a", false)).toBe(true);
  });
  test("a disposed page never navigates, even if it showed the same thread", () => {
    // You left for a channel (or left and came back, which mounts a new page) while the response was pending.
    expect(stillShowing("th_a", "th_a", true)).toBe(false);
  });
  test("a reused page now showing another thread never navigates", () => {
    // The router keeps the page for /t/a → /t/b; the response for a must not move you off b.
    expect(stillShowing("th_a", "th_b", false)).toBe(false);
    expect(stillShowing("th_a", "", false)).toBe(false);
  });
});

describe("failReason", () => {
  test("names a run outcome, a fail exit and an operator's mark", () => {
    expect(failReason({ fail_reason: "launch_failed", exit: null })).toEqual({ label: "No agent started the run", code: "launch_failed", detail: null });
    expect(failReason({ fail_reason: "out of ideas", exit: "give_up" })).toEqual({ label: "Took the give up exit", code: "give_up", detail: "out of ideas" });
    expect(failReason({ fail_reason: "duplicate", exit: null })).toEqual({ label: "Marked failed by an operator", code: "operator", detail: "duplicate" });
  });
});
