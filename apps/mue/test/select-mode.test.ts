// The channel's select mode logic: eligibility from each row's `can`, skip reasons, the picker, validation, the
// per-thread call and the CLI line.
import { expect, test } from "bun:test";
import { allQuickDone, batchExits, cascadeCount, cliCommand, eligible, matches, movesTo, pickerList, quickDone, quickStates, range, request, skipLine, validate, type SelExit, type SelRow } from "../src/web/select-mode.ts";

const row = (id: string, state: string, can: Record<string, boolean> = {}, extra: Partial<SelRow> = {}): SelRow =>
  ({ id, title: `T ${id}`, state, can, following: false, projects: [], retry_why_not: null, exits: [], pinned_old: false, successors: 0, below: [], run: null, ...extra });

const admin = { cancel: true, priority: true, fail: true, run: true, tag: true, reply: true, ref: true };
const rows = [
  row("a", "ready", { ...admin, claim: true }),
  row("b", "ready", { ...admin, claim: true }, { projects: ["alpha"], following: true }),
  row("c", "claimed", { ...admin, run: false, release: true }),
  row("d", "failed", { cancel: true, retry: false, tag: true, reply: true }, { retry_why_not: "It already has successors or started dependents: rework it instead" }),
  row("e", "settled", { reopen: true, rework: true, tag: true, reply: true }),
];

