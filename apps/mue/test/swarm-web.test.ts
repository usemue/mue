import { describe, expect, test } from "bun:test";
import { heldBy, overHint, STATUSES, writeBackLine, writeBacks, type SeatOver } from "../src/domain/swarm.ts";
import { boardGroups, briefBody, digestIds, itemCan, limitField, mappingBody, mappingRows, overRemedy, rosterSeats, seatLabel, seatState, spendLine, spendText, tokens, withItem } from "../src/web/swarm-board.ts";

describe("boardGroups", () => {
  test("items by status in the fixed order, empty statuses kept", () => {
    const items = [{ id: "a", status: "confirmed" as const }, { id: "b", status: "open" as const }, { id: "d", status: "open" as const }];
    expect(boardGroups(items).map((x) => [x.status.key, x.items.map((i) => i.id)])).toEqual([["open", ["b", "d"]], ["investigating", []], ["confirmed", ["a"]], ["dead_end", []]]);
  });
});

describe("limits", () => {
  test("spent over limit, or no limit", () => {
    expect(spendText({ limit: 50_000, spent: 1_234 })).toBe("1.2k / 50k");
    expect(spendText({ limit: null, spent: 999 })).toBe("999 · no limit");
    expect(tokens(123_456)).toBe("123k");
    expect(tokens(2_500_000)).toBe("2.5M");
  });

  test("a typed limit: empty or 0 is none, k and M suffixes, junk refused", () => {
    expect(limitField("")).toBeNull();
    expect(limitField(" 0 ")).toBeNull();
    expect(limitField("50k")).toBe(50_000);
    expect(limitField("1,500")).toBe(1_500);
    expect(limitField("lots")).toBe("bad");
    expect(limitField("-5")).toBe("bad");
  });
});

describe("fork mapping", () => {
  test("rows prefilled where an exit names a status, the rest left for the forker", () => {
    expect(mappingRows(["confirmed", "Dead end", "needs_more"])).toEqual([
      { exit: "confirmed", status: "confirmed" },
      { exit: "Dead end", status: "dead_end" },
      { exit: "needs_more", status: "" },
    ]);
  });

  test("the body keeps rows with an exit and a status", () => {
    expect(mappingBody([{ exit: " done ", status: "confirmed" }, { exit: "x", status: "" }, { exit: "", status: "open" }])).toEqual({ done: "confirmed" });
  });

  test("a fork's write-back as it takes effect: onto confirmed it stops one short and asks to verify", () => {
    const rows = writeBacks(mappingBody(mappingRows(["confirmed", "dead_end"])));
    expect(rows).toEqual([{ exit: "confirmed", status: "investigating", asks: true }, { exit: "dead_end", status: "dead_end", asks: false }]);
    expect(writeBackLine(rows)).toBe("confirmed→investigating (asks to verify), dead_end→dead_end");
    expect(writeBackLine([])).toBe("(no mapping)");
  });
});

describe("form helpers", () => {
  test("a brief drops empty fields and trims the rest", () => {
    expect(briefBody({ target: " auth ", objective: "", done_when: "tests pass" })).toEqual({ target: "auth", done_when: "tests pass" });
    expect(briefBody({ keywords: " deadlock, pool " })).toEqual({ keywords: "deadlock, pool" });
  });

  test("seat labels name the member and a non-worker role", () => {
    const seats = [{ id: "s1", member: { id: "m", handle: "ada", kind: "human" as const }, role: "owner" as const }, { id: "s2", member: { id: "n", handle: "bot", kind: "agent" as const }, role: "worker" as const }];
    expect(seatLabel(seats, "s1")).toBe("@ada (owner)");
    expect(seatLabel(seats, "s2")).toBe("@bot");
    expect(seatLabel(seats, "s9")).toBe("a former seat");
    expect(seatLabel(seats, null)).toBe("");
  });

  test("digest posts by message ID", () => {
    const ids = digestIds([{ id: "m1", digest: true }, { id: "m2", digest: false }]);
    expect([...ids]).toEqual(["m1"]);
  });
});

