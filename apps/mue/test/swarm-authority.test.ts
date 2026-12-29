// Who may do what in a swarm (ADR 0017's authority table, plan "Who may do what"): one cell per verb × role, each
// "yes" or a named refusal, so a cell refused for an unrelated reason fails. Plus the two iteration 3 lows: the thread
// page's Cancel comes from the cancel verb's own predicate, and no refusal names text the caller cannot read.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import * as board from "../src/server/swarm-board.ts";
import * as swarm from "../src/server/swarm-core.ts";
import * as spend from "../src/server/swarm-spend.ts";
import * as v from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { beat, fails, take, world, type World } from "./swarm-mock.ts";

let env: TestEnv;
let wd: World;
const ctx = () => env.ctx;
const huddle = async (title: string, who = "ada") => (await w.postRoot(ctx(), wd.as(who), "room", { title, body: "b" })).id;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  // agent4 (the lead) may run agent3 (ADR 0004: its manager); nobody but admins runs agent1.
  wd = await world(env, 8, 40, { agent3: "agent4" });
});
afterAll(() => env.close());

type Role = "owner" | "lead" | "seat" | "person" | "outsider";
const MANAGE = "only the swarm's owner or its lead may";
const MEMBERS = "only the swarm's members may";

describe("the authority table, cell by cell", () => {
  test("every verb × role cell", async () => {
    const ada = wd.as("ada");
    const R = await huddle("Matrix");
    await swarm.start(ctx(), ada, R, { goal: "g", seat_channel: "inc", max_running: 100, limit: 10_000_000 });
    const li = await swarm.invite(ctx(), ada, R, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 50_000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const wInv = await swarm.invite(ctx(), ada, R, { member: "agent1", brief: { objective: "work" }, limit: 1000 });
    const seat = (await take(wd, "agent1", wInv.thread_id))!;
    const bobSeat = (await swarm.invite(ctx(), ada, R, { member: "bob" })).seat_id;
    // A seat in #locked, where only agent1 (and admins such as ada) may post: not the lead.
    const locked = await swarm.invite(ctx(), ada, R, { member: "agent1", channel: "locked", brief: { objective: "locked" } });
    // Non-members of R: carol (a person with no seat) and an agent's claim on a seat of another swarm.
    const R2 = await huddle("Matrix 2");
    await swarm.start(ctx(), ada, R2, { goal: "g", seat_channel: "inc", max_running: 20 });
    const outsider = (await take(wd, "agent2", (await swarm.invite(ctx(), ada, R2, { member: "agent2", brief: { objective: "elsewhere" } })).thread_id))!;
    const actorOf: Record<Role, Actor> = { owner: ada, lead: lead.actor, seat: seat.actor, person: wd.as("carol"), outsider: outsider.actor };
    const ALL: Role[] = ["owner", "lead", "seat", "person", "outsider"];
    const NON: Role[] = ["person", "outsider"];

    // Board material: the seat's evidence, items to act on, confirmed items (confirmed by bob's seat).
    const ev = await swarm.post(ctx(), seat.actor, seat.threadId, { body: "evidence" });
    const item = async () => (await board.addItem(ctx(), ada, R, { title: "item" })).id;
    const confirmed = async () => {
      const id = await item();
      await board.linkItem(ctx(), ada, id, { message: ev.id, evidence: true });
      await board.moveItem(ctx(), wd.as("bob"), id, { status: "confirmed" });
      return id;
    };
    const versionOf = async (id: string) => (await board.item(ctx(), ada, id)).item.version;
    const iR = await item();
    const cR = await confirmed();

    type Cell = [Role, string, (a: Actor) => Promise<unknown>];
    const table: [string, Cell[]][] = [
      ["start", [
        ["owner", "yes", async (a) => swarm.start(ctx(), a, await huddle("start owner"), { goal: "g" })],
        ["person", "yes", async (a) => swarm.start(ctx(), a, await huddle("start carol", "carol"), { goal: "g" })],
        ...(["lead", "seat", "outsider"] as Role[]).map((r): Cell => [r, "no: a person starts a swarm", async (a) => swarm.start(ctx(), a, await huddle(`start ${r}`), { goal: "g" })]),
      ]],
      ["set goal, direction", ALL.map((r): Cell => [r, r === "owner" || r === "lead" ? "yes" : `no: ${MANAGE}`, (a) => swarm.set(ctx(), a, R, { direction: `by ${r}` })])],
      ["set max_running, stop rule", [
        ...ALL.map((r): Cell => [r, r === "owner" ? "yes" : r === "lead" ? "no: person owner changes max_running" : `no: ${MANAGE}`, (a) => swarm.set(ctx(), a, R, { max_running: 90 })]),
        ["lead", "no: person owner changes max_running and the stop rule", (a) => swarm.set(ctx(), a, R, { spend_pct: 90 })],
      ]],
      ["invite a person", [
        // In R2: carol stays a non-member of R.
        ["owner", "yes", (a) => swarm.invite(ctx(), a, R2, { member: "carol" })],
        ["lead", "no: only the swarm's person owner invites people", (a) => swarm.invite(ctx(), a, R, { member: "carol" })],
        ...(["seat", ...NON] as Role[]).map((r): Cell => [r, `no: ${MANAGE}`, (a) => swarm.invite(ctx(), a, R, { member: "carol" })]),
      ]],
      ["invite an agent", [
        ["owner", "yes", (a) => swarm.invite(ctx(), a, R, { member: "agent1", brief: { objective: "x" } })],
        ["lead", "yes", (a) => swarm.invite(ctx(), a, R, { member: "agent3", brief: { objective: "x" }, limit: 1000 })],
        ["lead", "no: you run threads for yourself and the members below you", (a) => swarm.invite(ctx(), a, R, { member: "agent1" })],
        ["lead", "no: never gives its own member a fresh limit", (a) => swarm.invite(ctx(), a, R, { member: "agent4", limit: 999_999 })],
        ["lead", "no: within the swarm's", (a) => swarm.invite(ctx(), a, R, { member: "agent3", limit: 20_000_000 })],
        ...(["seat", ...NON] as Role[]).map((r): Cell => [r, `no: ${MANAGE}`, (a) => swarm.invite(ctx(), a, R, { member: "agent3" })]),
      ]],
      ["name the lead", [
        ["owner", "yes", (a) => swarm.invite(ctx(), a, R2, { member: "agent3", role: "lead", brief: { objective: "lead" } })],
        ["owner", "no: lead_exists", (a) => swarm.invite(ctx(), a, R, { member: "agent3", role: "lead" })],
        ["lead", "no: only the swarm's owner names its lead", (a) => swarm.invite(ctx(), a, R, { member: "agent3", role: "lead" })],
        ...(["seat", ...NON] as Role[]).map((r): Cell => [r, `no: ${MANAGE}`, (a) => swarm.invite(ctx(), a, R, { member: "agent3", role: "lead" })]),
      ]],
      ["brief", [
        ["owner", "yes", (a) => swarm.brief(ctx(), a, wInv.seat_id, { brief: { objective: "o" } })],
        ["owner", "yes", (a) => swarm.brief(ctx(), a, li.seat_id, { brief: { objective: "lead on" } })],
        ["lead", "yes", (a) => swarm.brief(ctx(), a, wInv.seat_id, { brief: { objective: "l" } })],
        ["lead", "no: a lead does not brief itself", (a) => swarm.brief(ctx(), a, li.seat_id, { brief: { objective: "me" } })],
        ["lead", "no: a lead briefs agent seats only", (a) => swarm.brief(ctx(), a, bobSeat, { brief: { objective: "bob" } })],
        // A seat the owner placed in a channel the lead may not post in: the lead's brief would be a trusted post there.
        ["owner", "yes", (a) => swarm.brief(ctx(), a, locked.seat_id, { brief: { objective: "still locked" } })],
        ["lead", `no: you may not post where seat ${locked.seat_id} runs`, (a) => swarm.brief(ctx(), a, locked.seat_id, { brief: { objective: "x" }, message: "run this" })],
        ...(["seat", ...NON] as Role[]).map((r): Cell => [r, `no: ${MANAGE}`, (a) => swarm.brief(ctx(), a, wInv.seat_id, { brief: { objective: "x" } })]),
      ]],
      ["pause/resume the swarm", [
        ...(["owner", "lead"] as Role[]).map((r): Cell => [r, "yes", async (a) => { await swarm.pause(ctx(), a, R, {}); await swarm.resume(ctx(), a, R, {}); }]),
        ["lead", "no: a person resumes it", async (a) => { await swarm.pause(ctx(), ada, R, {}); try { await swarm.resume(ctx(), a, R, {}); } finally { await swarm.resume(ctx(), ada, R, {}); } }],
        ...(["seat", ...NON] as Role[]).map((r): Cell => [r, `no: ${MANAGE}`, (a) => swarm.pause(ctx(), a, R, {})]),
      ]],
      ["pause/resume --seat", [
        ...(["owner", "lead"] as Role[]).map((r): Cell => [r, "yes", async (a) => { await swarm.pause(ctx(), a, R, { seat: wInv.seat_id }); await swarm.resume(ctx(), a, R, { seat: wInv.seat_id }); }]),
        // A person's seat pause stays the person's: the lead may re-pause it, never lift it.
        ["lead", "no: a person resumes it", async (a) => {
          await swarm.pause(ctx(), ada, R, { seat: wInv.seat_id });
          await swarm.pause(ctx(), a, R, { seat: wInv.seat_id });
          try { await swarm.resume(ctx(), a, R, { seat: wInv.seat_id }); } finally { await swarm.resume(ctx(), ada, R, { seat: wInv.seat_id }); }
        }],
        ...(["seat", ...NON] as Role[]).map((r): Cell => [r, `no: ${MANAGE}`, (a) => swarm.pause(ctx(), a, R, { seat: wInv.seat_id })]),
      ]],
      ["budget (Adjust)", [
        ["owner", "yes", (a) => spend.adjust(ctx(), a, R, { limit: 10_000_000 })],
        ["owner", "yes", (a) => spend.adjust(ctx(), a, R, { seat: li.seat_id, limit: 60_000 })],
        ["lead", "yes", (a) => spend.adjust(ctx(), a, R, { seat: wInv.seat_id, limit: 2000 })],
        ["lead", "no: only the swarm's owner changes the swarm's limit", (a) => spend.adjust(ctx(), a, R, { limit: 20_000_000 })],
        ["lead", "no: own member's seat limits", (a) => spend.adjust(ctx(), a, R, { seat: li.seat_id, limit: 90_000 })],
        ["lead", "no: within the swarm's", (a) => spend.adjust(ctx(), a, R, { seat: wInv.seat_id, limit: 20_000_000 })],
        ...(["seat", ...NON] as Role[]).map((r): Cell => [r, "no: only the swarm's owner or its lead may adjust limits", (a) => spend.adjust(ctx(), a, R, { seat: wInv.seat_id, limit: 3000 })]),
      ]],
      ...(([
        ["post", (a: Actor) => swarm.post(ctx(), a, a === seat.actor ? seat.threadId : R, { body: "x" })],
        ["add", (a: Actor) => board.addItem(ctx(), a, a === seat.actor ? seat.threadId : R, { title: "x" })],
        ["link", (a: Actor) => board.linkItem(ctx(), a, iR, { message: ev.id, evidence: false })],
        ["ask-verify", (a: Actor) => board.askVerify(ctx(), a, iR)],
        ["move (the gate aside)", (a: Actor) => board.moveItem(ctx(), a, iR, { status: a === lead.actor ? "dead_end" : "investigating" })],
        ["edit an item", async (a: Actor) => board.editItem(ctx(), a, iR, { version: await versionOf(iR), title: "edited" })],
      ] as [string, (a: Actor) => Promise<unknown>][]).map(([verb, fn]): [string, Cell[]] => [verb, ALL.map((r): Cell => [r, NON.includes(r) ? `no: ${MEMBERS}` : "yes", fn])])),
      ["leave confirmed", (["owner", "lead", "seat"] as Role[]).map((r): Cell => [r, "no: confirmed_item", (a) => board.moveItem(ctx(), a, cR, { status: "open" })])],
      ["edit a confirmed item", [
        ["seat", "no: only the swarm's owner or lead edits it", async (a) => board.editItem(ctx(), a, cR, { version: await versionOf(cR), title: "mine" })],
        ...(["owner", "lead"] as Role[]).map((r): Cell => [r, "yes", async (a) => board.editItem(ctx(), a, cR, { version: await versionOf(cR), title: `${r}'s` })]),
      ]],
      ["dispute", [
        ...(["owner", "lead", "seat"] as Role[]).map((r): Cell => [r, "yes", async (a) => {
          await board.dispute(ctx(), a, cR, { reason: `by ${r}` });
          // A dispute demotes the evidence: linked anew, then confirmed again for the next.
          await board.linkItem(ctx(), ada, cR, { message: ev.id, evidence: true });
          await board.moveItem(ctx(), wd.as("bob"), cR, { status: "confirmed" });
        }]),
        ...NON.map((r): Cell => [r, `no: ${MEMBERS}`, (a) => board.dispute(ctx(), a, cR, { reason: "r" })]),
      ]],
      ["fork", [
        ["owner", "yes", async (a) => board.fork(ctx(), a, await item(), { channel: "inc", brief: "b", agent: "agent1" })],
        ["lead", "yes", async (a) => board.fork(ctx(), a, await item(), { channel: "inc", brief: "b", agent: "agent3" })],
        ["lead", "no: you run threads for yourself and the members below you", async (a) => board.fork(ctx(), a, await item(), { channel: "inc", brief: "b", agent: "agent1" })],
        ["seat", `no: ${MANAGE}`, async (a) => board.fork(ctx(), a, await item(), { channel: "inc", brief: "b", agent: "agent1" })],
        ...NON.map((r): Cell => [r, `no: ${MEMBERS}`, async (a) => board.fork(ctx(), a, await item(), { channel: "inc", brief: "b", agent: "agent1" })]),
      ]],
      ["read the huddle, board, items", ALL.map((r): Cell => [r, "yes", async (a) => {
        await swarm.show(ctx(), a, R);
        await board.board(ctx(), a, R);
        await board.item(ctx(), a, iR);
      }])],
      ["wait", [
        ...(["owner", "person"] as Role[]).map((r): Cell => [r, "no: a seat run's own verb", (a) => swarm.wait(ctx(), a, R, {})]),
        ["outsider", "no: name your seat thread or its huddle", (a) => swarm.wait(ctx(), a, R, {})],
        ["seat", "yes", async () => {
          const r2 = (await take(wd, "agent1", (await swarm.invite(ctx(), ada, R, { member: "agent1", brief: { objective: "w2" } })).thread_id))!;
          return swarm.wait(ctx(), r2.actor, r2.threadId, {});
        }],
        ["lead", "yes", async () => {
          const l2 = (await take(wd, "agent3", (await swarm.show(ctx(), ada, R2)).seats.find((x) => x.role === "lead")!.thread_id))!;
          return swarm.wait(ctx(), l2.actor, R2, {});
        }],
      ]],
      ["stop", [
        ...(["seat", ...NON] as Role[]).map((r): Cell => [r, `no: ${MANAGE}`, (a) => swarm.stop(ctx(), a, R)]),
        ["owner", "yes", (a) => swarm.stop(ctx(), a, R2)],
        ["lead", "yes", (a) => swarm.stop(ctx(), a, R)],
      ]],
    ];
    const got: string[] = [];
    const want: string[] = [];
    for (const [verb, cells] of table) {
      for (const [r, expected, fn] of cells) {
        const e = await fn(actorOf[r]).then(() => null, (x: { status?: number; code?: string; message?: string }) => x);
        if (e && typeof e.status !== "number") throw e;
        const why = expected.startsWith("no: ") ? expected.slice(4) : null;
        const said = e === null ? "yes" : why !== null && (e.code === why || !!e.message?.includes(why)) ? expected : `no: ${e.code} (${e.status}) ${e.message}`;
        got.push(`${verb} · ${r}: ${said}`);
        want.push(`${verb} · ${r}: ${expected}`);
      }
    }
    expect(got).toEqual(want);
    // The lead's refused brief left nothing in the locked seat's thread.
    expect(await env.sql`select 1 from messages where thread_id = ${locked.thread_id} and author_id = ${wd.id("agent4")}`).toHaveLength(0);
  });

  test("a person lead manages as an agent lead does, without a run", async () => {
    const h = await huddle("Person lead");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    await swarm.invite(ctx(), wd.as("ada"), h, { member: "bob", role: "lead" });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", brief: { objective: "w" } });
    const bob = wd.as("bob");
    expect((await swarm.show(ctx(), bob, h)).can).toMatchObject({ manage: true, settings: false, budget: false });
    await swarm.set(ctx(), bob, h, { direction: "faster" });
    expect((await swarm.brief(ctx(), bob, inv.seat_id, { brief: { objective: "now this" } })).seat_id).toBe(inv.seat_id);
    await spend.adjust(ctx(), bob, h, { seat: inv.seat_id, limit: 5000 });
    expect((await fails(swarm.set(ctx(), bob, h, { max_running: 3 }))).code).toBe("forbidden");
    await swarm.pause(ctx(), bob, h, {});
    await swarm.resume(ctx(), bob, h, {});
    expect((await swarm.stop(ctx(), bob, h)).state).toBe("stopped");
  });
});

describe("iteration 3's lows, folded in", () => {
  test("low 1: on a swarm started on another member's thread, the thread page offers the swarm's owner Cancel on a fork, as the verb allows", async () => {
    const h = await huddle("Bob's incident", "bob");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const it = await board.addItem(ctx(), wd.as("ada"), h, { title: "x" });
    const f = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "go", agent: "agent6" });
    const page = await v.threadDetail(ctx(), wd.as("ada"), f.thread_id);
    expect(page.can.cancel).toBe(true);
    // Carol (not the swarm's owner, nor an operator) is offered no Cancel and the verb refuses her alike.
    expect((await v.threadDetail(ctx(), wd.as("carol"), f.thread_id)).can.cancel).toBe(false);
    expect((await fails(w.threadVerb(ctx(), wd.as("carol"), f.thread_id, "cancel", {}))).code).toBe("forbidden");
    // The channel list agrees with the thread page.
    const row = (await v.channelThreads(ctx(), wd.as("ada"), "inc", {})).threads.find((t) => t.id === f.thread_id)!;
    expect([row.can.cancel, row.swarm_item]).toEqual([true, { id: it.id, title: "x" }]);
    await w.threadVerb(ctx(), wd.as("ada"), f.thread_id, "cancel", {});
    expect((await w.getThread(env.sql, f.thread_id)).state).toBe("cancelled");
  });

  test("low 2: no refusal names member text: an over-limit resume names the seat by ID, never its brief or an item", async () => {
    const h = await huddle("Labels");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const secret = "TOP-SECRET-TARGET <script>";
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent7", brief: { target: secret }, limit: 100 });
    const r = (await take(wd, "agent7", inv.thread_id))!;
    expect((await beat(wd, r, 500)).end_reason).toBe("budget_paused");
    await board.addItem(ctx(), wd.as("ada"), h, { title: secret });
    const refusals = [
      await fails(swarm.resume(ctx(), wd.as("ada"), h, { seat: inv.seat_id })),
      await fails(swarm.resume(ctx(), wd.as("ada"), h, {})),
      await fails(spend.adjust(ctx(), wd.as("carol"), h, { seat: inv.seat_id, limit: 5 })),
      await fails(swarm.invite(ctx(), wd.as("ada"), h, { member: "agent7", brief: { target: secret }, limit: -1 })),
    ];
    expect(refusals[0]!.message).toBe(`seat ${inv.seat_id} is over its limit: raise it first (mue swarm budget ${h} --seat ${inv.seat_id} --limit …)`);
    for (const e of refusals) expect(e.message).not.toContain("TOP-SECRET");
  });
});
