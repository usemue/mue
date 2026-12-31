// Swarm rules (ADR 0017) kept from swarm mode's three iterations, on the lean model: the lock order (L14) with no
// deadlock retried away, hooks that skip a held swarm row and the sweep that catches up, evidence by author (L8), the
// fork worker never verifying, pauses that keep who made them, spend counted once and bounded, pushes, the provider
// probe, the silent-seat wake, queued and held forks after a stop, and what a viewer may read.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SEAT_QUIET_MINUTES, USAGE_AFTER_END_MS, USAGE_DELTA_MAX, USAGE_SEQ_WINDOW } from "../src/domain/swarm.ts";
import { afterCommit, RETRYABLE, tx } from "../src/server/db.ts";
import * as board from "../src/server/swarm-board.ts";
import * as swarm from "../src/server/swarm-core.ts";
import * as spend from "../src/server/swarm-spend.ts";
import * as v from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { beat, exit, fails, take, threadState, world, type Run, type World } from "./swarm-mock.ts";

let env: TestEnv;
let wd: World;
const ctx = () => env.ctx;
const huddle = async (title: string, who = "ada") => (await w.postRoot(ctx(), wd.as(who), "room", { title, body: "What is happening?" })).id;
const show = (h: string) => swarm.show(ctx(), wd.as("ada"), h);
const seatOf = async (h: string, thread: string) => (await show(h)).seats.find((s) => s.thread_id === thread)!;
const pausedOf = async (thread: string) => (await env.sql<{ paused: string | null }[]>`select paused from swarm_threads where thread_id = ${thread}`)[0]!.paused;
const noDeadlocks = (results: PromiseSettledResult<unknown>[]) =>
  expect(results.filter((x) => x.status === "rejected" && ["40P01", "55P03"].includes((x.reason as { code?: string }).code ?? ""))).toEqual([]);
/** The limit of a test that sets up and races several rounds: under a second alone, close to 30 s on a busy machine. */
const RACE_MS = 120_000;
/** Hold the swarm row as a verb does (`for no key update`, L14), while `fn` runs. */
async function holding<T>(h: string, fn: () => Promise<T>): Promise<T> {
  const conn = await env.sql.reserve();
  await conn`begin`;
  await conn`select 1 from swarms where thread_id = ${h} for no key update`;
  try {
    return await fn();
  } finally {
    await conn`rollback`;
    conn.release();
  }
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  wd = await world(env, 8, 40, { agent3: "agent4" });
});
afterAll(() => env.close());

describe("L14: verbs take the swarm row first, hooks never wait on it", () => {
  test("a stop under concurrent beats, waits and exits ends with no deadlock (none retried away)", async () => {
    RETRYABLE.delete("40P01");
    try {
      for (let round = 0; round < 4; round++) {
        const h = await huddle(`Busy ${round}`);
        await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 8, limit: 1_000_000, spend_pct: 90 });
        const runs: Run[] = [];
        for (const a of ["agent1", "agent2", "agent3", "agent4", "agent7", "agent8"]) {
          const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: a, brief: { objective: "work" }, limit: 100_000 });
          runs.push((await take(wd, a, inv.thread_id))!);
        }
        const [waiter, exiter, ...beaters] = runs as [Run, Run, ...Run[]];
        const results = await Promise.allSettled([
          swarm.stop(ctx(), wd.as("ada"), h),
          ...beaters.flatMap((r) => [beat(wd, r, 50), beat(wd, r, 60)]),
          swarm.wait(ctx(), waiter.actor, waiter.threadId, {}),
          exit(wd, exiter),
        ]);
        noDeadlocks(results);
        expect(results[0]!.status).toBe("fulfilled");
        expect((await show(h)).state).toBe("stopped");
      }
    } finally {
      RETRYABLE.add("40P01");
    }
  }, RACE_MS);

  test("cancel --cascade on a huddle racing spending seat beats and an Adjust never deadlocks (none retried away)", async () => {
    RETRYABLE.delete("40P01");
    try {
      for (let round = 0; round < 4; round++) {
        const h = await huddle(`Cascade ${round}`);
        await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 8, limit: 1_000_000 });
        const runs: Run[] = [];
        const seats: string[] = [];
        for (const a of ["agent1", "agent2", "agent3", "agent4", "agent7", "agent8"]) {
          const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: a, brief: { objective: "work" }, limit: 100_000 });
          runs.push((await take(wd, a, inv.thread_id))!);
          seats.push(inv.seat_id);
        }
        const results = await Promise.allSettled([
          w.threadVerb(ctx(), wd.as("ada"), h, "cancel", { cascade: true }),
          ...runs.flatMap((r) => [beat(wd, r, 50), beat(wd, r, 60)]),
          spend.adjust(ctx(), wd.as("ada"), h, { seat: seats[0], limit: 10 }),
        ]);
        noDeadlocks(results);
        expect(results[0]!.status).toBe("fulfilled");
        expect(await threadState(wd, h)).toBe("cancelled");
        for (const r of runs) expect(await threadState(wd, r.threadId)).toBe("cancelled");
      }
    } finally {
      RETRYABLE.add("40P01");
    }
  }, RACE_MS);

  test("an exit racing a pausing beat never deadlocks (none retried away)", async () => {
    RETRYABLE.delete("40P01");
    try {
      const h = await huddle("Race");
      await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
      for (let i = 0; i < 8; i++) {
        const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent7", brief: { objective: "x" }, limit: 100 });
        const r = (await take(wd, "agent7", inv.thread_id))!;
        noDeadlocks(await Promise.allSettled([exit(wd, r), beat(wd, r, 500), exit(wd, r), beat(wd, r, 500)]));
        expect(["settled", "waiting"]).toContain(await threadState(wd, inv.thread_id!));
      }
    } finally {
      RETRYABLE.add("40P01");
    }
  }, RACE_MS);

  test("a beat over its limit while a verb holds the swarm row still pauses the seat, and tells the board without the swarm's sequence", async () => {
    const h = await huddle("Held budget");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "x" }, limit: 100 });
    const r = (await take(wd, "agent1", inv.thread_id))!;
    const seqOf = async () => Number((await env.sql<{ seq: string }[]>`select seq from swarms where thread_id = ${h}`)[0]!.seq);
    const before = await seqOf();
    expect((await holding(h, () => beat(wd, r, 500))).end_reason).toBe("budget_paused");
    expect([await threadState(wd, inv.thread_id!), await pausedOf(inv.thread_id!), (await seatOf(h, inv.thread_id!)).state]).toEqual(["waiting", "budget", "paused"]);
    const ev = await env.sql<{ payload: Record<string, unknown> }[]>`select payload from events where kind = 'swarm.budget_paused' and thread_id = ${h}`;
    expect(ev.map((e) => e.payload)).toEqual([{ seat: inv.seat_id }]);
    expect(await seqOf()).toBe(before);
  });

  test("a seat's own pause ends its claim as seat_paused even while a verb holds the swarm row", async () => {
    const h = await huddle("Held seat pause");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", brief: { objective: "x" } });
    const r = (await take(wd, "agent2", inv.thread_id))!;
    await swarm.pause(ctx(), wd.as("ada"), h, { seat: inv.seat_id });
    expect((await holding(h, () => beat(wd, r))).end_reason).toBe("seat_paused");
    // And the swarm's pause ends a claim as swarm_paused (the wrapper parks on each).
    await swarm.resume(ctx(), wd.as("ada"), h, { seat: inv.seat_id });
    const again = (await take(wd, "agent2", inv.thread_id))!;
    await swarm.pause(ctx(), wd.as("ada"), h, {});
    expect((await beat(wd, again)).end_reason).toBe("swarm_paused");
  });

  test("a hook that finds the swarm row held leaves its work to the sweep: a fork's write-back and an ended huddle", async () => {
    const h = await huddle("Held");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const it = await board.addItem(ctx(), wd.as("ada"), h, { title: "forked" });
    const f = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "go", agent: "agent3" });
    const r = (await take(wd, "agent3", f.thread_id))!;
    await holding(h, () => exit(wd, r, "confirmed", "found it"));
    expect((await board.item(ctx(), wd.as("ada"), it.id)).item.status).toBe("open");
    await swarm.sweepSwarms(ctx());
    // One step short (L8): the fork's worker never confirms its own evidence.
    expect((await board.item(ctx(), wd.as("ada"), it.id)).item.status).toBe("investigating");
    await swarm.sweepSwarms(ctx()); // once only
    expect((await board.item(ctx(), wd.as("ada"), it.id)).history.filter((x) => x.kind === "written_back")).toHaveLength(1);
    // The huddle's exit while a verb holds the row: the sweep ends the swarm.
    await holding(h, () => w.threadVerb(ctx(), wd.as("ada"), h, "cancel", {}));
    expect((await show(h)).state).toBe("active");
    await swarm.sweepSwarms(ctx());
    expect((await show(h)).state).toBe("ended");
  });
});