describe("roster", () => {
  const seat = (id: string, role: "owner" | "lead" | "worker", kind: "human" | "agent") => ({ id, role, member: { id, handle: id, kind } });

  test("owner and lead first, then people, then agents; folded past six until all are asked for", () => {
    const seats = [seat("a1", "worker", "agent"), seat("p1", "worker", "human"), seat("l", "lead", "agent"), ...["a2", "a3", "a4", "a5", "a6", "a7"].map((x) => seat(x, "worker", "agent")), seat("o", "owner", "human")];
    const folded = rosterSeats(seats, false);
    expect(folded.shown.map((s) => s.id)).toEqual(["o", "l", "p1", "a1", "a2", "a3"]);
    expect(folded.hidden).toBe(4);
    expect(rosterSeats(seats, true)).toMatchObject({ hidden: 0 });
    expect(rosterSeats(seats, true).shown).toHaveLength(10);
    expect(rosterSeats(seats.slice(0, 6), false).hidden).toBe(0);
  });

  test("a paused seat says why", () => {
    expect(seatState({ state: "paused", paused: { why: "budget", by: null }, over: null })).toBe("paused · over budget");
    expect(seatState({ state: "paused", paused: { why: "seat", by: "ada" }, over: null })).toBe("paused by @ada");
    expect(seatState({ state: "paused", paused: { why: "swarm", by: null }, over: null })).toBe("paused · swarm paused");
    expect(seatState({ state: "paused", paused: null, over: null })).toBe("paused");
    expect(seatState({ state: "working", paused: null, over: null })).toBe("working");
  });
});

