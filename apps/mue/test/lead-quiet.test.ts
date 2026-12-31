// The idle check of the lead lane (ADR 0009): once a full check of a lead thread finds nothing new, the next ones stop at
// the thread's newest `message.posted` event and the members its lead trusts, however long the thread is. Nothing that
// can make something new may be missed behind such a note.
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { tx } from "../src/server/db.ts";
import { leadFeeds } from "../src/server/leadfeed.ts";
import { leadAdmits, leadFollowUps, newestPosted } from "../src/server/leadlane.ts";
import { tagThread } from "../src/server/tags.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let bob: Actor;
const id = (handle: string) => env.snap.byHandle.get(handle)!;
const leadOffer = (agent = "claude") => w.offer(env.ctx, id(agent), null, false, "lead");
const beat = async (claim: string, ack?: string) => (await w.heartbeat(env.ctx, id("claude"), [{ claim_id: claim, ...(ack ? { ack_message_id: ack } : {}) }])).claims[0]!;

/** Take the pending wake, on `lt`. */
async function wake(lt: string, agent = "claude") {
  const o = (await leadOffer(agent))!;
  expect(o.thread.id).toBe(lt);
  await w.claim(env.ctx, { memberId: id(agent), sessionKind: "claim", claimId: o.claim_id }, lt);
  return o;
}
const idle = (claim: string, agent = "claude") => w.report(env.ctx, id(agent), claim, { outcome: "idle" });
/** The run of a wake fails, and its retry pause passes. */
async function fail(claim: string) {
  await w.report(env.ctx, id("claude"), claim, { outcome: "run_failed", error: "boom" });
  expect(await leadOffer()).toBeNull();
  await env.sql`update claims set ended_at = now() - interval '1 hour' where id = ${claim}`;
}

/** A project led by claude with its first wake finished and a check that found nothing: its thread is noted quiet. */
async function quiet(slug: string): Promise<string> {
  await content.writeDoc(env.ctx, ada, { path: `projects/${slug}/project.yaml`, text: `title: ${slug}\ngoal: G.\nlead: claude\n` });
  const lt = (await content.getProject(env.ctx, ada, slug)).lead_thread!;
  await idle((await wake(lt)).claim_id);
  await leadFeeds(env.ctx);
  expect(await leadOffer()).toBeNull();
  return lt;
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  const d = await createDraft(env.ctx, ada.memberId, {
    "channels/leads/channel.yaml": "schema: 1\nid: ch_leads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "people/members/bob.yaml": "id: mb_lqbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
  }, "lead quiet test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
  bob = { memberId: id("bob"), sessionKind: "cli" };
  for (const m of ["claude", "codex"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
});
afterEach(() => { setSystemTime(); });
afterAll(() => env.close());

/** A post no `message.posted` event tells of, as no code writes one: only a full check can find it. */
const untold = (lt: string, mid: string) => env.sql`
  insert into messages (id, thread_id, author_kind, author_id, kind, body) values (${mid}, ${lt}, 'member', ${ada.memberId}, 'post', 'Untold.')`;

describe("a quiet lead thread is not read again", () => {
  test("between wakes: its messages are skipped, and a note that is wrong only delays a message", async () => {
    const lt = await quiet("skip");
    await untold(lt, "ms_untold1");
    expect(await leadOffer()).toBeNull(); // not read: the note still holds
    setSystemTime(Date.now() + 11 * 60_000);
    const o = (await leadOffer())!;
    setSystemTime();
    expect(o.thread.id).toBe(lt);
    expect(o.continuation!.prompt).toContain("Untold.");
    await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id }, lt);
    await idle(o.claim_id);
  });

  test("while a wake runs: its heartbeats skip them too", async () => {
    const lt = await quiet("skiplive");
    await w.reply(env.ctx, ada, lt, "Go.");
    const o = await wake(lt);
    expect((await beat(o.claim_id)).follow_ups).toEqual([]);
    await untold(lt, "ms_untold2");
    expect((await beat(o.claim_id)).follow_ups).toEqual([]);
    setSystemTime(Date.now() + 11 * 60_000);
    expect((await beat(o.claim_id)).follow_ups.map((f) => f.id)).toEqual(["ms_untold2"]);
    await beat(o.claim_id, "ms_untold2");
    await idle(o.claim_id);
    expect(await leadOffer()).toBeNull();
  });

  test("its newest event is found in the thread's own index, however many other threads' events came after", async () => {
    const lt = await quiet("plan");
    await env.sql`insert into events (kind, thread_id) select 'message.posted', ${lt} from generate_series(1, 2000)`;
    await env.sql`insert into events (kind, thread_id) select 'message.posted', 'th_busy' || g % 20 from generate_series(1, 20000) g`;
    await env.sql`analyze events`;
    const plan = await tx(env.sql, async (t) => {
      await t`set local plan_cache_mode = force_custom_plan`;
      return (await t`explain ${newestPosted(t, lt)}`).map((r) => Object.values(r)[0]).join("\n");
    });
    expect(plan).toContain("events_thread");
    expect(plan).not.toContain("events_pkey");
  });

  test("an idle check waits on no lock of its wrapper's row", async () => {
    await quiet("nolock");
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    let locked = () => {};
    const ready = new Promise<void>((r) => { locked = r; });
    const holder = env.sql.begin(async (t) => {
      await t`select 1 from hosts where id = ${id("claude")} for update`;
      locked();
      await held;
    });
    await ready;
    try {
      expect(await leadOffer()).toBeNull(); // a wait would outlast the holder: idle 10 s in its transaction, it is cut off and rejects
    } finally {
      release();
      await holder;
    }
  });
});