describe("L8: evidence by its author, counted by seat", () => {
  test("a person who replies in an agent's seat thread and links it cannot confirm the item; the seat's own run's message is the seat's", async () => {
    const h = await huddle("Attribution");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    await swarm.invite(ctx(), wd.as("ada"), h, { member: "bob" });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "x" } });
    const r = (await take(wd, "agent1", inv.thread_id))!;
    const it = await board.addItem(ctx(), r.actor, h, { title: "claim" });
    const msg = await w.reply(ctx(), wd.as("bob"), inv.thread_id!, "I reproduced it");
    await board.linkItem(ctx(), wd.as("bob"), it.id, { message: msg.id, evidence: true });
    expect((await fails(board.moveItem(ctx(), wd.as("bob"), it.id, { status: "confirmed" }))).message).toContain("evidence author");
    const own = await w.reply(ctx(), r.actor, inv.thread_id!, "logs attached");
    await board.linkItem(ctx(), wd.as("bob"), it.id, { message: own.id, evidence: true });
    expect((await board.item(ctx(), wd.as("ada"), it.id)).item.links.find((l) => l.message_id === own.id)!.author_seat).toBe(inv.seat_id);
  });

  test("evidence is demoted only by whoever linked it, or a manager", async () => {
    const h = await huddle("Demotion");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const a = (await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1" })).thread_id))!;
    const b = (await take(wd, "agent2", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2" })).thread_id))!;
    const it = await board.addItem(ctx(), a.actor, h, { title: "t" });
    const u = await swarm.post(ctx(), a.actor, a.threadId, { body: "proof" });
    await board.linkItem(ctx(), a.actor, it.id, { message: u.id, evidence: true });
    expect((await fails(board.linkItem(ctx(), b.actor, it.id, { message: u.id, evidence: false }))).code).toBe("forbidden");
    await board.linkItem(ctx(), b.actor, it.id, { message: u.id, evidence: true }); // promoting is anyone's
    await board.linkItem(ctx(), wd.as("ada"), it.id, { message: u.id, evidence: false });
    expect((await board.item(ctx(), wd.as("ada"), it.id)).item.links[0]!.evidence).toBe(false);
  });

  test("a fork's own worker cannot confirm its item, mid-run or after; another seat can", async () => {
    const h = await huddle("Fork worker confirms");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const a = (await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "a" } })).thread_id))!;
    const u = await swarm.post(ctx(), a.actor, a.threadId, { body: "the leak" });
    const it = await board.addItem(ctx(), a.actor, h, { title: "leak", from_message: u.id });
    await board.linkItem(ctx(), wd.as("ada"), it.id, { message: u.id, evidence: true });
    const f = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "confirm it", agent: "agent2" });
    const fr = (await take(wd, "agent2", f.thread_id))!;
    const e = await fails(board.moveItem(ctx(), fr.actor, it.id, { status: "confirmed" }));
    expect([e.code, (e as unknown as { extra: { reason: string } }).extra.reason]).toEqual(["verification_gate", "verifier_is_fork_worker"]);
    const b = (await take(wd, "agent3", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent3", brief: { objective: "b" } })).thread_id))!;
    expect((await board.moveItem(ctx(), b.actor, it.id, { status: "confirmed" })).status).toBe("confirmed");
  });

  test("a fork's write-back onto a confirmed item keeps it confirmed and only links; onto a dead end it reopens by its mapping", async () => {
    const h = await huddle("Write-backs");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const seat = (await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1" })).thread_id))!;
    const ev = await swarm.post(ctx(), seat.actor, seat.threadId, { body: "proof" });
    const it = await board.addItem(ctx(), seat.actor, h, { title: "t" });
    await board.linkItem(ctx(), seat.actor, it.id, { message: ev.id, evidence: true });
    const f = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "more", agent: "agent2", mapping: { done: "dead_end" } });
    const fr = (await take(wd, "agent2", f.thread_id))!;
    await board.moveItem(ctx(), wd.as("ada"), it.id, { status: "confirmed" });
    await exit(wd, fr, "done", "extra proof");
    const d = await board.item(ctx(), wd.as("ada"), it.id);
    expect(d.item.status).toBe("confirmed");
    expect(d.item.links.filter((l) => l.evidence)).toHaveLength(2);
    const it2 = await board.addItem(ctx(), wd.as("ada"), h, { title: "t2" });
    await board.moveItem(ctx(), wd.as("ada"), it2.id, { status: "dead_end" });
    const f2 = await board.fork(ctx(), wd.as("ada"), it2.id, { channel: "inc", brief: "look again", agent: "agent2", mapping: { done: "open" } });
    await exit(wd, (await take(wd, "agent2", f2.thread_id))!, "done", "not a dead end after all");
    expect((await board.item(ctx(), wd.as("ada"), it2.id)).item.status).toBe("open");
    expect((await fails(board.fork(ctx(), wd.as("ada"), it2.id, { channel: "inc", brief: "b", mapping: { done: "mitigated" } }))).code).toBe("bad_field");
    // R5: a mapping maps the fork channel's exits; the refusal lists them and never echoes the key.
    const e = await fails(board.fork(ctx(), wd.as("ada"), it2.id, { channel: "inc", brief: "b", mapping: { done: "open", fixed: "dead_end" } }));
    expect([e.code, e.message]).toEqual(["bad_field", "mapping keys are exits of #inc: done, confirmed, refuted, give_up, handoff"]);
  });

  test("from a bare huddle, a hunter and a verifier that follow their how-tos confirm an item with no hand-made link", async () => {
    const h = await huddle("How-tos");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const a = (await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "hunt" } })).thread_id))!;
    // The hunter's how-to: post what it found, then add the item from that post (its evidence).
    const hunt = [...a.prompt.matchAll(/`(mue (?:swarm post|board add)[^`]*)`/g)].map((m) => m[1]!);
    expect(hunt).toEqual([`mue swarm post ${a.threadId} "…"`, `mue board add ${a.threadId} --title "…" --summary "…" --from <post id>`]);
    expect(a.prompt).toContain("--from <post id>` (your post is its evidence)");
    // A duplicate's how-to names its command (R7): the hunter's post goes on the existing item as evidence.
    expect(a.prompt).toContain("link it there (`mue board link <item> <post id> --evidence`) instead of adding a duplicate");
    const proof = await swarm.post(ctx(), a.actor, a.threadId, { body: "the leak" });
    const it = await board.addItem(ctx(), a.actor, a.threadId, { title: "leak", summary: "how", from_message: proof.id });
    const vInv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", role: "verifier", brief: { objective: "verify" } });
    const v = (await take(wd, "agent2", vInv.thread_id))!;
    // The verifier's how-to's own commands, in order: no --evidence on the link, no dispute (the item is not confirmed yet).
    const cmds = [...v.prompt.matchAll(/`(mue board (?:item|link|move|dispute)[^`]*)`/g)].map((m) => m[1]!);
    expect(cmds).toEqual(["mue board item <item>", "mue board link <item> <message>", "mue board move <item> confirmed", "mue board move <item> dead_end"]);
    // Step by step: read the item, post the reproduction, link it, move to confirmed.
    await board.item(ctx(), v.actor, it.id);
    const repro = await swarm.post(ctx(), v.actor, v.threadId, { body: "reproduced on a clean checkout" });
    await board.linkItem(ctx(), v.actor, it.id, { message: repro.id });
    const done = await board.moveItem(ctx(), v.actor, it.id, { status: "confirmed" });
    expect([done.verifier, done.links.map((l) => [l.message_id, l.evidence])]).toEqual([vInv.seat_id, [[proof.id, true], [repro.id, false]]]);
  });

  test("a fork cancelled without an exit writes back no evidence, even with a post in its thread", async () => {
    const h = await huddle("Cancelled fork");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const lead = (await take(wd, "agent4", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" } })).thread_id))!;
    const it = await board.addItem(ctx(), wd.as("ada"), h, { title: "maybe" });
    const f = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "look", agent: "agent2", mapping: { done: "confirmed" } });
    await w.reply(ctx(), wd.as("ada"), f.thread_id, "any luck?");
    await w.threadVerb(ctx(), wd.as("ada"), f.thread_id, "cancel", {});
    const d = await board.item(ctx(), wd.as("ada"), it.id);
    expect([d.item.status, d.item.fork?.done, d.item.links]).toEqual(["open", true, []]);
    expect(d.history.find((x) => x.kind === "written_back")!.after).toEqual({ status: "open", exit: null, evidence: null });
    // The gate still wants evidence: nobody confirms on the owner's question.
    const b = (await take(wd, "agent3", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent3" })).thread_id))!;
    expect((await fails(board.moveItem(ctx(), b.actor, it.id, { status: "confirmed" }))).message).toContain("link evidence first");
    // The lead's wake names the fork by its seat, never its thread.
    const wakes = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${lead.threadId} and body like ${`%item ${it.id} ended%`}`;
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.body).toContain(`fork seat ${f.seat_id} of item ${it.id} ended (cancelled)`);
    expect(wakes[0]!.body).not.toContain(f.thread_id);
  });

  test("a re-fork after a fork that ended unwritten-back keeps its result; a running fork is named by its seat", async () => {
    const h = await huddle("Re-fork");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const it = await board.addItem(ctx(), wd.as("ada"), h, { title: "forked twice" });
    const f1 = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "go", agent: "agent3" });
    const r = (await take(wd, "agent3", f1.thread_id))!;
    // The fork's exit hook finds the swarm row held and leaves the write-back to the sweep, which has not run.
    await holding(h, () => exit(wd, r, "confirmed", "found it"));
    expect((await board.item(ctx(), wd.as("ada"), it.id)).item.fork?.done).toBe(false);
    const f2 = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "again", agent: "agent2" });
    const d = await board.item(ctx(), wd.as("ada"), it.id);
    const [exitMsg] = await env.sql<{ id: string }[]>`select id from messages where thread_id = ${f1.thread_id} and kind = 'exit'`;
    expect(d.item.status).toBe("investigating");
    expect(d.item.links.map((l) => [l.message_id, l.evidence, l.author_seat])).toEqual([[exitMsg!.id, true, f1.seat_id]]);
    expect(d.history.map((x) => x.kind)).toEqual(["added", "forked", "written_back", "ask_verify", "forked"]);
    // A third fork while the second runs is refused, naming the running fork's seat only.
    const e = await fails(board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "b", agent: "agent2" }));
    expect([e.code, e.message]).toEqual(["forked", `this item has a running fork (seat ${f2.seat_id})`]);
  });

  test("a re-fork's write-back asks no verification: the lead's own re-fork never wakes it, the owner's names who", async () => {
    const h = await huddle("Re-fork wake");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const lead = (await take(wd, "agent4", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" } })).thread_id))!;
    const wakes = async (item: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${lead.threadId} and body like ${`%item ${item} ended%`}`).map((x) => x.body);
    // A fork that ended asking verification, its write-back left to the sweep, then re-forked by `by` (a lead's own
    // fork runs as its member: a lead stages no run for another agent).
    const reforked = async (by: Run["actor"], title: string, agent?: string) => {
      const it = await board.addItem(ctx(), wd.as("ada"), h, { title });
      const r = (await take(wd, "agent3", (await board.fork(ctx(), wd.as("ada"), it.id, { channel: "inc", brief: "go", agent: "agent3" })).thread_id))!;
      await holding(h, () => exit(wd, r, "confirmed", "found it"));
      await board.fork(ctx(), by, it.id, { channel: "inc", brief: "again", ...(agent ? { agent } : {}) });
      return it.id;
    };
    expect(await wakes(await reforked(lead.actor, "by the lead"))).toEqual([]);
    const byOwner = await wakes(await reforked(wd.as("ada"), "by the owner", "agent2"));
    expect(byOwner).toHaveLength(1);
    expect(byOwner[0]).toContain("ended (confirmed), written back before its re-fork by the owner");
    expect(byOwner[0]).not.toContain("verification asked");
  });
});

describe("pauses, limits and the stop rule", () => {
  test("a lead's own member's seats share the lead seat's limit: seated several times, together they pause at the cap", async () => {
    const h = await huddle("Own seats");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const own: Run[] = [];
    for (const i of [1, 2, 3]) own.push((await take(wd, "agent4", (await swarm.invite(ctx(), lead.actor, h, { member: "agent4", brief: { objective: `own ${i}` } })).thread_id))!);
    // 900 together, none with a limit of its own: no pause.
    for (const r of own) expect((await beat(wd, r, 300)).pause).toBeFalsy();
    // Past 1,000 together: the beat that crosses it pauses, and so does every other seat of the member on its next beat.
    expect((await beat(wd, own[0]!, 200)).end_reason).toBe("budget_paused");
    expect((await beat(wd, own[1]!, 1)).end_reason).toBe("budget_paused");
    expect((await beat(wd, lead, 1)).end_reason).toBe("budget_paused");
    // The limit to raise is the lead's seat's: the owner may, the lead may not (it never mints itself a budget).
    // It names that seat, the limit, the spend it binds (the lead's and its own seats') and the seats naming it.
    const seats = (await show(h)).seats;
    const held = seats.find((x) => x.thread_id === own[0]!.threadId)!;
    const named = seats.filter((x) => x.member.handle === "agent4" && x.id !== li.seat_id).map((x) => x.id).sort();
    const shared = { limit: 1000, spent: seats.filter((x) => x.member.handle === "agent4").reduce((n, x) => n + x.spent, 0), seats: named, released: false };
    expect(held.over).toEqual({ limit: "seat", seat: li.seat_id, remedy: "adjust", ask: null, shared });
    expect((await fails(swarm.resume(ctx(), wd.as("ada"), h, { seat: held.id }))).message)
      .toBe(`seat ${held.id} is held by lead seat ${li.seat_id}'s limit (${shared.spent} / 1000 spent with seats ${named.join(", ")}): raise it first (mue swarm budget ${h} --seat ${li.seat_id} --limit …)`);
    await spend.adjust(ctx(), wd.as("ada"), h, { seat: li.seat_id, limit: 5000 });
    expect(await threadState(wd, own[0]!.threadId)).toBe("ready");
  });

  test("a seat the owner made for the lead's member keeps its own cap: only the seats the lead made share the lead's", async () => {
    const h = await huddle("Owner-made seat of the lead's member");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const hunter = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", brief: { objective: "hunt" }, limit: 100_000 });
    const hr = (await take(wd, "agent4", hunter.thread_id))!;
    const mine = (await take(wd, "agent4", (await swarm.invite(ctx(), lead.actor, h, { member: "agent4", brief: { objective: "mine" } })).thread_id))!;
    // The owner's hunter spends past the lead's 1,000 on its own budget: nothing pauses.
    expect((await beat(wd, hr, 1200)).pause).toBeFalsy();
    expect((await beat(wd, lead, 400)).pause).toBeFalsy();
    expect((await beat(wd, mine, 500)).pause).toBeFalsy();
    // The lead and the seat it made pass 1,000 together and pause; the hunter runs on.
    expect((await beat(wd, mine, 200)).end_reason).toBe("budget_paused");
    expect((await beat(wd, lead, 1)).end_reason).toBe("budget_paused");
    expect((await beat(wd, hr, 1)).pause).toBeFalsy();
    expect((await seatOf(h, hunter.thread_id!)).state).toBe("working");
  });

  test("a seat the lead made for its own member has no limit of its own: raising the lead's releases it with one Adjust", async () => {
    const h = await huddle("Shared, not copied");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const own = await swarm.invite(ctx(), lead.actor, h, { member: "agent4", brief: { objective: "me" } });
    const r = (await take(wd, "agent4", own.thread_id))!;
    expect((await seatOf(h, own.thread_id!)).limit).toBe(null);
    expect((await beat(wd, r, 1200)).end_reason).toBe("budget_paused");
    await spend.adjust(ctx(), wd.as("ada"), h, { seat: li.seat_id, limit: 5000 });
    expect(await threadState(wd, own.thread_id!)).toBe("ready");
  });

  test("a lead's exit keeps its limit on the seats it made: the remedy named is the owner's Adjust of the released lead seat, and running it releases them", async () => {
    const h = await huddle("Lead gone");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const own = await swarm.invite(ctx(), lead.actor, h, { member: "agent4", brief: { objective: "me" } });
    const r = (await take(wd, "agent4", own.thread_id))!;
    await exit(wd, lead);
    expect((await show(h)).seats.find((x) => x.id === li.seat_id)!.state).toBe("released");
    expect((await beat(wd, r, 1200)).end_reason).toBe("budget_paused");
    expect((await seatOf(h, own.thread_id!)).over).toEqual({ limit: "seat", seat: li.seat_id, remedy: "adjust", ask: null, shared: { limit: 1000, spent: 1200, seats: [own.seat_id], released: true } });
    // The remedy the refusal names is a command the owner can run, and running it releases the seat.
    const said = (await fails(swarm.resume(ctx(), wd.as("ada"), h, { seat: own.seat_id }))).message;
    expect(said).toStartWith(`seat ${own.seat_id} is held by lead seat ${li.seat_id}'s limit (released; 1200 / 1000 spent with seats ${own.seat_id}): `);
    const [, huddleId, seatId] = /\(mue swarm budget (\S+) --seat (\S+) --limit …\)/.exec(said)!;
    expect([huddleId, seatId]).toEqual([h, li.seat_id]);
    await spend.adjust(ctx(), wd.as("ada"), huddleId!, { seat: seatId, limit: 5000 });
    expect(await threadState(wd, own.thread_id!)).toBe("ready");
    // That is the one released seat Adjust takes: any other released seat stays refused.
    const gone = (await take(wd, "agent3", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent3", brief: { objective: "w" } })).thread_id))!;
    await exit(wd, gone);
    const goneSeat = (await show(h)).seats.find((x) => x.member.handle === "agent3")!.id;
    expect((await fails(spend.adjust(ctx(), wd.as("ada"), h, { seat: goneSeat, limit: 5000 }))).code).toBe("seat_released");
  });

  test("a successor lead never lifts a released lead's limit: its self-made seat and own-member fork stay held, and the refusal's command readies them", async () => {
    const h = await huddle("Lead succeeded");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const own = await swarm.invite(ctx(), lead.actor, h, { member: "agent4", brief: { objective: "me" } });
    const r = (await take(wd, "agent4", own.thread_id))!;
    const fk = await board.fork(ctx(), lead.actor, (await board.addItem(ctx(), lead.actor, h, { title: "f" })).id, { channel: "inc", brief: "go", agent: "agent4" });
    const f = (await take(wd, "agent4", fk.thread_id))!;
    await exit(wd, lead);
    expect((await beat(wd, r, 900)).pause).toBeFalsy();
    expect((await beat(wd, f, 300)).end_reason).toBe("budget_paused");
    expect((await beat(wd, r, 1)).end_reason).toBe("budget_paused");
    // A successor is named, then an unrelated Adjust runs `release`: both seats stay held at the old lead's limit.
    const next = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent7", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    await spend.adjust(ctx(), wd.as("ada"), h, { seat: next.seat_id, limit: 2000 });
    const shared = { limit: 1000, spent: 1201, seats: [own.seat_id, fk.seat_id].sort(), released: true };
    for (const x of [own, fk]) {
      expect([await threadState(wd, x.thread_id!), await pausedOf(x.thread_id!)]).toEqual(["waiting", "budget"]);
      expect((await show(h)).seats.find((s) => s.id === x.seat_id)!.over).toEqual({ limit: "seat", seat: li.seat_id, remedy: "adjust", ask: null, shared });
    }
    // The successor (another member) may raise it too: the remedy its view shows is one Adjust accepts.
    const nextRun = (await take(wd, "agent7", next.thread_id))!;
    expect((await swarm.show(ctx(), nextRun.actor, h)).seats.find((s) => s.id === own.seat_id)!.over).toEqual({ limit: "seat", seat: li.seat_id, remedy: "adjust", ask: null, shared });
    // The refusal's command is accepted and readies both.
    const said = (await fails(swarm.resume(ctx(), wd.as("ada"), h, { seat: own.seat_id }))).message;
    const [, huddleId, seatId] = /\(mue swarm budget (\S+) --seat (\S+) --limit …\)/.exec(said)!;
    expect([huddleId, seatId]).toEqual([h, li.seat_id]);
    await spend.adjust(ctx(), nextRun.actor, huddleId!, { seat: seatId, limit: 5000 });
    expect([await threadState(wd, own.thread_id!), await threadState(wd, fk.thread_id)]).toEqual(["ready", "ready"]);
  });

  test("an unstaged lead fork takes the lead seat's cap, whoever claims it; a lead's fork or invite for another agent keeps its own limit", async () => {
    const h = await huddle("Cap seats");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const item = async (title: string) => (await board.addItem(ctx(), lead.actor, h, { title })).id;
    const unstaged = await board.fork(ctx(), lead.actor, await item("unstaged"), { channel: "inc", brief: "go" });
    const forked = await board.fork(ctx(), lead.actor, await item("other"), { channel: "inc", brief: "go", agent: "agent3", limit: 500 });
    const invited = await swarm.invite(ctx(), lead.actor, h, { member: "agent3", brief: { objective: "w" }, limit: 500 });
    const row = async (seat: string) => (await env.sql<{ cap_seat: string | null; limit_tokens: string | null }[]>`select cap_seat, limit_tokens from swarm_seats where id = ${seat}`)[0]!;
    expect(await row(unstaged.seat_id)).toEqual({ cap_seat: li.seat_id, limit_tokens: null });
    expect([await row(forked.seat_id), await row(invited.seat_id)]).toEqual([{ cap_seat: null, limit_tokens: "500" }, { cap_seat: null, limit_tokens: "500" }]);
    // Claimed by another agent (agent8 works #inc), the unstaged fork still spends against the lead seat's limit.
    const f = (await take(wd, "agent8", unstaged.thread_id))!;
    expect((await beat(wd, f, 1200)).end_reason).toBe("budget_paused");
    expect((await seatOf(h, unstaged.thread_id)).over).toMatchObject({ limit: "seat", seat: li.seat_id, shared: { limit: 1000, spent: 1200, seats: [unstaged.seat_id] } });
  });

  test("Adjust of a released lead seat no live seat names is refused: seat_released", async () => {
    const h = await huddle("Nothing names it");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const own = await swarm.invite(ctx(), lead.actor, h, { member: "agent4", brief: { objective: "me" } });
    const r = (await take(wd, "agent4", own.thread_id))!;
    await exit(wd, lead);
    // While its own seat is live, the released lead seat still binds it, so Adjust takes it.
    await spend.adjust(ctx(), wd.as("ada"), h, { seat: li.seat_id, limit: 2000 });
    await exit(wd, r);
    expect((await show(h)).seats.filter((x) => x.id === li.seat_id || x.id === own.seat_id).map((x) => x.state)).toEqual(["released", "released"]);
    expect((await fails(spend.adjust(ctx(), wd.as("ada"), h, { seat: li.seat_id, limit: 5000 }))).code).toBe("seat_released");
  });

  test("one member named lead twice: each lead seat caps the seats made under it, never the other's", async () => {
    const h = await huddle("Lead twice");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 1000 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const old = await swarm.invite(ctx(), lead.actor, h, { member: "agent4", brief: { objective: "old" } });
    const r = (await take(wd, "agent4", old.thread_id))!;
    await exit(wd, lead);
    const li2 = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead again" }, limit: 100_000 });
    const lead2 = (await take(wd, "agent4", li2.thread_id))!;
    const fresh = await swarm.invite(ctx(), lead2.actor, h, { member: "agent4", brief: { objective: "new" } });
    const r2 = (await take(wd, "agent4", fresh.thread_id))!;
    // The old seat is held at the old lead's 1,000; the new one runs under the new lead's 100,000.
    expect((await beat(wd, r, 1200)).end_reason).toBe("budget_paused");
    expect((await beat(wd, r2, 5000)).pause).toBeFalsy();
    expect((await show(h)).seats.find((s) => s.id === old.seat_id)!.over).toEqual({ limit: "seat", seat: li.seat_id, remedy: "adjust", ask: null, shared: { limit: 1000, spent: 1200, seats: [old.seat_id], released: true } });
    // The lead may not raise either: both are its own member's.
    expect((await fails(spend.adjust(ctx(), lead2.actor, h, { seat: li.seat_id, limit: 5000 }))).code).toBe("forbidden");
  });

  test("a limit pause never takes a person's seat pause: a lead's raise leaves it, and only a person lifts it", async () => {
    const h = await huddle("Pause kept");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const lead = (await take(wd, "agent4", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" } })).thread_id))!;
    const inv = await swarm.invite(ctx(), lead.actor, h, { member: "agent3", brief: { objective: "w" }, limit: 100 });
    const r = (await take(wd, "agent3", inv.thread_id))!;
    await swarm.pause(ctx(), wd.as("ada"), h, { seat: inv.seat_id });
    expect((await beat(wd, r, 500)).end_reason).toBe("seat_paused");
    expect([await threadState(wd, inv.thread_id!), await pausedOf(inv.thread_id!)]).toEqual(["waiting", "seat"]);
    await spend.adjust(ctx(), lead.actor, h, { seat: inv.seat_id, limit: 1000 });
    expect([await threadState(wd, inv.thread_id!), await pausedOf(inv.thread_id!)]).toEqual(["waiting", "seat"]);
    expect((await fails(swarm.resume(ctx(), lead.actor, h, { seat: inv.seat_id }))).code).toBe("forbidden");
    await swarm.resume(ctx(), wd.as("ada"), h, { seat: inv.seat_id });
    expect([await threadState(wd, inv.thread_id!), await pausedOf(inv.thread_id!)]).toEqual(["ready", null]);
  });

  test("a held seat's remedy is the budget verb's own: Adjust when the viewer may raise it, else whom to ask", async () => {
    const h = await huddle("Remedies");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" }, limit: 100 });
    const lead = (await take(wd, "agent4", li.thread_id))!;
    const own = await swarm.invite(ctx(), lead.actor, h, { member: "agent4", brief: { objective: "me" } });
    const r = (await take(wd, "agent4", own.thread_id))!;
    expect((await beat(wd, r, 500)).end_reason).toBe("budget_paused");
    // The owner may raise the lead's own member's seat; the lead may not, and is told to ask the owner.
    const viaLead = (await swarm.show(ctx(), lead.actor, h)).seats.find((x) => x.id === own.seat_id)!.over;
    const shared = { limit: 100, spent: 500, seats: [own.seat_id], released: false };
    expect(viaLead).toEqual({ limit: "seat", seat: li.seat_id, remedy: "ask", ask: "@ada", shared });
    expect((await seatOf(h, own.thread_id!)).over).toEqual({ limit: "seat", seat: li.seat_id, remedy: "adjust", ask: null, shared });
    expect((await fails(swarm.resume(ctx(), lead.actor, h, { seat: own.seat_id }))).message)
      .toBe(`seat ${own.seat_id} is held by lead seat ${li.seat_id}'s limit (500 / 100 spent with seats ${own.seat_id}): ask @ada to raise it (mue swarm budget ${h} --seat ${li.seat_id} --limit …)`);
  });

  test("a seat readied by an answer stays held by its seat's pause or its limit", async () => {
    const h = await huddle("Held readies");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent7", brief: { objective: "x" }, limit: 100 });
    const r = (await take(wd, "agent7", inv.thread_id))!;
    await beat(wd, r, 50);
    await swarm.wait(ctx(), r.actor, r.threadId, {});
    await spend.adjust(ctx(), wd.as("ada"), h, { seat: inv.seat_id, limit: 40 }); // now over
    await swarm.brief(ctx(), wd.as("ada"), inv.seat_id, { message: "go on" });
    expect([await threadState(wd, inv.thread_id!), await pausedOf(inv.thread_id!)]).toEqual(["waiting", "budget"]);
    await spend.adjust(ctx(), wd.as("ada"), h, { seat: inv.seat_id, limit: 1000 });
    expect(await threadState(wd, inv.thread_id!)).toBe("ready");
  });

  test("the stop rule fires once from the sweep too, holds ready threads, and its resume is the owner's", async () => {
    const h = await huddle("Stop rule sweep");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20, limit: 1000, spend_pct: 50 });
    const lead = (await take(wd, "agent4", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" } })).thread_id))!;
    const r = (await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "x" } })).thread_id))!;
    // A beat while a verb holds the row counts the spend but leaves the rule to the sweep.
    expect((await holding(h, () => beat(wd, r, 600))).pause).toBeUndefined();
    const ready = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "y" } });
    expect(await threadState(wd, ready.thread_id!)).toBe("ready");
    await swarm.sweepSwarms(ctx());
    expect([(await show(h)).state, (await show(h)).paused_reason]).toEqual(["paused", "stop_rule"]);
    expect([await threadState(wd, ready.thread_id!), await pausedOf(ready.thread_id!)]).toEqual(["waiting", "swarm"]);
    expect((await fails(swarm.resume(ctx(), lead.actor, h, {}))).message).toContain("the owner resumes it");
    await spend.adjust(ctx(), wd.as("ada"), h, { limit: 10_000 });
    expect((await show(h)).state).toBe("active");
    await swarm.sweepSwarms(ctx());
    expect((await env.sql`select 1 from events where thread_id = ${h} and kind = 'swarm.stop_rule'`).length).toBe(1);
  });
});