describe("a held seat", () => {
  const over = (limit: SeatOver["limit"], remedy: SeatOver["remedy"], ask: string | null = null, seat = limit === "seat" ? "se_1" : null): SeatOver => ({ limit, seat, remedy, ask, shared: null });

  test("a seat over a limit reads held, whatever its run is doing; a paused seat still says why", () => {
    expect(seatState({ state: "working", paused: null, over: over("seat", "adjust") })).toBe("held · over budget");
    expect(seatState({ state: "paused", paused: { why: "seat", by: "ada" }, over: over("swarm", "ask", "@ada") })).toBe("paused by @ada");
    expect(seatState({ state: "released", paused: null, over: over("seat", "adjust") })).toBe("released");
  });

  test("the held row names the limit and offers Adjust when the viewer may raise it, else whom to ask", () => {
    expect(overRemedy(over("seat", "adjust"))).toEqual({ node: "over its seat limit", shared: null, adjust: true, hint: "raise it to resume" });
    // A person's pause of the seat outlasts the raise: the seat is resumed after.
    expect(overRemedy(over("seat", "adjust"), true).hint).toBe("raise it, then resume the seat");
    expect(overRemedy(over("swarm", "ask", "@ada"))).toEqual({ node: "over the swarm's limit", shared: null, adjust: false, hint: "ask @ada to raise it" });
    expect(overRemedy(over("seat", "adjust"), false, "se_1").node).toBe("over its seat limit");
  });

  test("a seat of the lead's own member names the lead seat whose limit holds it, and the spend that limit shares", () => {
    const shared = (released: boolean, seats = ["se_1", "se_2"]) => ({ ...over("seat", "adjust", null, "se_lead"), shared: { limit: 1000, spent: 1200, seats, released } });
    const name = (id: string) => (id === "se_lead" ? "@bot" : id);
    expect(overRemedy(shared(false), false, "se_1", name)).toEqual({ node: "held by lead seat @bot's limit", shared: "shared 1.2k / 1k (2 seats)", adjust: true, hint: "raise it to resume" });
    expect(overRemedy(shared(true), false, "se_1", name).node).toBe("held by lead seat @bot's limit (released)");
    // Without a namer the seat is named by its ID, as the CLI does.
    expect(overRemedy(shared(false), false, "se_1").node).toBe("held by lead seat se_lead's limit");
    // The lead seat is itself the cap: its own limit, still shared.
    expect(overRemedy(shared(false, ["se_1"]), false, "se_lead", name)).toMatchObject({ node: "over its seat limit", shared: "shared 1.2k / 1k (1 seat)" });
    expect(overRemedy({ ...shared(false), remedy: "ask", ask: "@ada" }, false, "se_1", name)).toMatchObject({ adjust: false, hint: "ask @ada to raise it" });
  });

  test("the CLI's hint tells a reader who may not lift a person's seat pause whom to ask, not to resume it", () => {
    const seat = (paused: { why: "budget" | "seat" | "swarm"; by: string | null } | null, o = over("seat", "adjust")) => ({ id: "se_1", paused, over: o });
    const raise = "raise it (mue swarm budget th_h --seat se_1 --limit …)";
    const person = { person: true, handle: "ada" };
    const agent = { person: false, handle: "agent4" };
    expect(overHint("th_h", seat({ why: "seat", by: "ada" }), person)).toBe(`${raise}, then resume the seat (mue swarm resume th_h --seat se_1)`);
    expect(overHint("th_h", seat({ why: "seat", by: "ada" }), agent)).toBe(`${raise}, then ask @ada to resume the seat`);
    expect(overHint("th_h", seat({ why: "seat", by: "agent4" }), agent)).toBe(`${raise}, then resume the seat (mue swarm resume th_h --seat se_1)`);
    expect(overHint("th_h", seat({ why: "budget", by: null }), agent)).toBe(raise);
    expect(overHint("th_h", seat(null, over("swarm", "adjust")), agent)).toBe("raise it (mue swarm budget th_h --limit …)");
    expect(overHint("th_h", seat(null, over("swarm", "ask", "@ada")), agent)).toBe("ask @ada to raise it");
    // The shared limit is raised on the lead's seat, not the held one.
    expect(overHint("th_h", seat(null, over("seat", "adjust", null, "se_lead")), person)).toBe("raise it (mue swarm budget th_h --seat se_lead --limit …)");
  });

  test("the CLI names the limit holding a seat: the swarm's, the seat's own, or its lead seat's shared one", () => {
    const fmt = (n: number | null) => (n === null ? "no limit" : `${n}t`);
    const shared = (released: boolean) => ({ limit: 1000, spent: 1200, seats: ["se_1", "se_2"], released });
    expect(heldBy(over("swarm", "adjust"), "se_1", fmt)).toBe("the swarm's limit");
    expect(heldBy(over("seat", "adjust"), "se_1", fmt)).toBe("the seat's limit");
    // The lead seat is itself the cap: its own limit, shared with the seats naming it.
    expect(heldBy({ ...over("seat", "adjust", null, "se_lead"), shared: shared(false) }, "se_lead", fmt)).toBe("the seat's limit, shared 1200t / 1000t (seats se_1, se_2)");
    expect(heldBy({ ...over("seat", "adjust", null, "se_lead"), shared: shared(false) }, "se_1", fmt)).toBe("lead seat se_lead's limit, shared 1200t / 1000t (seats se_1, se_2)");
    expect(heldBy({ ...over("seat", "adjust", null, "se_lead"), shared: shared(true) }, "se_1", fmt)).toBe("lead seat se_lead's limit (released), shared 1200t / 1000t (seats se_1, se_2)");
  });
});

describe("confirmed items", () => {
  test("a confirmed item moves only by Dispute, and only a manager edits it", () => {
    expect(itemCan("confirmed", false)).toEqual({ move: [], edit: false });
    expect(itemCan("confirmed", true)).toEqual({ move: [], edit: true });
    expect(itemCan("open", false)).toEqual({ move: STATUSES, edit: true });
  });
});

describe("spend and queue rows", () => {
  test("spend by role on one line", () => {
    expect(spendLine({ hunting: 1_200_000, verification: 340_000, triage: 999, forks: 0 })).toBe("hunting 1.2M · verification 340k · triage 999 · forks 0");
  });

  test("an engine thread's row carries its item's title as text", () => {
    const t = { id: "th", title: "Fork: item it_1", swarm_item: { id: "it_1", title: "<b>SQL</b> injection" } };
    expect(withItem(t).title).toBe("Fork: item it_1 · item: <b>SQL</b> injection");
    expect(withItem({ title: "plain", swarm_item: null }).title).toBe("plain");
    expect(withItem({ title: "plain" }).title).toBe("plain");
  });
});
