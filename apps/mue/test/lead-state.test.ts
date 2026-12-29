// The project page's line for the lead's latest wake.
import { expect, test } from "bun:test";
import { leadLine, leadStateText } from "../src/web/lead-state.ts";

const now = new Date("2026-11-22T12:00:00Z");
const at = "2026-11-22T11:50:00Z";

test("waking, awake and idle are plain; a stopped or failed wake is a problem", () => {
  expect(leadStateText(null, "lead", now)).toBeNull();
  expect(leadStateText({ state: "waking", at, reason: null, retry_at: null }, "lead", now)).toEqual({ text: "Waking @lead…", failed: false });
  expect(leadStateText({ state: "awake", at, reason: null, retry_at: null }, "lead", now)!.text).toStartWith("@lead is awake since ");
  expect(leadStateText({ state: "idle", at, reason: null, retry_at: null }, "lead", now)!.text).toStartWith("@lead last woke at ");
  expect(leadStateText({ state: "stopped", at, reason: "lead_revoked", retry_at: null }, "lead", now)!.failed).toBe(true);
});

test("a wake that ended with its runner waits for one, and is not said to be tried again now", () => {
  expect(leadStateText({ state: "failed", at: "2026-12-26T08:00:00Z", reason: "runner_stopped", retry_at: null }, "sup")!.text)
    .toBe("@sup's wake failed: its cloud runner was stopped; it wakes again once a runner is on for it. Your messages are kept for it.");
});

test("one that a budget stopped waits for more to spend", () => {
  expect(leadStateText({ state: "failed", at: "2026-12-26T08:00:00Z", reason: "budget_spent", retry_at: null }, "sup")!.text)
    .toBe("@sup's wake failed: it reached its budget, or its runner's, for this month; it wakes again once it may spend more. Your messages are kept for it.");
});

test("a failed wake says why in words, when it retries, and that the messages are kept", () => {
  const later = leadStateText({ state: "failed", at, reason: "run_failed", retry_at: "2026-11-22T12:05:00Z" }, "lead", now)!;
  expect(later.failed).toBe(true);
  expect(later.text).toStartWith("@lead's wake failed: its run failed to start or crashed; retrying at about ");
  expect(later.text).toEndWith("Your messages are kept for it.");
  expect(leadStateText({ state: "failed", at, reason: "offer_lapsed", retry_at: "2026-11-22T11:55:00Z" }, "lead", now)!.text)
    .toBe("@lead's wake failed: its wrapper did not start it in time; retrying now. Your messages are kept for it.");
  // An end the page does not know is shown by its code.
  expect(leadStateText({ state: "failed", at, reason: "something_new", retry_at: null }, "lead", now)!.text).toContain("failed: something_new; retrying now.");
});

test("a lead on a cloud runner: where its computer is, unless its last wake says something that matters more", () => {
  const paused = { reach: "resumable", text: "@sup is paused. It wakes in a few seconds when you write.", open: null };
  const making = { reach: "provisioning", text: "@sup's computer is being made. Your message waits for it.", open: null };
  const at = "2026-12-26T08:00:00Z", s = (state: "awake" | "idle" | "failed") => ({ state, at, reason: state === "failed" ? "runner_stopped" : null, retry_at: null });
  expect(leadLine(s("idle"), paused, "sup")).toEqual({ text: paused.text, failed: false });
  expect(leadLine(null, making, "sup")?.text).toBe(making.text);
  expect(leadLine(s("awake"), making, "sup")?.text).toBe(making.text);
  expect(leadLine(s("awake"), paused, "sup")?.text).toContain("is awake since");
  expect(leadLine(s("failed"), paused, "sup")).toMatchObject({ text: expect.stringContaining("its cloud runner was stopped"), failed: true });
  expect(leadLine(s("idle"), { reach: "online", text: null, open: null }, "sup")?.text).toContain("last woke at");
  expect(leadLine(s("idle"), null, "sup")?.text).toContain("last woke at");
});
