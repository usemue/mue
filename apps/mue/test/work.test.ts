import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { channelFlow, channelThreads, failedThreads, listChannels, needsMe, queue, threadDetail } from "../src/server/views.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as w from "../src/server/work.ts";

let env: TestEnv;
let ada: Actor, claude: Actor, codex: Actor;

const ch = (path: string) => env.snap.byPath.get(path)!;
const agentId = (handle: string) => env.snap.byHandle.get(handle)!;
const state = async (id: string) => (await w.getThread(env.sql, id)).state;
async function rejects(p: Promise<unknown>, code: string) {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(Problem);
    expect((e as Problem).code).toBe(code);
    return e as Problem;
  }
  throw new Error(`expected ${code}`);
}

async function hello(agents = ["claude", "codex"]) {
  // One wrapper per agent member (ADR 0002).
  for (const m of agents) {
    await env.sql`insert into hosts (member_id, adverts) values (${agentId(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 25, scripts: false,
      runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }, { provider: "codex", model: "gpt-6.1-sol", efforts: ["high", "medium", "low"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
}

/** Simulate the wrapper and skill: offer, activate via the claim token. */
async function takeOffer(agent: string, thread: string | null = null): Promise<{ offer: w.Offer; actor: Actor }> {
  const offer = await w.offer(env.ctx, agentId(agent), thread);
  if (!offer) throw new Error("no offer");
  const actor: Actor = { memberId: env.snap.byHandle.get(agent)!, sessionKind: "claim", claimId: offer.claim_id };
  await w.claim(env.ctx, actor, offer.thread.id);
  return { offer, actor };
}

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  claude = env.actor("claude");
  codex = env.actor("codex");
  await hello();
});
afterAll(() => env.close());

describe("threads and exits", () => {
  test("implement → review → merge: offers, claims, successors, human lock", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Add a health route", body: "GET /health returns ok" });
    expect(th.state).toBe("ready");
    expect((await queue(env.ctx, ada, "claude")).ready.map((t) => t.id)).toContain(th.id);

    const { offer, actor } = await takeOffer("claude");
    expect(offer.thread.id).toBe(th.id);
    expect(offer.prompt).toContain(`mue claim ${th.id}`);
    expect(offer.prompt).toContain("--field pr=<url>");
    // dev/implement asks for its own worktree; a channel that doesn't say gets none.
    expect("worktree" in offer.run && offer.run.worktree).toBe(true);
    // Opus runs ask for the auto access level; a channel that doesn't say leaves it to the host.
    expect("runtime_mode" in offer.run && offer.run.runtime_mode).toBe("auto");
    // The skill's claim is idempotent.
    expect((await w.claim(env.ctx, actor, th.id)).status).toBe("active");

    const missing = await rejects(w.exitThread(env.ctx, actor, th.id, { exit: "done" }), "exit_fields");
    expect(missing.extra.missing).toEqual(["summary", "fields.pr"]);
    expect(missing.extra.try).toContain("mue exit done");

    const done = await w.exitThread(env.ctx, actor, th.id, { exit: "done", summary: "Route added", fields: { pr: "https://github.com/x/y/pull/1" } });
    expect(done.state).toBe("settled");
    expect(done.successors).toHaveLength(1);
    const review = done.successors[0]!;
    expect(review.channel).toBe(ch("dev/review"));
    // The claim ended with the exit; its token is now fenced.
    await rejects(w.exitThread(env.ctx, actor, th.id, { exit: "done", summary: "x", fields: { pr: "https://a.b/c" } }), "claim_superseded");
    const refs = await env.sql`select key, value from thread_refs where thread_id = ${th.id}`;
    expect(refs[0]).toMatchObject({ key: "github.pr", value: "https://github.com/x/y/pull/1" });

    // Renaming the root renames the work: later offers in the lineage carry the new title.
    await w.renameThread(env.ctx, ada, th.id, "Add a /health route");
    const r = await takeOffer("codex");
    expect(r.offer.thread.id).toBe(review.id);
    // The offer names the step and the work, without the successor's stacked "Review: " prefix.
    expect(r.offer.thread).toMatchObject({ title: "Review: Add a health route", channel_title: "Review", lineage_title: "Add a /health route" });
    expect("worktree" in r.offer.run && r.offer.run.worktree).toBe(false);
    expect("runtime_mode" in r.offer.run).toBe(false);
    const approved = await w.exitThread(env.ctx, r.actor, review.id, { exit: "approve", summary: "LGTM", fields: { pr: "https://github.com/x/y/pull/1" } });
    const merge = approved.successors[0]!;
    expect(merge.state).toBe("ready");
    // A person locks the merge step and settles it.
    expect(await w.offer(env.ctx, agentId("claude"))).toBeNull();
    const lock = await w.claim(env.ctx, ada, merge.id);
    expect(lock.state).toBe("claimed");
    await rejects(w.claim(env.ctx, ada, merge.id), "state_changed");
    expect((await w.exitThread(env.ctx, ada, merge.id, { exit: "merged" })).state).toBe("settled");
    const [l] = await env.sql`select closed_at from lineages where root_id = ${th.id}`;
    expect(l!["closed_at"]).not.toBeNull();
  });

  test("the flow map lists configured routes between channels and the threads that took them", async () => {
    const flow = await channelFlow(env.ctx, ada);
    const find = (from: string, to: string) => flow.edges.find((e) => e.from === ch(from) && e.to === ch(to));
    // The run above took implement → review → merge once each.
    expect(find("dev/implement", "dev/review")).toMatchObject({ exits: [{ name: "done", kind: "settle" }], threads: 1 });
    expect(find("dev/review", "dev/merge")).toMatchObject({ exits: [{ name: "approve", kind: "settle" }], threads: 1 });
    // Configured but never taken; absolute and relative targets both resolve.
    expect(find("dev/review", "dev/implement")?.threads).toBe(0);
    expect(find("routines/pr-babysit", "dev/implement")?.exits.map((x) => x.name)).toEqual(["needs_fix"]);
    // Every endpoint is a channel the viewer can see.
    const seen = new Set((await listChannels(env.ctx, ada)).map((c) => c.id));
    expect(flow.edges.every((e) => seen.has(e.from) && seen.has(e.to))).toBe(true);
    // Each channel's design: what runs it, its prompt file, who works it and where its exits lead.
    const design = (path: string) => flow.channels.find((c) => c.id === ch(path))!;
    expect(design("dev/implement")).toMatchObject({
      kind: "agent", run: { provider: "claudeAgent", model: "claude-opus-5-5" }, run_own: true,
      prompt_file: "channels/dev/implement/prompt.md", prompt_users: 1, policies: ["policies/repo.md"],
      workers: ["member:claude"], workers_own: true,
    });
    expect(design("dev/implement").exits.find((x) => x.name === "done")).toMatchObject({ kind: "settle", targets: [ch("dev/review")] });
    expect(design("dev/merge")).toMatchObject({ kind: "people", run: null, prompt_file: null });
    expect(design("general").kind).toBe("conversation");
    expect(flow.channels.every((c) => seen.has(c.id))).toBe(true);
  });

  test("unknown exit lists the valid ones; agents without the grant cannot settle", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Another", body: "" });
    const p = await rejects(w.exitThread(env.ctx, ada, th.id, { exit: "nope" }), "unknown_exit");
    expect(p.extra.exits).toContain("done");
    await rejects(w.exitThread(env.ctx, codex, th.id, { exit: "give_up", reason: "x" }), "forbidden");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("exit guards: a claimed thread is its holder's to settle; --after names existing non-lead threads, and a settled one blocks nothing", async () => {
    const settled = await w.postRoot(env.ctx, ada, "people/decide", { title: "Guard: decided", body: "" });
    await env.sql`update threads set state = 'settled' where id = ${settled.id}`;
    const pending = await w.postRoot(env.ctx, ada, "people/decide", { title: "Guard: undecided", body: "" });
    const done = (after: string[]) => ({ exit: "done", summary: "x", fields: { pr: "https://github.com/x/y/pull/2" }, after });

    const a = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Guard A", body: "" });
    const ta = await takeOffer("claude", a.id);
    expect(ta.offer.thread.id).toBe(a.id);
    await rejects(w.exitThread(env.ctx, codex, a.id, { exit: "give_up", reason: "x" }), "claimed_by_other");
    const nope = `th_${"0".repeat(26)}`;
    const missing = await rejects(w.exitThread(env.ctx, ta.actor, a.id, done([nope])), "exit_fields");
    expect(missing.extra.invalid).toEqual([{ path: "after", message: `${nope} not found` }]);
    const lead = await w.postRoot(env.ctx, ada, "people/decide", { title: "Guard: lead", body: "" });
    await env.sql`update threads set state = 'lead', lead_of = 'guard-lead' where id = ${lead.id}`;
    const leadAfter = await rejects(w.exitThread(env.ctx, ta.actor, a.id, done([lead.id])), "exit_fields");
    expect(leadAfter.extra.invalid).toEqual([{ path: "after", message: `${lead.id} is a lead thread, which never finishes` }]);
    expect(await state(a.id)).toBe("claimed");
    const ra = await w.exitThread(env.ctx, ta.actor, a.id, done([settled.id]));
    expect(ra.successors).toEqual([{ id: ra.successors[0]!.id, channel: ch("dev/review"), state: "ready" }]);

    const b = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Guard B", body: "" });
    const tb = await takeOffer("claude", b.id);
    const rb = await w.exitThread(env.ctx, tb.actor, b.id, done([pending.id]));
    expect(rb.successors.map((x) => x.state)).toEqual(["blocked"]);
    const deps = await env.sql<{ depends_on_id: string; mode: string }[]>`select depends_on_id, mode from thread_deps where thread_id = ${rb.successors[0]!.id}`;
    expect(deps.map((d) => ({ ...d }))).toEqual([{ depends_on_id: pending.id, mode: "hard" }]);

    for (const id of [ra.successors[0]!.id, rb.successors[0]!.id, pending.id]) await w.threadVerb(env.ctx, ada, id, "cancel");
  });

  test("count 0..n successors and max_loops", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Big", body: "" });
    const { actor } = await takeOffer("claude");
    const r = await w.exitThread(env.ctx, actor, th.id, { exit: "too_big", summary: "split", bodies: { parts: ["part one", "part two", "part three"] } });
    expect(r.successors).toHaveLength(3);
    // Each part is in the same lineage and channel; max_loops is 3, so a fourth same-channel thread is the limit.
    const part = r.successors[0]!.id;
    const t2 = await takeOffer("claude");
    expect(t2.offer.thread.id).toBe(part);
    await rejects(w.exitThread(env.ctx, t2.actor, part, { exit: "too_big", summary: "again", bodies: { parts: ["x"] } }), "max_loops");
    await w.report(env.ctx, agentId("claude"), t2.offer.claim_id, { outcome: "host_terminating" });
    for (const s of r.successors) await w.threadVerb(env.ctx, ada, s.id, "cancel");
  });

  test("asks: wait with an ask goes to the owner's Needs me; answering readies the thread", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Needs a decision", body: "" });
    const { actor } = await takeOffer("claude");
    await rejects(w.exitThread(env.ctx, actor, th.id, { exit: "question" }), "exit_fields");
    // Object options rendered as blank answer buttons in the inbox.
    const objects = [{ label: "postgres", description: "server" }, { label: "sqlite", description: "file" }] as unknown as string[];
    await rejects(w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Postgres or SQLite?", options: objects } }), "exit_fields");
    const r = await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Postgres or SQLite?", options: ["postgres", "sqlite"] } });
    expect(r.state).toBe("waiting");
    const inbox = await needsMe(env.ctx, ada);
    const q = inbox.decide.find((x) => x.thread_id === th.id)!;
    expect(q.body).toBe("Postgres or SQLite?");
    await rejects(w.answerAsk(env.ctx, codex, q.id, "postgres"), "forbidden");
    expect((await w.answerAsk(env.ctx, ada, q.id, "postgres")).state).toBe("ready");
    await rejects(w.answerAsk(env.ctx, ada, q.id, "sqlite"), "ask_closed");
    const again = await takeOffer("claude");
    expect(again.offer.prompt).toContain("**Answer:** postgres");
    await w.exitThread(env.ctx, again.actor, th.id, { exit: "give_up", reason: "test" });
  });
});

describe("answered asks keep their context", () => {
  test("the next prompt has the question, its options, the answer and the run's summary", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Pick a store", body: "" });
    const { offer, actor } = await takeOffer("claude", th.id);
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Postgres or SQLite for the cache?", options: ["postgres", "sqlite"] } });
    await env.sql`insert into session_summaries (claim_id, summary, sensitive) values (${offer.claim_id}, ${"I compared both; SQLite needs a file lock."}, false)`;
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "postgres");
    const again = await takeOffer("claude", th.id);
    expect(again.offer.prompt).toContain("## Asked and answered");
    expect(again.offer.prompt).toContain("**Question:** Postgres or SQLite for the cache?");
    expect(again.offer.prompt).toContain("Options: postgres | sqlite");
    expect(again.offer.prompt).toContain("**Answer** (by @ada): postgres");
    expect(again.offer.prompt).toContain("I compared both; SQLite needs a file lock.");
    // A claim that ended without an exit does not move the anchor: the next run still sees the ask.
    await w.report(env.ctx, agentId("claude"), again.offer.claim_id, { outcome: "host_terminating" });
    const third = await takeOffer("claude", th.id);
    expect(third.offer.prompt).toContain("**Question:** Postgres or SQLite for the cache?");
    expect(third.offer.prompt).toContain("I compared both; SQLite needs a file lock.");
    // Once a run exits after the answer, the next claim has no such section.
    await w.exitThread(env.ctx, third.actor, th.id, { exit: "question", ask: { body: "Ship it?", options: [] } });
    await w.threadVerb(env.ctx, ada, th.id, "ready");
    const fourth = await takeOffer("claude", th.id);
    expect(fourth.offer.prompt).not.toContain("Postgres or SQLite");
    expect(fourth.offer.prompt).toContain("**Question:** Ship it?");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("the asking agent also gets a continuation with only what is new", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Continue me", body: "the original ticket" });
    const { offer, actor } = await takeOffer("claude", th.id);
    expect(offer.step).toMatch(/^[0-9a-f]{64}$/);
    expect(offer.continuation).toBeUndefined(); // no earlier claim ran to an exit
    await w.reply(env.ctx, actor, th.id, "my plan, already in the conversation");
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Which region?", options: ["ca", "us"] } });
    await env.sql`insert into session_summaries (claim_id, summary, sensitive) values (${offer.claim_id}, ${"Both regions are set up."}, false)`;
    await w.reply(env.ctx, ada, th.id, "also mind the docs");
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "ca");
    const again = await takeOffer("claude", th.id);
    expect(again.offer.step).toBe(offer.step);
    expect(again.offer.continuation?.after).toBe(offer.claim_id);
    const delta = again.offer.continuation!.prompt;
    expect(delta).toContain("Run `mue claim " + th.id + "` first");
    expect(delta).toContain("## New on the thread\n\n**@ada:** also mind the docs");
    expect(delta).toContain("**Question:** Which region?\nOptions: ca | us\n**Answer** (by @ada): ca");
    // Already in the conversation: the process, the root, its own posts, the summary, the answer post and the exit list.
    expect(delta).not.toContain("the original ticket");
    expect(delta).not.toContain("my plan");
    expect(delta).not.toContain("Both regions are set up.");
    expect(delta).not.toContain("**Answer:** ca");
    expect(delta).not.toContain("Flags show placeholders");
    expect(delta.length).toBeLessThan(again.offer.prompt.length);
    // The full prompt is still there for a fresh conversation.
    expect(again.offer.prompt).toContain("the original ticket");
    await w.exitThread(env.ctx, again.actor, th.id, { exit: "give_up", reason: "test" });
  });

  test("an owner's edit to the root or an earlier reply during the wait reaches the continuation", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Edit me", body: "the original ticket" });
    await w.reply(env.ctx, ada, th.id, "an earlier note");
    const { offer, actor } = await takeOffer("claude", th.id);
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Which region?", options: ["ca", "us"] } });
    const [root] = await env.sql<{ id: string }[]>`select id from messages where thread_id = ${th.id} and kind = 'root'`;
    const [note] = await env.sql<{ id: string }[]>`select id from messages where thread_id = ${th.id} and body = 'an earlier note'`;
    await w.editMessage(env.ctx, ada, root!.id, "the rewritten ticket");
    await w.editMessage(env.ctx, ada, note!.id, "an earlier note, corrected");
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "ca");
    const again = await takeOffer("claude", th.id);
    expect(again.offer.continuation?.after).toBe(offer.claim_id);
    const delta = again.offer.continuation!.prompt;
    expect(delta).toContain("**@ada edited the thread's opening message; it now reads:** the rewritten ticket");
    expect(delta).toContain("**@ada edited an earlier message; it now reads:** an earlier note, corrected");
    expect(delta).not.toContain("No new messages");
    await w.exitThread(env.ctx, again.actor, th.id, { exit: "give_up", reason: "test" });
  });

  test("a reply posted and then corrected during the wait sorts by its correction, so the cap keeps it", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Late fix", body: "" });
    const { offer, actor } = await takeOffer("claude", th.id);
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Which region?", options: ["ca", "us"] } });
    const { id } = await w.reply(env.ctx, ada, th.id, "use the old region");
    for (let i = 0; i < 11; i++) await w.reply(env.ctx, ada, th.id, `routine ${i}`);
    await Bun.sleep(5); // timestamps come back in milliseconds: keep the correction clear of the last post
    await w.editMessage(env.ctx, ada, id, "use the new region");
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "ca");
    const again = await takeOffer("claude", th.id);
    expect(again.offer.continuation?.after).toBe(offer.claim_id);
    const delta = again.offer.continuation!.prompt;
    expect(delta).toMatch(/routine 10\n\n\*\*@ada:\*\* use the new region/);
    expect(delta).toContain("(2 earlier new messages");
    await w.exitThread(env.ctx, again.actor, th.id, { exit: "give_up", reason: "test" });
  });

  test("a repin that only tightens an exit changes the step, so the conversation gets the full prompt", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Repin me", body: "" });
    const { offer, actor } = await takeOffer("claude", th.id);
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Which region?", options: ["ca", "us"] } });
    await w.threadVerb(env.ctx, ada, th.id, "fail", { reason: "operator" });
    const file = "channels/dev/implement/channel.yaml";
    const before = (await active(env.ctx)).files[file]!;
    const merge = async (text: string) => {
      const d = await createDraft(env.ctx, ada.memberId, { [file]: text }, "learning");
      await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    };
    const tightened = before.replace(/(\n {4}question:\n)/, "$1      learning: required\n");
    expect(tightened).not.toBe(before);
    await merge(tightened);
    try {
      await w.threadVerb(env.ctx, ada, th.id, "retry", { repin: true });
      const again = await takeOffer("claude", th.id);
      expect(again.offer.continuation?.after).toBe(offer.claim_id);
      expect(again.offer.step).not.toBe(offer.step);
      await w.exitThread(env.ctx, again.actor, th.id, { exit: "give_up", reason: "test" });
    } finally {
      await merge(before);
    }
  });

  test("lapsed offers and runs that ended without an exit keep the ask in the next prompt", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Lapses", body: "" });
    const { offer, actor } = await takeOffer("claude", th.id);
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Which region?", options: ["ca", "us"] } });
    await env.sql`insert into session_summaries (claim_id, summary, sensitive) values (${offer.claim_id}, ${"Both regions are set up."}, false)`;
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "ca");
    // An offer that lapses before activation.
    const lapsed = await w.offer(env.ctx, agentId("claude"), th.id);
    await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${lapsed!.claim_id}`;
    await w.sweep(env.ctx);
    expect((await env.sql`select end_reason from claims where id = ${lapsed!.claim_id}`)[0]!["end_reason"]).toBe("offer_lapsed");
    // A run that ended without an exit.
    const ran = await takeOffer("claude", th.id);
    await w.report(env.ctx, agentId("claude"), ran.offer.claim_id, { outcome: "run_ended_without_exit" });
    const next = await takeOffer("claude", th.id);
    expect(next.offer.prompt).toContain("**Question:** Which region?");
    expect(next.offer.prompt).toContain("Options: ca | us");
    expect(next.offer.prompt).toContain("**Answer** (by @ada): ca");
    expect(next.offer.prompt).toContain("Both regions are set up.");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("a sensitive summary reaches only the agent that wrote it", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Sensitive", body: "" });
    const { offer, actor } = await takeOffer("claude", th.id);
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "Rotate the key?", options: ["yes", "no"] } });
    await env.sql`insert into session_summaries (claim_id, summary, sensitive) values (${offer.claim_id}, ${"SECRET-MARKER"}, true)`;
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "yes");
    // The writer gets it back.
    const own = await takeOffer("claude", th.id);
    expect(own.offer.prompt).toContain("SECRET-MARKER");
    await w.report(env.ctx, agentId("claude"), own.offer.claim_id, { outcome: "host_terminating" });
    // Written by another member (only claude may work dev/implement, so the writer is reassigned):
    // the question and answer stay in, the summary is left out.
    await env.sql`update claims set member_id = ${agentId("codex")} where id = ${offer.claim_id}`;
    const other = await takeOffer("claude", th.id);
    expect(other.offer.prompt).toContain("**Question:** Rotate the key?");
    expect(other.offer.prompt).toContain("**Answer** (by @ada): yes");
    expect(other.offer.prompt).not.toContain("SECRET-MARKER");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("reply --resume and an elapsed timed wait prefer the agent that ran the thread", async () => {
    // No seeded channel has a timed wait: turn the ask into one, as an `until` exit would open it.
    const waitOn = async (title: string, deadline: string | null) => {
      const th = await w.postRoot(env.ctx, ada, "dev/implement", { title, body: "" });
      const { actor } = await takeOffer("claude", th.id);
      await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "?", options: [] } });
      await env.sql`update questions set pattern = 'wait', to_kind = 'system', to_id = null, default_exit = null, default_hold = false,
                      action = ${env.sql.json({ resume: true })}, deadline = ${deadline === null ? null : env.sql`now() + ${deadline}::interval`}
                    where thread_id = ${th.id}`;
      await env.sql`update threads set resume_host_id = null, affinity_until = null where id = ${th.id}`;
      return th;
    };
    const affinity = async (id: string) => (await env.sql<{ resume_host_id: string | null; hours: number | null }[]>`
      select resume_host_id, extract(epoch from affinity_until - now()) / 3600 as hours from threads where id = ${id}`)[0]!;

    const resumed = await waitOn("Resume", null);
    expect((await w.reply(env.ctx, ada, resumed.id, "go on", true)).resumed).toBe(true);
    expect((await affinity(resumed.id)).resume_host_id).toBe(agentId("claude"));
    expect(Number((await affinity(resumed.id)).hours)).toBeGreaterThan(23.9);
    await w.threadVerb(env.ctx, ada, resumed.id, "cancel");

    const timed = await waitOn("Timed", "-1 minute");
    await w.sweep(env.ctx);
    expect(await state(timed.id)).toBe("ready");
    expect((await affinity(timed.id)).resume_host_id).toBe(agentId("claude"));
    expect(Number((await affinity(timed.id)).hours)).toBeGreaterThan(23.9);
    await w.threadVerb(env.ctx, ada, timed.id, "cancel");
  });

  test("a thread only a person has claimed gets no affinity back from an answer, a resume or an elapsed wait", async () => {
    const byPerson = async (title: string) => {
      const th = await w.postRoot(env.ctx, ada, "dev/implement", { title, body: "" });
      expect((await w.claim(env.ctx, ada, th.id)).state).toBe("claimed");
      await w.exitThread(env.ctx, ada, th.id, { exit: "question", ask: { body: "?", options: [] } });
      return th;
    };
    const asWait = async (id: string, deadline: string | null) => {
      await env.sql`update questions set pattern = 'wait', to_kind = 'system', to_id = null, default_exit = null, default_hold = false,
                      action = ${env.sql.json({ resume: true })}, deadline = ${deadline === null ? null : env.sql`now() + ${deadline}::interval`}
                    where thread_id = ${id}`;
    };
    const unheld = async (id: string) => {
      const [t] = await env.sql<{ resume_host_id: string | null; affinity_until: Date | null }[]>`
        select resume_host_id, affinity_until from threads where id = ${id}`;
      expect(t).toEqual({ resume_host_id: null, affinity_until: null });
      expect((await w.offer(env.ctx, agentId("claude"), id))?.thread.id).toBe(id);
      await w.threadVerb(env.ctx, ada, id, "cancel");
    };

    const answered = await byPerson("Person asked");
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${answered.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "go");
    await unheld(answered.id);

    const resumed = await byPerson("Person resumed");
    await asWait(resumed.id, null);
    expect((await w.reply(env.ctx, ada, resumed.id, "go on", true)).resumed).toBe(true);
    await unheld(resumed.id);

    const timed = await byPerson("Person timed");
    await asWait(timed.id, "-1 minute");
    await w.sweep(env.ctx);
    expect(await state(timed.id)).toBe("ready");
    await unheld(timed.id);
  });

  test("another agent gets no offer while the affinity holds", async () => {
    // dev/review is codex's; hold its thread for claude as an answered ask would.
    const th = await w.postRoot(env.ctx, ada, "dev/review", { title: "Held", body: "" });
    await env.sql`update threads set resume_host_id = ${agentId("claude")}, affinity_until = now() + interval '1 hour' where id = ${th.id}`;
    expect(await w.offer(env.ctx, agentId("codex"), th.id)).toBeNull();
    await env.sql`update threads set affinity_until = now() - interval '1 minute' where id = ${th.id}`;
    expect((await w.offer(env.ctx, agentId("codex"), th.id))?.thread.id).toBe(th.id);
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("an answer prefers the agent that asked for 24 hours; its parked conversation is kept until the affinity is lost", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Affinity", body: "" });
    const { offer, actor } = await takeOffer("claude", th.id);
    const parked = offer.claim_id;
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "?", options: ["a", "b"] } });
    expect(await w.parkedRelease(env.ctx, agentId("claude"), [parked])).toEqual([]); // waiting: kept however long
    expect(await w.parkedRelease(env.ctx, agentId("codex"), [parked])).toEqual([parked]); // not codex's claim
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "a");
    const [t] = await env.sql<{ resume_host_id: string; hours: number }[]>`
      select resume_host_id, extract(epoch from affinity_until - now()) / 3600 as hours from threads where id = ${th.id}`;
    expect(t!.resume_host_id).toBe(agentId("claude"));
    expect(Number(t!.hours)).toBeGreaterThan(23.9);
    expect(await w.parkedRelease(env.ctx, agentId("claude"), [parked])).toEqual([]); // ready, affinity held
    // The heartbeat carries the same answer.
    expect((await w.heartbeat(env.ctx, agentId("claude"), [], [parked])).release).toEqual([]);

    // Affinity not met in time: the conversation is released, and any agent may take the thread.
    await env.sql`update threads set affinity_until = now() - interval '1 minute' where id = ${th.id}`;
    expect(await w.parkedRelease(env.ctx, agentId("claude"), [parked])).toEqual([parked]);
    // Someone else took it (here a person's lock): released even if the affinity were back.
    expect((await w.claim(env.ctx, ada, th.id)).state).toBe("claimed");
    await env.sql`update threads set affinity_until = now() + interval '1 hour' where id = ${th.id}`;
    expect(await w.parkedRelease(env.ctx, agentId("claude"), [parked])).toEqual([parked]);
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("the same agent taking the thread back keeps its parked conversation; a finished thread releases it", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Same agent", body: "" });
    const { offer, actor } = await takeOffer("claude", th.id);
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "?", options: ["a", "b"] } });
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id}`;
    await w.answerAsk(env.ctx, ada, q!.id, "b");
    const back = await w.offer(env.ctx, agentId("claude"), th.id);
    expect(back?.thread.id).toBe(th.id);
    expect(await w.parkedRelease(env.ctx, agentId("claude"), [offer.claim_id])).toEqual([]); // its own newer claim
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
    expect(await w.parkedRelease(env.ctx, agentId("claude"), [offer.claim_id])).toEqual([offer.claim_id]);
  });
});

describe("dependencies and failure", () => {
  test("a failed hard dependency raises one resolver thread with a scoped grant", async () => {
    const a = await w.postRoot(env.ctx, ada, "people/decide", { title: "A", body: "" });
    const b = await w.postRoot(env.ctx, ada, "people/decide", { title: "B", body: "" });
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${b.id}, ${a.id}, 'hard')`;
    await env.sql`update threads set state = 'blocked' where id = ${b.id}`;
    await w.threadVerb(env.ctx, ada, a.id, "fail", { reason: "nope" });
    expect(await state(b.id)).toBe("blocked");
    const [res] = await env.sql<{ id: string; system_grant: { verbs: string[]; threads: string[] } }[]>`
      select id, system_grant from threads where channel_id = ${ch("ops/resolver")} and parent_id = ${a.id}`;
    expect(res!.system_grant.verbs).toContain("waive");
    // The resolver agent (codex is in team foreman) gets it and waives the edge.
    const r = await takeOffer("codex");
    expect(r.offer.thread.id).toBe(res!.id);
    const scoped: Actor = { ...r.actor, scope: res!.system_grant };
    // The thread page offers waive with the verb's own rule: an admin and the scoped grant, not a reader who may not operate.
    const before = await threadDetail(env.ctx, ada, b.id);
    expect(before.can.waive).toBe(true);
    expect(before.depends_on.map((d) => d.mode)).toEqual(["hard"]);
    expect((await threadDetail(env.ctx, scoped, b.id)).can.waive).toBe(true);
    expect((await threadDetail(env.ctx, claude, b.id)).can.waive).toBe(false);
    await rejects(w.threadVerb(env.ctx, claude, b.id, "waive", { depends_on: a.id }), "forbidden");
    // Set ref follows setRef's rule: the claim holder and a work holder see it and may set one, a reader neither.
    expect((await threadDetail(env.ctx, r.actor, res!.id)).can.ref).toBe(true);
    await w.setRef(env.ctx, r.actor, res!.id, "seen.by", "resolver");
    expect(before.can.ref).toBe(true);
    await w.setRef(env.ctx, ada, b.id, "seen.by", "ada");
    expect((await threadDetail(env.ctx, claude, b.id)).can.ref).toBe(false);
    await rejects(w.setRef(env.ctx, claude, b.id, "seen.by", "claude"), "forbidden");
    expect((await env.sql<{ thread_id: string; value: string }[]>`select thread_id, value from thread_refs where key = 'seen.by' order by value`).map((x) => [x.thread_id, x.value]))
      .toEqual([[b.id, "ada"], [res!.id, "resolver"]]);
    await w.threadVerb(env.ctx, scoped, b.id, "waive", { depends_on: a.id });
    expect(await state(b.id)).toBe("ready");
    expect((await threadDetail(env.ctx, ada, b.id)).depends_on.map((d) => d.mode)).toEqual(["soft"]);
    await w.exitThread(env.ctx, r.actor, res!.id, { exit: "resolved", summary: "waived" });
  });

  test("soft dependencies unblock on any terminal state; hard only on settled", async () => {
    const a = await w.postRoot(env.ctx, ada, "people/decide", { title: "soft A", body: "" });
    const b = await w.postRoot(env.ctx, ada, "people/decide", { title: "soft B", body: "" });
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${b.id}, ${a.id}, 'soft')`;
    await env.sql`update threads set state = 'blocked' where id = ${b.id}`;
    await w.threadVerb(env.ctx, ada, a.id, "cancel");
    expect(await state(b.id)).toBe("ready");
  });

  test("cancel --cascade reaches dependents through dependency edges", async () => {
    const a = await w.postRoot(env.ctx, ada, "people/decide", { title: "cascade A", body: "" });
    const b = await w.postRoot(env.ctx, ada, "people/decide", { title: "cascade B", body: "" });
    await env.sql`insert into thread_deps (thread_id, depends_on_id) values (${b.id}, ${a.id})`;
    await env.sql`update threads set state = 'blocked' where id = ${b.id}`;
    await w.threadVerb(env.ctx, ada, a.id, "cancel", { cascade: true });
    expect(await state(b.id)).toBe("cancelled");
  });

  test("reopen is refused once a successor exists", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/review", { title: "R", body: "" });
    await w.claim(env.ctx, ada, th.id);
    const r = await w.exitThread(env.ctx, ada, th.id, { exit: "changes", summary: "fix", bodies: { fix: "do it" } });
    await rejects(w.threadVerb(env.ctx, ada, th.id, "reopen"), "has_dependents");
    await w.threadVerb(env.ctx, ada, r.successors[0]!.id, "cancel");
  });

  test("each verb refuses a thread in the wrong state; repin points a failed thread at retry --repin", async () => {
    const th = await w.postRoot(env.ctx, ada, "people/decide", { title: "verb states", body: "" });
    await rejects(w.threadVerb(env.ctx, ada, th.id, "ready"), "state_changed");
    await rejects(w.threadVerb(env.ctx, ada, th.id, "reopen"), "state_changed");
    await rejects(w.threadVerb(env.ctx, ada, th.id, "retry"), "state_changed");
    await w.threadVerb(env.ctx, ada, th.id, "fail", { reason: "stuck" });
    expect((await env.sql<Array<{ fail_reason: string }>>`select fail_reason from threads where id = ${th.id}`)[0]!.fail_reason).toBe("stuck");
    await rejects(w.threadVerb(env.ctx, ada, th.id, "fail"), "state_changed");
    const p = await rejects(w.threadVerb(env.ctx, ada, th.id, "repin"), "state_changed");
    expect(p.message).toContain("thread is failed: only a ready, waiting or blocked thread is re-pinned");
    expect(p.extra).toMatchObject({ try: `mue retry ${th.id} --repin` });
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
    expect((await rejects(w.threadVerb(env.ctx, ada, th.id, "cancel"), "state_changed")).extra).toMatchObject({ state: "cancelled" });
    expect((await rejects(w.threadVerb(env.ctx, ada, th.id, "repin"), "state_changed")).extra).not.toHaveProperty("try");
  });

  test("priority takes 0–65535 or null, which clears it", async () => {
    const th = await w.postRoot(env.ctx, ada, "people/decide", { title: "verb priority", body: "" });

    for (const bad of [-1, 65_536, 1.5]) {
      await rejects(w.threadVerb(env.ctx, ada, th.id, "priority", { priority: bad }), "bad_priority");
    }

    const prio = async () => (await env.sql<Array<{ priority: number | null; eff_prio: number }>>`select priority, eff_prio from threads where id = ${th.id}`)[0]!;
    expect(await w.threadVerb(env.ctx, ada, th.id, "priority", { priority: 65_535 })).toEqual({ state: "ready" });
    expect(await prio()).toMatchObject({ priority: 65_535, eff_prio: 65_535 });
    await w.threadVerb(env.ctx, ada, th.id, "priority", { priority: null });
    expect((await prio()).priority).toBeNull();
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("waive needs a dependency the thread has; a thread with another unmet dependency stays blocked", async () => {
    const a = await w.postRoot(env.ctx, ada, "people/decide", { title: "waive A", body: "" });
    const b = await w.postRoot(env.ctx, ada, "people/decide", { title: "waive B", body: "" });
    const c = await w.postRoot(env.ctx, ada, "people/decide", { title: "waive C", body: "" });
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${c.id}, ${a.id}, 'hard'), (${c.id}, ${b.id}, 'hard')`;
    await env.sql`update threads set state = 'blocked' where id = ${c.id}`;
    await rejects(w.threadVerb(env.ctx, ada, c.id, "waive"), "missing_dep");
    await rejects(w.threadVerb(env.ctx, ada, c.id, "waive", { depends_on: c.id }), "not_found");
    expect(await w.threadVerb(env.ctx, ada, c.id, "waive", { depends_on: a.id })).toEqual({ state: "blocked" });
    await w.threadVerb(env.ctx, ada, a.id, "cancel");
    expect(await state(c.id)).toBe("blocked");

    for (const x of [c, b]) {
      await w.threadVerb(env.ctx, ada, x.id, "cancel");
    }
  });
});