describe("spend: once, bounded, pushed", () => {
  test("a resent beat counts its delta once; one without a number is not counted", async () => {
    const h = await huddle("Once");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const r = (await take(wd, "agent8", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent8" })).thread_id))!;
    await beat(wd, r, 300, 1);
    await beat(wd, r, 300, 1);
    expect((await show(h)).spent).toBe(300);
    await beat(wd, r, 300, 2);
    expect((await show(h)).spent).toBe(600);
    await w.heartbeat(ctx(), wd.id("agent8"), [{ claim_id: r.claimId, usage_delta: 999 }]);
    expect((await show(h)).spent).toBe(600);
    // The ledger holds each counted delta by claim and seat.
    expect((await env.sql<{ claim_id: string; delta: string }[]>`select claim_id, delta from spend s join swarm_seats x on x.id = s.seat_id where x.swarm_thread = ${h}`).map((x) => [x.claim_id, Number(x.delta)])).toEqual([[r.claimId, 300], [r.claimId, 300]]);
  });

  test("usage_delta is bounded, usage_seq windowed, and a claim long ended counts nothing more", async () => {
    const h = await huddle("Usage bounds");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const r = (await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "w" } })).thread_id))!;
    const hb = (delta: number, seq: number) => w.heartbeat(ctx(), wd.id("agent1"), [{ claim_id: r.claimId, usage_delta: delta, usage_seq: seq }]);
    await hb(USAGE_DELTA_MAX * 3, 1);
    expect((await show(h)).spent).toBe(USAGE_DELTA_MAX);
    await hb(100, 1 + USAGE_SEQ_WINDOW + 1);
    await hb(100, 2);
    expect((await show(h)).spent).toBe(USAGE_DELTA_MAX + 100);
    await exit(wd, r, "done", "done");
    await hb(7, 3); // the last reconcile, just after the run ended
    await env.sql`update claims set ended_at = now() - make_interval(secs => ${USAGE_AFTER_END_MS / 1000 + 60}) where id = ${r.claimId}`;
    await hb(1_000_000, 4);
    expect((await show(h)).spent).toBe(USAGE_DELTA_MAX + 107);
  });

  test("spend going up is pushed at most every 2 seconds per swarm; afterCommit runs only once a transaction commits", async () => {
    const h = await huddle("Push");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const r = (await take(wd, "agent7", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent7" })).thread_id))!;
    const pushes = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from events where kind = 'swarm.spend' and thread_id = ${h}`)[0]!.n;
    await beat(wd, r, 10);
    await beat(wd, r, 10);
    await beat(wd, r);
    expect(await pushes()).toBe(1);
    spend.spendPushes.set(h, Date.now() - 2001); // two seconds pass
    await beat(wd, r, 10);
    expect(await pushes()).toBe(2);
    let ran = 0;
    await tx(env.sql, async (t) => { afterCommit(t, () => ran++); throw new Error("rolled back"); }).catch(() => {});
    await tx(env.sql, async (t) => afterCommit(t, () => ran++));
    expect(ran).toBe(1);
  });
});

describe("waking and queues", () => {
  test("a direction that arrives while a seat finishes wakes it again instead of idling it; one a hook could not queue, the sweep does", async () => {
    const h = await huddle("Lost wake");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc" });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", brief: { objective: "look" } });
    const r = (await take(wd, "agent2", inv.thread_id))!;
    await swarm.brief(ctx(), wd.as("ada"), inv.seat_id, { message: "Also check the cache." }); // the run never saw it
    expect((await swarm.wait(ctx(), r.actor, r.threadId, {})).state).toBe("ready");
    const again = (await take(wd, "agent2", inv.thread_id))!;
    await swarm.wait(ctx(), again.actor, again.threadId, {});
    // A post into the idle seat's thread no hook queued (as when its thread was held): the sweep wakes it.
    await w.reply(ctx(), wd.as("ada"), inv.thread_id!, "one more thing");
    expect((await seatOf(h, inv.thread_id!)).state).toBe("idle");
    await swarm.sweepSwarms(ctx());
    expect(await threadState(wd, inv.thread_id!)).toBe("ready");
  });

  test("a working seat that adds no item and posts nothing for SEAT_QUIET_MINUTES wakes the lead once; a post resets its clock", async () => {
    const h = await huddle("Silent seat");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const lead = (await take(wd, "agent4", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" } })).thread_id))!;
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { target: "the auth module" } });
    const r = (await take(wd, "agent1", inv.thread_id))!;
    const talker = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", brief: { target: "the db" } });
    const t2 = (await take(wd, "agent2", talker.thread_id))!;
    const wakes = async (seat: string) => (await env.sql`select 1 from messages where thread_id = ${lead.threadId} and body like ${`%seat ${seat}%added no item and posted nothing%`}`).length;
    await swarm.sweepSwarms(ctx());
    expect(await wakes(inv.seat_id)).toBe(0);
    await env.sql`update claims set started_at = now() - make_interval(mins => ${SEAT_QUIET_MINUTES + 1}) where id = any(${[r.claimId, t2.claimId]})`;
    await swarm.post(ctx(), t2.actor, t2.threadId, { body: "still digging" });
    await swarm.sweepSwarms(ctx());
    await swarm.sweepSwarms(ctx());
    expect([await wakes(inv.seat_id), await wakes(talker.seat_id)]).toEqual([1, 0]);
    const [m] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${lead.threadId} and body like '%added no item and posted nothing%'`;
    expect(m!.body).toContain("> Its target: the auth module");
  });

  test("a board change by another seat or the owner wakes a waiting lead with the event naming who; the lead's own acts never wake it", async () => {
    const h = await huddle("Lead wake");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const li = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" } });
    const a = (await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "hunt" } })).thread_id))!;
    const vInv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", role: "verifier", brief: { objective: "verify" } });
    const v = (await take(wd, "agent2", vInv.thread_id))!;
    const proof = await swarm.post(ctx(), a.actor, a.threadId, { body: "the leak" });
    const it = await board.addItem(ctx(), a.actor, h, { title: "leak", from_message: proof.id });
    const it2 = await board.addItem(ctx(), a.actor, h, { title: "maybe" });
    const wakes = async () => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${li.thread_id} and body like 'Swarm event:%' order by id`).map((m) => m.body);
    // The lead's run starts after those adds (it is given them) and waits for direction.
    let lead = (await take(wd, "agent4", li.thread_id))!;
    expect((await swarm.wait(ctx(), lead.actor, lead.threadId, {})).state).toBe("waiting");
    // A verifier's dead end wakes it: the event names the item, the move and the seat; the title is quoted.
    await board.moveItem(ctx(), v.actor, it2.id, { status: "dead_end" });
    expect(await threadState(wd, li.thread_id!)).toBe("ready");
    const dead = (await wakes()).at(-1)!;
    expect(dead).toStartWith(`Swarm event: item ${it2.id} moved to dead_end (was open) by seat ${vInv.seat_id}\n`);
    expect(dead).toEndWith("\n> maybe");
    // A verifier's confirm wakes it too.
    await board.moveItem(ctx(), v.actor, it.id, { status: "confirmed" });
    expect((await wakes()).at(-1)).toStartWith(`Swarm event: item ${it.id} confirmed (was open) by seat ${vInv.seat_id}\n`);
    // Its own move, ask-verify, add and dispute (of the confirmed item) post nothing to it: its wait idles.
    lead = (await take(wd, "agent4", li.thread_id))!;
    const n = (await wakes()).length;
    await board.moveItem(ctx(), lead.actor, it2.id, { status: "open" });
    await board.askVerify(ctx(), lead.actor, it2.id);
    await board.addItem(ctx(), lead.actor, h, { title: "the lead's own" });
    await board.dispute(ctx(), lead.actor, it.id, { reason: "not reproduced" });
    expect((await swarm.wait(ctx(), lead.actor, lead.threadId, {})).state).toBe("waiting");
    expect([(await wakes()).length, (await seatOf(h, li.thread_id!)).state]).toEqual([n, "idle"]);
    // A verifier's add wakes it again, naming the seat; the owner's move names the owner.
    const added = await board.addItem(ctx(), v.actor, h, { title: "another" });
    expect(await threadState(wd, li.thread_id!)).toBe("ready");
    expect((await wakes()).at(-1)).toStartWith(`Swarm event: new item ${added.id} by seat ${vInv.seat_id}\n`);
    await board.moveItem(ctx(), wd.as("ada"), it2.id, { status: "dead_end" });
    expect((await wakes()).at(-1)).toStartWith(`Swarm event: item ${it2.id} moved to dead_end (was open) by the owner\n`);
  });

  test("forks count against max_running: past it they wait queued, and the queue readies them", async () => {
    const h = await huddle("Forks queue");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 2 });
    const lead = (await take(wd, "agent4", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent4", role: "lead", brief: { objective: "lead" } })).thread_id))!;
    const worker = (await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "w" } })).thread_id))!;
    const forks = [];
    for (const i of [1, 2, 3]) forks.push(await board.fork(ctx(), lead.actor, (await board.addItem(ctx(), lead.actor, h, { title: `f${i}` })).id, { channel: "inc", brief: "go", agent: "agent3" }));
    expect(forks.map((x) => x.state)).toEqual(["queued", "queued", "queued"]);
    expect((await show(h)).running).toBe(2);
    await exit(wd, worker);
    expect(await Promise.all(forks.map((x) => threadState(wd, x.thread_id)))).toEqual(["ready", "waiting", "waiting"]);
  });

  test("a stopped swarm's forks run on: one queued past max_running, one its pause held; one over its limit stays held until the owner raises it", async () => {
    const h = await huddle("Forks after stop");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 2 });
    await take(wd, "agent1", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent1", brief: { objective: "w" } })).thread_id);
    const over = await board.fork(ctx(), wd.as("ada"), (await board.addItem(ctx(), wd.as("ada"), h, { title: "o" })).id, { channel: "inc", brief: "go", agent: "agent7", limit: 100 });
    const or = (await take(wd, "agent7", over.thread_id))!;
    expect((await beat(wd, or, 500)).end_reason).toBe("budget_paused");
    await take(wd, "agent2", (await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent2", brief: { objective: "w" } })).thread_id);
    const queued = await board.fork(ctx(), wd.as("ada"), (await board.addItem(ctx(), wd.as("ada"), h, { title: "q" })).id, { channel: "inc", brief: "go", agent: "agent3" });
    expect(queued.state).toBe("queued");
    await swarm.pause(ctx(), wd.as("ada"), h, {});
    await swarm.stop(ctx(), wd.as("ada"), h);
    expect(await threadState(wd, queued.thread_id)).toBe("ready");
    expect([await threadState(wd, over.thread_id), await pausedOf(over.thread_id)]).toEqual(["waiting", "budget"]);
    // The owner keeps the budget verb on a fork after the stop; the lead is released.
    // The huddle offers a fork's controls exactly where the server takes them: the owner, not a reader.
    expect((await show(h)).can).toMatchObject({ manage: false, forks: true });
    expect((await swarm.show(ctx(), wd.as("carol"), h)).can.forks).toBe(false);
    await spend.adjust(ctx(), wd.as("ada"), h, { seat: over.seat_id, limit: 10_000 });
    expect(await threadState(wd, over.thread_id)).toBe("ready");
    expect((await fails(board.addItem(ctx(), wd.as("ada"), h, { title: "late" }))).code).toBe("swarm_over");
  });
});

describe("seat threads run for their own agent", () => {
  /** Readied: offered to its own agent only, never to agent8, which works #inc. */
  const offeredToItsOwn = async (thread: string, agent: string): Promise<Run> => {
    expect(await threadState(wd, thread)).toBe("ready");
    expect(await take(wd, "agent8", thread)).toBeNull();
    const r = await take(wd, agent, thread);
    expect(r?.threadId).toBe(thread);
    return r!;
  };

  test("a seat readied after a wait, a limit, the stop rule or its own pause is offered to its agent again", async () => {
    const h = await huddle("Restaged");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20, limit: 1000, spend_pct: 50 });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", brief: { objective: "x" }, limit: 100 });
    const id = inv.thread_id!;
    let r = await offeredToItsOwn(id, "agent5");
    // A wait, then a brief.
    await swarm.wait(ctx(), r.actor, r.threadId, {});
    await swarm.brief(ctx(), wd.as("ada"), inv.seat_id, { message: "go on" });
    r = await offeredToItsOwn(id, "agent5");
    // Over its limit: parked, then raised.
    expect((await beat(wd, r, 150)).pause).toBe(true);
    expect(await pausedOf(id)).toBe("budget");
    await spend.adjust(ctx(), wd.as("ada"), h, { seat: inv.seat_id, limit: 10_000 });
    r = await offeredToItsOwn(id, "agent5");
    // The stop rule pauses the swarm, then a raise.
    expect((await beat(wd, r, 400)).pause).toBe(true);
    expect((await show(h)).paused_reason).toBe("stop_rule");
    await spend.adjust(ctx(), wd.as("ada"), h, { limit: 100_000 });
    r = await offeredToItsOwn(id, "agent5");
    // Its own pause, then resumed.
    await swarm.pause(ctx(), wd.as("ada"), h, { seat: inv.seat_id });
    expect((await beat(wd, r)).pause).toBe(true);
    await swarm.resume(ctx(), wd.as("ada"), h, { seat: inv.seat_id });
    await offeredToItsOwn(id, "agent5");
  });

  test("another agent that works the seat channel is never offered a seat, before or after its affinity lapses", async () => {
    const h = await huddle("Not yours");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 20 });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent6", brief: { objective: "x" } });
    const id = inv.thread_id!;
    const r = await offeredToItsOwn(id, "agent6");
    await swarm.wait(ctx(), r.actor, r.threadId, {});
    await swarm.brief(ctx(), wd.as("ada"), inv.seat_id, { message: "go on" });
    expect(await take(wd, "agent8", id)).toBeNull();
    await env.sql`update threads set affinity_until = now() - interval '1 minute' where id = ${id}`;
    expect(await take(wd, "agent8", id)).toBeNull();
    // Even with its stage taken back by hand.
    await env.sql`update threads set run_for = null, run_mode = null where id = ${id}`;
    expect(await take(wd, "agent8", id)).toBeNull();
  });

  test("a seat readied from the queue is offered, so it never holds a max_running slot it cannot use, and the fork queue drains", async () => {
    const h = await huddle("No stranded slot");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "inc", max_running: 1 });
    const inv = await swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", brief: { objective: "x" } });
    const seat = await offeredToItsOwn(inv.thread_id!, "agent5");
    const forks = [];
    for (const i of [1, 2]) forks.push(await board.fork(ctx(), wd.as("ada"), (await board.addItem(ctx(), wd.as("ada"), h, { title: `f${i}` })).id, { channel: "inc", brief: "go", agent: "agent6" }));
    expect(forks.map((f) => f.state)).toEqual(["queued", "queued"]);
    // The seat waits: the first fork takes its slot; a brief queues the seat behind it.
    await swarm.wait(ctx(), seat.actor, seat.threadId, {});
    const f1 = await offeredToItsOwn(forks[0]!.thread_id, "agent6");
    await swarm.brief(ctx(), wd.as("ada"), inv.seat_id, { message: "go on" });
    expect(await threadState(wd, inv.thread_id!)).toBe("waiting");
    await exit(wd, f1);
    // Readied from the queue, the seat runs; its exit readies the last fork.
    const again = await offeredToItsOwn(inv.thread_id!, "agent5");
    expect(await threadState(wd, forks[1]!.thread_id)).toBe("waiting");
    await exit(wd, again);
    await offeredToItsOwn(forks[1]!.thread_id, "agent6");
  });

  test("an agent is never seated or forked into a channel with no process.run: nothing is written and nothing counts as running", async () => {
    const h = await huddle("No run");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "talk", max_running: 3 });
    const seats = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from swarm_seats where swarm_thread = ${h}`)[0]!.n;
    const threads = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from swarm_threads where swarm_thread = ${h}`)[0]!.n;
    const before = [await seats(), await threads(), (await show(h)).running];
    expect((await fails(swarm.invite(ctx(), wd.as("ada"), h, { member: "agent5", brief: { objective: "x" } }))).code).toBe("nothing_to_run");
    const item = await board.addItem(ctx(), wd.as("ada"), h, { title: "f" });
    expect((await fails(board.fork(ctx(), wd.as("ada"), item.id, { channel: "talk", brief: "go", agent: "agent5" }))).code).toBe("nothing_to_run");
    expect([await seats(), await threads(), (await show(h)).running]).toEqual(before);
    expect(before[2]).toBe(0);
  });
});

describe("what a viewer reads", () => {
  test("board links and forks in a channel the viewer cannot read are left out; queues show a fork's item title as data", async () => {
    const h = await huddle("Private fork");
    await swarm.start(ctx(), wd.as("ada"), h, { goal: "g", seat_channel: "vault", max_running: 20 });
    const it = await board.addItem(ctx(), wd.as("ada"), h, { title: "q" });
    const f = await board.fork(ctx(), wd.as("ada"), it.id, { channel: "vault", brief: "go", agent: "agent2" });
    await exit(wd, (await take(wd, "agent2", f.thread_id))!, "confirmed", "VAULT-EXIT-secret");
    const hidden = [f.thread_id, "VAULT-EXIT-secret"];
    const ada = JSON.stringify(await board.item(ctx(), wd.as("ada"), it.id));
    for (const x of hidden) expect(ada).toContain(x);
    for (const view of [await board.board(ctx(), wd.as("bob"), h), await board.item(ctx(), wd.as("bob"), it.id), await swarm.show(ctx(), wd.as("bob"), h)]) {
      const text = JSON.stringify(view);
      for (const x of hidden) expect([x, text.includes(x)]).toEqual([x, false]);
    }
    const bob = await board.item(ctx(), wd.as("bob"), it.id);
    expect([bob.item.fork?.thread_id, bob.item.links]).toEqual([null, []]);
    // The huddle's feed events never name the fork's thread.
    const evs = await env.sql<{ payload: unknown }[]>`select payload from events where thread_id = ${h} and kind like 'swarm.%'`;
    expect(JSON.stringify(evs)).not.toContain(f.thread_id);
    const f2 = await board.fork(ctx(), wd.as("ada"), (await board.addItem(ctx(), wd.as("ada"), h, { title: "queued title" })).id, { channel: "vault", brief: "go", agent: "agent2" });
    const q = await v.queue(ctx(), wd.as("ada"), "agent2");
    expect([...q.ready, ...q.staged, ...q.held].find((x) => x.id === f2.thread_id)?.swarm_item?.title).toBe("queued title");
  });
});