describe("nothing new is missed behind the note", () => {
  test("every way a message enters a lead thread: a reply, a lead message, a digest; outside context wakes nothing but is shown", async () => {
    const lt = await quiet("ways");
    await w.reply(env.ctx, ada, lt, "By reply.");
    let o = await wake(lt);
    expect(o.continuation!.prompt).toContain("By reply.");
    await idle(o.claim_id);
    expect(await leadOffer()).toBeNull();

    await content.leadMessage(env.ctx, ada, "ways", "By lead message.");
    o = await wake(lt);
    expect(o.continuation!.prompt).toContain("By lead message.");
    await idle(o.claim_id);
    expect(await leadOffer()).toBeNull();

    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Tagged", body: "x" });
    await tagThread(env.ctx, ada, th.id, "ways");
    await leadFeeds(env.ctx);
    o = await wake(lt);
    expect(o.continuation!.prompt).toContain(th.id);
    await idle(o.claim_id);
    expect(await leadOffer()).toBeNull();

    await w.postOutsideContext(env.ctx, lt, "From a stranger.", "slack");
    expect(await leadOffer()).toBeNull();
    await w.reply(env.ctx, ada, lt, "Look above.");
    o = await wake(lt);
    expect(o.continuation!.prompt).toContain("From a stranger.");
    await idle(o.claim_id);
  });

  test("an author trusted later: their earlier post wakes the lead then, and reaches a live wake", async () => {
    const lt = await quiet("trust");
    const suspend = (yes: boolean) => env.sql`update members set disabled_at = ${yes ? new Date() : null} where id = ${bob.memberId}`;
    await w.reply(env.ctx, bob, lt, "Bob, before.");
    await suspend(true);
    expect(await leadOffer()).toBeNull();
    expect(await leadOffer()).toBeNull();
    await suspend(false);
    const o = await wake(lt);
    expect(o.continuation!.prompt).toContain("Bob, before.");
    await idle(o.claim_id);

    // A wake whose own trust does not name Bob goes on while he is suspended, and hears him once he is back.
    await w.reply(env.ctx, ada, lt, "Again.");
    const live = await leadOffer();
    await env.sql`update claims set lead_trust = jsonb_set(lead_trust, '{authors}', ${env.sql.json([ada.memberId])}) where id = ${live!.claim_id}`;
    await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: live!.claim_id }, lt);
    const m = await w.reply(env.ctx, bob, lt, "Bob, during.");
    await suspend(true);
    expect((await beat(live!.claim_id)).follow_ups).toEqual([]);
    expect((await beat(live!.claim_id)).follow_ups).toEqual([]);
    await suspend(false);
    expect((await beat(live!.claim_id)).follow_ups.map((f) => f.id)).toEqual([m.id]);
    await beat(live!.claim_id, m.id);
    await idle(live!.claim_id);
  });

  test("an edit: one of a message the lead was given wakes nothing, one of a message it was not given is what it reads", async () => {
    const lt = await quiet("edits");
    const m = await w.reply(env.ctx, ada, lt, "First text.");
    await w.editMessage(env.ctx, ada, m.id, "Second text.");
    const o = await wake(lt);
    expect(o.continuation!.prompt).toContain("Second text.");
    await idle(o.claim_id);
    expect(await leadOffer()).toBeNull();
    await w.editMessage(env.ctx, ada, m.id, "Third text.");
    expect(await leadOffer()).toBeNull();
  });

  test("a wake that failed, was lost or was revived gives nothing away: its message and acknowledged follow-up come again", async () => {
    const lt = await quiet("failed");
    await w.reply(env.ctx, ada, lt, "The message.");
    const first = await wake(lt);
    const f = await w.reply(env.ctx, ada, lt, "The follow-up.");
    expect((await beat(first.claim_id)).follow_ups.map((x) => x.id)).toEqual([f.id]);
    expect((await beat(first.claim_id, f.id)).follow_ups).toEqual([]); // this wake is noted quiet
    // Stale, then revived by its heartbeat: still quiet, and a new post still reaches it.
    await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${first.claim_id}`;
    await w.sweep(env.ctx);
    expect(await beat(first.claim_id)).toMatchObject({ claim_status: "active", follow_ups: [] });
    const g = await w.reply(env.ctx, ada, lt, "After the revival.");
    expect((await beat(first.claim_id, undefined)).follow_ups.map((x) => x.id)).toEqual([g.id]);
    expect((await beat(first.claim_id, g.id)).follow_ups).toEqual([]);
    await fail(first.claim_id);
    const second = await wake(lt);
    for (const text of ["The message.", "The follow-up.", "After the revival."]) expect(second.continuation!.prompt).toContain(text);
    // Never activated: it lapses, and is offered again.
    await env.sql`update claims set status = 'offered', offered_until = now() - interval '1 second' where id = ${second.claim_id}`;
    await w.sweep(env.ctx);
    expect(await leadOffer()).toBeNull();
    await env.sql`update claims set ended_at = now() - interval '1 hour' where id = ${second.claim_id}`;
    const third = await wake(lt);
    expect(third.continuation!.prompt).toContain("The follow-up.");
    await idle(third.claim_id);
    expect(await leadOffer()).toBeNull();
  });

  test("an acknowledgement that rolls back leaves no note: the follow-up is delivered again", async () => {
    const lt = await quiet("rollback");
    await w.reply(env.ctx, ada, lt, "Go.");
    const o = await wake(lt);
    const f = await w.reply(env.ctx, ada, lt, "Follow-up.");
    await tx(env.ctx.sql, async (t) => {
      const [c] = await t<w.ClaimRow[]>`select * from claims where id = ${o.claim_id}`;
      await t`insert into lead_inputs (claim_id, message_id) values (${o.claim_id}, ${f.id})`;
      expect(await leadFollowUps(env.ctx, t, c!, (await leadAdmits(t, env.snap, c!))!)).toEqual([]);
      throw new Error("rolled back");
    }).catch((e) => expect((e as Error).message).toBe("rolled back"));
    expect((await beat(o.claim_id)).follow_ups.map((x) => x.id)).toEqual([f.id]);
    await beat(o.claim_id, f.id);
    await idle(o.claim_id);
  });

  test("messages out of order: a post begun before the check and committed after it, with the earlier time, wakes the lead", async () => {
    const lt = await quiet("order");
    let commit = () => {};
    const held = new Promise<void>((r) => { commit = r; });
    let posted = () => {};
    const ready = new Promise<void>((r) => { posted = r; });
    const early = tx(env.ctx.sql, async (t) => {
      await w.replyIn(t, env.snap, ada, lt, "Begun first.");
      posted();
      await held;
    });
    await ready;
    expect(await leadOffer()).toBeNull(); // not committed: the check notes the thread quiet without it
    commit();
    await early;
    const o = await wake(lt);
    expect(o.continuation!.prompt).toContain("Begun first.");
    await idle(o.claim_id);
  });

  test("the newest event is the newest by number: 10000 after 9999", async () => {
    const lt = await quiet("digits");
    const [top] = await env.sql<{ id: string }[]>`select max(id)::text id from events`;
    const nines = "9".repeat(top!.id.length + 1);
    await env.sql.unsafe(`alter sequence events_id_seq restart with ${nines}`);
    await w.postOutsideContext(env.ctx, lt, "Event 99…9.", "slack");
    expect(await leadOffer()).toBeNull();
    await w.reply(env.ctx, ada, lt, "Event 100…0.");
    const [last] = await env.sql<{ id: string }[]>`select e.id::text id from events e where thread_id = ${lt} and kind = 'message.posted' order by e.id desc limit 1`;
    expect(last!.id.length).toBe(nines.length + 1);
    const o = await wake(lt);
    await idle(o.claim_id);
  });

  test("a new lead is not quiet because the last one was, and neither is the last one when it returns", async () => {
    const lt = await quiet("handover");
    const lead = (agent: string) => content.writeDoc(env.ctx, ada, { path: "projects/handover/project.yaml", text: `title: handover\ngoal: G.\nlead: ${agent}\n`, base_rev: "HEAD" });
    await lead("codex");
    const o = await wake(lt, "codex");
    await idle(o.claim_id, "codex");
    expect(await leadOffer("codex")).toBeNull();
    await w.reply(env.ctx, ada, lt, "For codex.");
    await idle((await wake(lt, "codex")).claim_id, "codex");
    expect(await leadOffer("codex")).toBeNull();
    await lead("claude");
    const back = await wake(lt);
    expect(back.prompt).toContain("For codex.");
    await idle(back.claim_id);
  });
});