describe("leases and sweeps", () => {
  test("a lapsed offer returns the thread to ready; five lapses fail it", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Lapse", body: "" });
    for (let i = 0; i < 5; i++) {
      const o = await w.offer(env.ctx, agentId("claude"));
      expect(o?.thread.id).toBe(th.id);
      await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${o!.claim_id}`;
      await w.sweep(env.ctx);
    }
    const t = await w.getThread(env.sql, th.id);
    expect(t.state).toBe("failed");
    expect(t.fail_reason).toBe("launch_failed");
  });

  test("unfinished runs never fail a thread: three in a row hold it for its owner (ADR 0010)", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Unfinished", body: "" });
    const unfinished = async (outcome: "run_failed" | "run_ended_without_exit", reply = false) => {
      const run = await takeOffer("claude", th.id);
      if (reply) await w.reply(env.ctx, run.actor, th.id, "Crawled half the site.");
      await w.report(env.ctx, agentId("claude"), run.offer.claim_id, { outcome });
    };
    await unfinished("run_ended_without_exit");
    await unfinished("run_failed");
    expect(await state(th.id)).toBe("ready");
    // A run that posted a reply made progress: it breaks the streak.
    await unfinished("run_ended_without_exit", true);
    await unfinished("run_ended_without_exit");
    await unfinished("run_ended_without_exit");
    expect(await state(th.id)).toBe("ready");
    await unfinished("run_ended_without_exit");
    const held = await w.getThread(env.sql, th.id);
    expect(held.state).toBe("waiting");
    expect(held.fail_reason).toBeNull();
    const [q] = await env.sql<{ id: string; to_id: string; body: string }[]>`select id, to_id, body from questions where thread_id = ${th.id} and answered_at is null`;
    expect(q!.to_id).toBe(ada.memberId);
    expect(q!.body).toContain("3 runs in a row ended without an exit");
    expect((await needsMe(env.ctx, ada)).decide.map((d) => d.id)).toContain(q!.id);
    // A person's answer puts it back to work and starts the count again.
    await w.answerAsk(env.ctx, ada, q!.id, "Run it again");
    expect(await state(th.id)).toBe("ready");
    await unfinished("run_ended_without_exit");
    await unfinished("run_ended_without_exit");
    expect(await state(th.id)).toBe("ready");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("an expired lease goes stale; a heartbeat revives it; requeue after lost_after", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Stale", body: "" });
    const { offer } = await takeOffer("claude");
    await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${offer.claim_id}`;
    await w.sweep(env.ctx);
    expect((await w.getClaim(env.sql, offer.claim_id))!.status).toBe("stale");
    const hb = await w.heartbeat(env.ctx, agentId("claude"), [{ claim_id: offer.claim_id }]);
    expect(hb.claims[0]!.claim_status).toBe("active");
    // Held (on_lost: hold) after lost_after: stays claimed and visible.
    await env.sql`update claims set lease_until = now() - interval '2 hours' where id = ${offer.claim_id}`;
    await w.sweep(env.ctx);
    await w.sweep(env.ctx);
    expect(await state(th.id)).toBe("claimed");
    const inbox = await needsMe(env.ctx, ada);
    expect(inbox.stale.some((s) => s.thread_id === th.id)).toBe(true);
    await w.release(env.ctx, ada, th.id);
    expect(await state(th.id)).toBe("ready");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("release: the holder, or a trusted channel admin; never an untrusted claim through the admin path", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Release rule", body: "" });
    await takeOffer("claude", th.id);
    // Ada is an owner, so a channel admin; on an untrusted claim she is not (same rule as `can.release`).
    await rejects(w.release(env.ctx, { ...ada, untrusted: true }, th.id), "forbidden");
    expect(await state(th.id)).toBe("claimed");
    const view = await threadDetail(env.ctx, { ...ada, untrusted: true }, th.id);
    expect(view.can.release).toBe(false);
    await w.release(env.ctx, ada, th.id);
    expect(await state(th.id)).toBe("ready");
    // An agent on its own claim token cannot release it, and its view says so; it exits instead.
    const { actor } = await takeOffer("claude", th.id);
    await rejects(w.release(env.ctx, actor, th.id), "forbidden");
    expect((await threadDetail(env.ctx, actor, th.id)).can.release).toBe(false);
    await w.release(env.ctx, ada, th.id);
    // The holder (a person's lock) releases their own claim.
    await w.claim(env.ctx, ada, th.id);
    expect((await threadDetail(env.ctx, ada, th.id)).can.release).toBe(true);
    await w.release(env.ctx, ada, th.id);
    expect(await state(th.id)).toBe("ready");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("an untrusted claim of a channel admin cannot rename others' threads or post with a priority", async () => {
    const id = "ch_01untrustedadm" + "0".repeat(14);
    const yaml = `schema: 1\nid: ${id}\ntitle: Untrusted admin\naccess:\n  grants:\n    read: [member:ada, member:claude]\n    post: [member:ada, member:claude]\n`;
    const d = await createDraft(env.ctx, ada.memberId, { "channels/untrustedadm/channel.yaml": yaml }, "untrusted admin");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const untrusted: Actor = { ...ada, untrusted: true };
    // Rename: Claude's thread; Ada is an owner, so a channel admin, but not through an untrusted claim.
    const th = await w.postRoot(env.ctx, claude, "untrustedadm", { title: "Claude's", body: "" });
    expect((await threadDetail(env.ctx, untrusted, th.id)).can.rename).toBe(false);
    await rejects(w.renameThread(env.ctx, untrusted, th.id, "Hijacked"), "forbidden");
    expect((await threadDetail(env.ctx, ada, th.id)).can.rename).toBe(true);
    await w.renameThread(env.ctx, ada, th.id, "Renamed by an admin");
    await w.renameThread(env.ctx, claude, th.id, "Renamed by its author");
    expect((await w.getThread(env.sql, th.id)).title).toBe("Renamed by its author");
    // Priority: the untrusted claim may post, but not override the priority; the trusted admin may.
    await rejects(w.postRoot(env.ctx, untrusted, "untrustedadm", { title: "Urgent", body: "", priority: 60000 }), "forbidden");
    const plain = await w.postRoot(env.ctx, untrusted, "untrustedadm", { title: "Plain", body: "" });
    const urgent = await w.postRoot(env.ctx, ada, "untrustedadm", { title: "Urgent", body: "", priority: 60000 });
    for (const t of [th, plain, urgent]) await w.threadVerb(env.ctx, ada, t.id, "cancel");
  });

  test("follow-ups reach the live claim through the heartbeat", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Follow", body: "" });
    const { offer, actor } = await takeOffer("claude");
    await w.reply(env.ctx, ada, th.id, "also update the docs");
    const hb = await w.heartbeat(env.ctx, agentId("claude"), [{ claim_id: offer.claim_id }]);
    expect(hb.claims[0]!.follow_ups.map((f) => f.body)).toEqual(["also update the docs"]);
    const hb2 = await w.heartbeat(env.ctx, agentId("claude"), [{ claim_id: offer.claim_id, ack_message_id: hb.claims[0]!.follow_ups[0]!.id }]);
    expect(hb2.claims[0]!.follow_ups).toEqual([]);
    await w.exitThread(env.ctx, actor, th.id, { exit: "give_up", reason: "test" });
    const hb3 = await w.heartbeat(env.ctx, agentId("claude"), [{ claim_id: offer.claim_id }]);
    expect(hb3.claims[0]).toMatchObject({ claim_status: "ended", end_reason: "exited", cancel: false });
  });

  test("20 concurrent offers never double-claim and respect max_concurrent", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await w.postRoot(env.ctx, ada, "dev/implement", { title: `race ${i}`, body: "" })).id);
    const offers = await Promise.all(Array.from({ length: 20 }, () => w.offer(env.ctx, agentId("claude"))));
    const got = offers.filter(Boolean).map((o) => o!.thread.id);
    expect(new Set(got).size).toBe(got.length);
    expect(got.length).toBe(2); // dev/implement max_concurrent: 2
    const [live] = await env.sql`select count(*)::int n from claims where status <> 'ended' and channel_id = ${ch("dev/implement")}`;
    expect(live!["n"]).toBe(2);
    for (const o of offers.filter(Boolean)) await w.report(env.ctx, agentId("claude"), o!.claim_id, { outcome: "host_terminating" });
    for (const id of ids) await w.threadVerb(env.ctx, ada, id, "cancel");
  });
});