test("eligibility follows each row's can, and the skip line says why the rest are left out", () => {
  expect(eligible("run", rows).map((r) => r.id)).toEqual(["a", "b"]);
  expect(skipLine("run", rows)).toBe("the other 3 are skipped: threads in progress or finished can't be run");
  expect(eligible("cancel", rows).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  expect(skipLine("cancel", rows)).toBe("the other 1 is skipped: finished threads can't be cancelled");
  // A failed row that cannot be retried gives the server's own reason.
  expect(skipLine("retry", rows)).toBe("the other 5 are skipped: only failed threads can be retried (4); it already has successors or started dependents: rework it instead (1)");
  // A state that fits but a permission that does not reads as the permission.
  expect(skipLine("cancel", [row("x", "ready")])).toBe("the other 1 is skipped: cancelling needs a channel admin, an operator or the lineage owner");
  expect(skipLine("follow", rows)).toBe("the other 1 is skipped: you follow them already");
});

test("tag and untag count only the rows the chosen project changes", () => {
  expect(eligible("tag", rows, { project: "alpha" }).map((r) => r.id)).toEqual(["a", "c", "d", "e"]);
  expect(eligible("untag", rows).map((r) => r.id)).toEqual(["b"]);
  expect(eligible("untag", rows, { project: "beta" })).toEqual([]);
  expect(skipLine("untag", rows, { project: "alpha" })).toBe("the other 4 are skipped: they don't have this tag");
});

test("the picker lists what applies first with counts, the rest disabled with a reason, then the single verbs", () => {
  const p = pickerList(rows, "");
  expect(p.on.find((x) => x.v === "cancel")).toMatchObject({ n: 4 });
  expect(p.off.find((x) => x.v === "ready")).toMatchObject({ n: 0, why: "only waiting threads move to ready" });
  expect(p.single.map(([cli]) => cli)).toEqual(["rename", "waive", "edit", "answer"]);
  // Search by label, CLI name and alias.
  expect(pickerList(rows, "can").on.map((x) => x.v)).toEqual(["cancel"]);
  expect(matches("priority", "prio")).toBe(true);
  expect(matches("claim", "take")).toBe(true);
  expect(matches("cancel", "zz")).toBe(false);
  expect(pickerList(rows, "zz")).toEqual({ on: [], off: [], single: [] });
});

test("fields are validated before anything is sent", () => {
  expect(validate("priority", { priority: "70000" })).toContain("0 to 65535");
  expect(validate("priority", { priority: "12" })).toBe("");
  expect(validate("priority", { clear: true })).toBe("");
  expect(validate("ref", { ref: "nokey" })).toContain("key=value");
  expect(validate("ref", { ref: "github.pr=https://x/1" })).toBe("");
  expect(validate("reply", { body: "  " })).toBe("Write the message first.");
  expect(validate("fail", {})).toBe("Say why they fail.");
  expect(validate("cancel", {})).toBe("");
  const exits = [{ name: "done", kind: "settle", needs: [], summary_required: true }, { name: "give_up", kind: "fail", needs: [], reason_required: true }];
  expect(validate("exit", { exit: "done" }, exits)).toBe("Write the summary first.");
  expect(validate("exit", { exit: "give_up", summary: "x" }, exits)).toBe("Say why they fail.");
  expect(validate("exit", { exit: "nope" }, exits)).toBe("Choose an exit.");
  expect(validate("exit", { exit: "done", summary: "ok" }, exits)).toBe("");
});

test("each thread gets the thread page's own route", () => {
  expect(request("cancel", "th_a", { cascade: true })).toEqual(["threads.cancel", { id: "th_a" }, { cascade: true }]);
  expect(request("tag", "th_a", { project: "alpha" })).toEqual(["threads.tag", { id: "th_a", project: "alpha" }]);
  expect(request("priority", "th_a", { clear: true })).toEqual(["threads.priority", { id: "th_a" }, { priority: null }]);
  expect(request("priority", "th_a", { priority: "7" })).toEqual(["threads.priority", { id: "th_a" }, { priority: 7 }]);
  expect(request("ref", "th_a", { ref: " k = v=w " })).toEqual(["threads.ref", { id: "th_a" }, { key: "k", value: "v=w" }]);
  expect(request("exit", "th_a", { exit: "give_up", reason: "no" }, [{ name: "give_up", kind: "fail", needs: [] }])).toEqual(["threads.exit", { id: "th_a" }, { exit: "give_up", summary: null, reason: "no" }]);
  expect(request("run", "th_a", { for: "claude", mode: "now" })).toEqual(["threads.run", { id: "th_a" }, { for: "claude", mode: "now" }]);
  // A ticked --repin re-pins only a thread whose retry may (its can.retry_repin); the rest retry on their own pin.
  expect(request("retry", "th_a", { repin: true }, [], true)).toEqual(["threads.retry", { id: "th_a" }, { repin: true }]);
  expect(request("retry", "th_a", { repin: true })).toEqual(["threads.retry", { id: "th_a" }, {}]);
  expect(request("retry", "th_a", { repin: false }, [], true)).toEqual(["threads.retry", { id: "th_a" }, {}]);
});

test("the CLI line names every thread and the verb's arguments", () => {
  expect(cliCommand("cancel", ["th_a", "th_b"], { cascade: true })).toBe("mue cancel th_a th_b --cascade");
  expect(cliCommand("exit", ["th_a", "th_b"], { exit: "done", summary: "All good" })).toBe('mue exit done --thread th_a --thread th_b --summary "All good"');
  expect(cliCommand("reply", ["th_a"], { body: 'say "hi"', resume: true })).toBe('mue reply th_a --body "say \\"hi\\"" --resume');
  expect(cliCommand("priority", ["th_a"], { clear: true })).toBe("mue priority th_a none");
  expect(cliCommand(null, [])).toBe("mue <verb> <threads>");
});

test("ranges, chips, batch exits and where threads go", () => {
  const order = ["a", "b", "c", "d", "e"];
  expect(range(order, "b", "d")).toEqual(["b", "c", "d"]);
  expect(range(order, "d", "b")).toEqual(["b", "c", "d"]);
  expect(range(order, null, "c")).toEqual(["c"]);
  expect(range(order, "gone", "c")).toEqual(["c"]);
  expect(quickStates(rows)).toEqual([["ready", 2], ["claimed", 1], ["failed", 1], ["settled", 1]]);
  expect(batchExits([row("x", "claimed", { settle: true }, { exits: [{ name: "done", kind: "settle", needs: ["fields.pr"] }, { name: "drop", kind: "settle", needs: [] }] })]).map((e) => e.name)).toEqual(["drop"]);
  // One click: a `done` settle that needs nothing at all, on every selected row that may settle.
  const simple: SelExit = { name: "done", kind: "settle", needs: [] };
  expect(quickDone([simple])).toBe(simple);
  for (const e of [{ ...simple, summary_required: true }, { ...simple, needs: ["fields.pr"] }, { ...simple, kind: "wait" }, { ...simple, name: "closed" }]) expect(quickDone([e])).toBeUndefined();
  const mail = (id: string, settle = true, exits = [simple]) => row(id, "ready", { settle }, { exits });
  expect(allQuickDone([mail("a"), mail("b")])).toBe(true);
  expect(allQuickDone([mail("a"), mail("b", false)])).toBe(false);
  expect(allQuickDone([mail("a"), mail("b", true, [{ ...simple, summary_required: true }])])).toBe(false);
  expect(allQuickDone([])).toBe(false);
  expect(movesTo("cancel")).toBe("done");
  expect(movesTo("exit", "fail")).toBe("failed");
  expect(movesTo("exit", "wait")).toBeNull();
  expect(movesTo("tag")).toBeNull();
});

// A thread's process is its pin: the Finish step offers what the selected rows' own pins accept, and skips the rest
// before anything is sent. Two rows claimed under revision 1 (`done`), one under revision 2 (`done` renamed `finished`).
test("finish offers each row's pinned exits, mixed revisions merged, and skips rows whose pin lacks the exit", () => {
  const v1: SelExit[] = [{ name: "done", kind: "settle", needs: [], summary_required: false, reason_required: false }, { name: "give_up", kind: "fail", needs: [], summary_required: false, reason_required: true }];
  const v2: SelExit[] = [{ name: "finished", kind: "settle", needs: [], summary_required: true, reason_required: false }, { name: "give_up", kind: "fail", needs: [], summary_required: false, reason_required: false }];
  const old1 = row("o1", "claimed", { settle: true }, { exits: v1, pinned_old: true });
  const old2 = row("o2", "claimed", { settle: true }, { exits: v1, pinned_old: true });
  const cur = row("n", "claimed", { settle: true }, { exits: v2 });
  const sel = [old1, old2, cur];
  expect(batchExits(sel).map((e) => e.name)).toEqual(["done", "give_up", "finished"]);
  expect(eligible("exit", sel, { exit: "done" }).map((r) => r.id)).toEqual(["o1", "o2"]);
  expect(skipLine("exit", sel, { exit: "done" })).toBe("the other 1 is skipped: their configuration has no such exit");
  expect(skipLine("exit", sel, { exit: "finished" })).toBe("the other 2 are skipped: pinned to an older configuration without this exit");
  // A requirement is the strictest pin's: give_up needs a reason under revision 1 only.
  expect(validate("exit", { exit: "give_up" }, batchExits(sel))).toBe("Say why they fail.");
  expect(validate("exit", { exit: "finished" }, batchExits(sel))).toBe("Write the summary first.");
  expect(skipLine("exit", [...sel, row("w", "waiting", { settle: false })], { exit: "done" })).toContain("they wait for someone else's answer, or you don't work this channel");
  // Each thread is sent its own pin's exit.
  expect(request("exit", "o1", { exit: "done", summary: "ok" }, old1.exits)).toEqual(["threads.exit", { id: "o1" }, { exit: "done", summary: "ok" }]);
  // Re-pin's reason comes from the pin itself.
  expect(skipLine("repin", [row("q", "ready", { priority: true })])).toBe("the other 1 is skipped: they are on the active configuration");
  expect(skipLine("repin", [row("q", "ready", {}, { pinned_old: true })])).toBe("the other 1 is skipped: re-pinning needs a channel admin or an operator");
});

// A cascade's count is the unique threads it also reaches: each successor once, a selected row never.
test("the cascade counts unique successors over overlapping selections", () => {
  // Diamond: A and B both lead to C.
  expect(cascadeCount([row("A", "ready", {}, { successors: 1, below: ["C"] }), row("B", "ready", {}, { successors: 1, below: ["C"] })])).toEqual({ n: 1, more: false });
  // Chain A → B → C with A and B selected: B is selected, C counts once.
  expect(cascadeCount([row("A", "ready", {}, { successors: 2, below: ["B", "C"] }), row("B", "ready", {}, { successors: 1, below: ["C"] })])).toEqual({ n: 1, more: false });
  // A row whose IDs were cut short makes the count a floor.
  expect(cascadeCount([row("A", "ready", {}, { successors: 150, below: ["x"] })])).toEqual({ n: 1, more: true });
});