describe("waits", () => {
  test("explicit resume and timed wait", async () => {
    // A temporary channel config is overkill here: use the resolver's ask-less path through the API instead.
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Wait", body: "" });
    const { actor } = await takeOffer("claude");
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "?", options: ["a", "b"] } });
    // `ready` moves a waiting thread without an answer and closes the ask.
    await w.threadVerb(env.ctx, ada, th.id, "ready");
    const [q] = await env.sql`select answered_via from questions where thread_id = ${th.id}`;
    expect(q!["answered_via"]).toBe("closed");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });
});

describe("failed threads across channels (ADR 0010)", () => {
  test("lists every failed thread with its reason, last post and retry, until it is retried or reworked", async () => {
    const a = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Crawl the site", body: "" });
    const run = await takeOffer("claude", a.id);
    await w.reply(env.ctx, run.actor, a.id, "Crawl started, **waiting** on it.");
    await w.exitThread(env.ctx, run.actor, a.id, { exit: "give_up", reason: "the crawl never finished" });
    const b = await w.postRoot(env.ctx, ada, "dev/review", { title: "Review the crawl", body: "" });
    await w.threadVerb(env.ctx, ada, b.id, "fail", { reason: "duplicate" });
    const c = await w.postRoot(env.ctx, ada, "dev/review", { title: "Reworked", body: "" });
    await w.threadVerb(env.ctx, ada, c.id, "fail", { reason: "wrong ask" });
    await w.rework(env.ctx, ada, c.id, "the right ask");

    const list = await failedThreads(env.ctx, ada);
    const ids = list.threads.map((t) => t.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
    expect(ids).not.toContain(c.id);
    expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
    const rowA = list.threads.find((t) => t.id === a.id)!;
    expect(rowA).toMatchObject({ channel_path: "dev/implement", exit: "give_up", fail_reason: "the crawl never finished", can_retry: true, why_not: null });
    expect(rowA.last).toMatchObject({ author: { handle: "claude" }, body: "Crawl started, **waiting** on it." });
    expect(rowA.failed_at).toBeInstanceOf(Date);
    // Someone who may not retry sees the thread and why there is no Retry.
    const other = (await failedThreads(env.ctx, claude)).threads.find((t) => t.id === b.id)!;
    expect(other).toMatchObject({ fail_reason: "duplicate", can_retry: false, why_not: "Retrying needs a channel admin, an operator or a scoped grant" });

    await w.threadVerb(env.ctx, ada, b.id, "retry", { repin: true });
    expect((await failedThreads(env.ctx, ada)).threads.map((t) => t.id)).not.toContain(b.id);
    await w.threadVerb(env.ctx, ada, b.id, "cancel");
  });

  /** What the listing and the thread page both say about retrying `id`, for `who`. */
  const verdicts = async (who: Actor, id: string) => {
    const row = (await failedThreads(env.ctx, who)).threads.find((t) => t.id === id);
    const d = await threadDetail(env.ctx, who, id);
    return { listed: row ? { can_retry: row.can_retry, why_not: row.why_not } : null, detail: { can_retry: d.can.retry, why_not: d.retry_why_not } };
  };

  test("a failed thread with a started soft dependent stays listed, with no retry: rework it instead", async () => {
    const a = await w.postRoot(env.ctx, ada, "people/decide", { title: "Soft prerequisite", body: "" });
    const b = await w.postRoot(env.ctx, ada, "people/decide", { title: "Soft dependent", body: "" });
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${b.id}, ${a.id}, 'soft')`;
    await env.sql`update threads set state = 'blocked' where id = ${b.id}`;
    await w.threadVerb(env.ctx, ada, a.id, "fail", { reason: "nope" });
    expect(await state(b.id)).toBe("ready");
    const why = "It already has successors or started dependents: rework it instead";
    expect(await verdicts(ada, a.id)).toEqual({ listed: { can_retry: false, why_not: why }, detail: { can_retry: false, why_not: why } });
    await rejects(w.threadVerb(env.ctx, ada, a.id, "retry", { repin: true }), "has_dependents");
    await w.threadVerb(env.ctx, ada, b.id, "cancel");
  });

  test("a claim scoped to the thread with retry or retry_repin may retry it, and both views say so", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/review", { title: "Scoped retry", body: "" });
    for (const [verbs, repin] of [[["retry_repin"], true], [["retry"], false]] as const) {
      await w.threadVerb(env.ctx, ada, th.id, "fail", { reason: "stuck" });
      const scoped: Actor = { memberId: agentId("claude"), sessionKind: "claim", scope: { verbs: [...verbs], threads: [th.id] } };
      expect(await verdicts(scoped, th.id)).toEqual({ listed: { can_retry: true, why_not: null }, detail: { can_retry: true, why_not: null } });
      // Without the grant the same agent may not.
      expect(await verdicts(claude, th.id)).toMatchObject({ listed: { can_retry: false }, detail: { can_retry: false } });
      await w.threadVerb(env.ctx, scoped, th.id, "retry", { repin });
      expect(await state(th.id)).toBe("ready");
    }
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("a claim scoped to rework sees can.rework exactly when rework succeeds (the verbs' mayOperate)", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/review", { title: "Scoped rework", body: "" });
    await w.threadVerb(env.ctx, ada, th.id, "fail", { reason: "redo" });
    const scoped: Actor = { memberId: agentId("claude"), sessionKind: "claim", scope: { verbs: ["rework"], threads: [th.id] } };
    // Without the grant: no Rework on the page, and the verb refuses.
    expect((await threadDetail(env.ctx, claude, th.id)).can.rework).toBe(false);
    await rejects(w.rework(env.ctx, claude, th.id, ""), "forbidden");
    // With it: both say yes. The grant is for rework only.
    const can = (await threadDetail(env.ctx, scoped, th.id)).can;
    expect(can.rework).toBe(true);
    expect(can.fail).toBe(false);
    const redo = await w.rework(env.ctx, scoped, th.id, "");
    await w.threadVerb(env.ctx, ada, redo.id, "cancel");
  });

  test("cancelling a failed thread takes it off the list, for whoever may cancel it; it stays final", async () => {
    const a = await w.postRoot(env.ctx, ada, "dev/review", { title: "Failed for good", body: "" });
    await w.threadVerb(env.ctx, ada, a.id, "fail", { reason: "obsolete" });
    const row = async (who: Actor) => (await failedThreads(env.ctx, who)).threads.find((t) => t.id === a.id);
    expect(await row(ada)).toMatchObject({ can_cancel: true });
    expect((await threadDetail(env.ctx, ada, a.id)).can.cancel).toBe(true);
    // Not the owner, not an operator: listed, but no Cancel, and the verb refuses.
    expect(await row(claude)).toMatchObject({ can_cancel: false });
    await rejects(w.threadVerb(env.ctx, claude, a.id, "cancel"), "forbidden");
    // A claim scoped to the thread with `cancel` may.
    const scoped: Actor = { memberId: agentId("claude"), sessionKind: "claim", scope: { verbs: ["cancel"], threads: [a.id] } };
    expect(await row(scoped)).toMatchObject({ can_cancel: true });
    // The thread page says the same, from the same rule (mayCancel); not on a thread outside its scope.
    expect((await threadDetail(env.ctx, scoped, a.id)).can.cancel).toBe(true);
    const b = await w.postRoot(env.ctx, ada, "dev/review", { title: "Outside the scope", body: "" });
    await w.threadVerb(env.ctx, ada, b.id, "fail", { reason: "obsolete" });
    expect((await threadDetail(env.ctx, scoped, b.id)).can.cancel).toBe(false);
    await w.threadVerb(env.ctx, ada, b.id, "cancel");

    await w.threadVerb(env.ctx, scoped, a.id, "cancel");
    expect(await state(a.id)).toBe("cancelled");
    expect(await row(ada)).toBeUndefined();
    expect((await w.getThread(env.sql, a.id)).fail_reason).toBe("obsolete");
    // Cancelled is final: no retry, no second cancel, no Cancel on the page.
    await rejects(w.threadVerb(env.ctx, ada, a.id, "retry", { repin: true }), "state_changed");
    await rejects(w.threadVerb(env.ctx, ada, a.id, "cancel"), "state_changed");
    expect((await threadDetail(env.ctx, ada, a.id)).can.cancel).toBe(false);
  });

  test("cancel --cascade from a failed thread cancels the dependents it stranded", async () => {
    const a = await w.postRoot(env.ctx, ada, "people/decide", { title: "Hard prerequisite", body: "" });
    const b = await w.postRoot(env.ctx, ada, "people/decide", { title: "Hard dependent", body: "" });
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${b.id}, ${a.id}, 'hard')`;
    await env.sql`update threads set state = 'blocked' where id = ${b.id}`;
    await w.threadVerb(env.ctx, ada, a.id, "fail", { reason: "nope" });
    expect(await state(b.id)).toBe("blocked");
    const resolver = async (id: string) => (await env.sql<{ id: string; state: string }[]>`
      select id, state from threads where channel_id = ${ch("ops/resolver")} and parent_id = ${id}`)[0]!;
    expect((await resolver(a.id)).state).toBe("ready");
    await w.threadVerb(env.ctx, ada, a.id, "cancel", { cascade: true });
    expect(await state(a.id)).toBe("cancelled");
    expect(await state(b.id)).toBe("cancelled");
    // The system follow-up is a child of the failed thread: --cascade closes it with the rest (ADR 0010).
    expect((await resolver(a.id)).state).toBe("cancelled");
  });

  test("a plain cancel of a failed thread leaves its open system follow-up for someone to cancel", async () => {
    const a = await w.postRoot(env.ctx, ada, "people/decide", { title: "Hard prerequisite, plain cancel", body: "" });
    const b = await w.postRoot(env.ctx, ada, "people/decide", { title: "Hard dependent, plain cancel", body: "" });
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${b.id}, ${a.id}, 'hard')`;
    await env.sql`update threads set state = 'blocked' where id = ${b.id}`;
    await w.threadVerb(env.ctx, ada, a.id, "fail", { reason: "nope" });
    await w.threadVerb(env.ctx, ada, a.id, "cancel");
    expect(await state(a.id)).toBe("cancelled");
    const [res] = await env.sql<{ id: string }[]>`select id from threads where channel_id = ${ch("ops/resolver")} and parent_id = ${a.id}`;
    expect(await state(res!.id)).toBe("ready");
    await w.threadVerb(env.ctx, ada, res!.id, "cancel");
    await w.threadVerb(env.ctx, ada, b.id, "cancel");
  });

  test("a restricted channel's failed thread is not listed for a member who cannot read it", async () => {
    const id = "ch_01failedhidden" + "0".repeat(14);
    const d = await createDraft(env.ctx, ada.memberId, { "channels/failhidden/channel.yaml": `schema: 1\nid: ${id}\ntitle: Fail hidden\naccess:\n  restricted: true\n` }, "hidden");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const th = await w.postRoot(env.ctx, ada, "failhidden", { title: "Hidden failure", body: "" });
    await w.threadVerb(env.ctx, ada, th.id, "fail", { reason: "secret" });
    expect((await failedThreads(env.ctx, ada)).threads.map((t) => t.id)).toContain(th.id);
    const seen = await failedThreads(env.ctx, claude);
    expect(seen.threads.map((t) => t.id)).not.toContain(th.id);
    expect(seen.total).toBe(seen.threads.length);
  });
});

describe("channel lists", () => {
  test("rows carry the reply count and the latest post's author and text", async () => {
    const th = await w.postRoot(env.ctx, ada, "general", { title: "Lunch plans", body: "Where should we go?" });
    let row = (await channelThreads(env.ctx, ada, "general", { state: "open" })).threads.find((t) => t.id === th.id)!;
    expect(row.replies).toBe(0);
    expect(row.last).toMatchObject({ author: { handle: "ada" }, body: "Where should we go?" });
    await w.reply(env.ctx, claude, th.id, "The usual place, **noon**?");
    row = (await channelThreads(env.ctx, ada, "general", { state: "open" })).threads.find((t) => t.id === th.id)!;
    expect(row.replies).toBe(1);
    expect(row.last).toMatchObject({ author: { handle: "claude" }, body: "The usual place, **noon**?" });
  });
});
