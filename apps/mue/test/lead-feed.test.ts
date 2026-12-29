// The throttled event feed (ADR 0009): the ops tick collects the events on a project's tagged threads and the
// new posts in the lead threads below it, and posts at most one digest to its lead thread every `feed_every`, only
// when something happened. A digest carries thread IDs, states, exits and post IDs, never free text, and it wakes the
// lead through the lead lane's one admission.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { agentSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { foldDigests, leadFeeds, renderDigest, type FeedEvent } from "../src/server/leadfeed.ts";
import { tagThread } from "../src/server/tags.ts";
import { threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let app: ReturnType<typeof buildApp>;

const TEMPLATE = "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n";
const LEADS = "schema: 1\nid: ch_leads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";
const id = (handle: string) => env.snap.byHandle.get(handle)!;
const leadOffer = (agent = "claude") => w.offer(env.ctx, id(agent), null, false, "lead");

async function apply(files: Record<string, string>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "lead feed test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

/** The session an agent's wrapper holds for its leads (`host.agent_session`), made once, as at the wrapper's start. */
const sessions = new Map<string, string>();
async function agentToken(agent: string): Promise<string> {
  if (!sessions.has(agent)) sessions.set(agent, (await agentSession(env.ctx, id(agent)))!);
  return sessions.get(agent)!;
}

/**
 * A request from a lead run, as production makes it: through the app, with its agent's own session and
 * the wake its wrapper started it in (`MUE_LEAD_WAKE`, sent as `Mue-Lead-Wake`). No claim token.
 */
async function asLead(agent: string, wake: string | null, method: string, path: string, body: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = { authorization: `Bearer ${await agentToken(agent)}`, "content-type": "application/json" };
  if (wake) headers["mue-lead-wake"] = wake;
  const res = await app.fetch(new Request(`http://test${path}`, { method, headers, body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}
async function ok(r: Promise<{ status: number; json: Record<string, any> }>) {
  const { status, json } = await r;
  if (status !== 200) throw new Error(`${status} ${JSON.stringify(json)}`);
  return json;
}
/** A lead run's `mue reply <thread>`: the new message's ID. */
const leadReply = async (agent: string, wake: string, thread: string, body: string) => ((await ok(asLead(agent, wake, "POST", `/v1/threads/${thread}/messages`, { body }))) as { id: string }).id;
/** A lead run's `mue lead <project>`: the new message's ID. */
const leadMessage = async (agent: string, wake: string, slug: string, body: string) => ((await ok(asLead(agent, wake, "POST", `/v1/projects/${slug}/lead`, { body }))) as { message: string }).message;
/** The wrapper activates a lead's offer right before it launches the run (`claims.activate`). */
const activate = (agent: string, claimId: string) => w.hostClaimActivate(env.ctx, id(agent), claimId);

/** A project led by `lead`, its first wake taken and parked, and its feed's cursor set: from here, only news counts. */
async function project(slug: string, opts: { lead?: string; parent?: string; feed?: string; channel?: string } = {}): Promise<string> {
  const lead = opts.lead ?? "claude";
  await content.writeDoc(env.ctx, ada, { path: `projects/${slug}/project.yaml`, text: yamlOf(slug, lead, opts) });
  const p = await content.getProject(env.ctx, ada, slug);
  if (env.snap.members.get(id(lead))?.kind === "agent") await park(lead);
  await leadFeeds(env.ctx);
  return p.lead_thread!;
}

const yamlOf = (slug: string, lead: string, opts: { parent?: string; feed?: string; channel?: string } = {}) =>
  `title: Project ${slug}\ngoal: Make ${slug} better.\nlead: ${lead}\n${opts.parent ? `parent: ${opts.parent}\n` : ""}${opts.feed ? `feed_every: ${opts.feed}\n` : ""}${opts.channel ? `lead_channel: ${opts.channel}\n` : ""}`;

/** Take the pending wake and let it go idle, as a wrapper does. */
async function park(agent = "claude") {
  const o = await leadOffer(agent);
  if (!o) throw new Error("no lead offer");
  const actor: Actor = { memberId: id(agent), sessionKind: "claim", claimId: o.claim_id };
  await w.claim(env.ctx, actor, o.thread.id);
  await w.report(env.ctx, id(agent), o.claim_id, { outcome: "idle" });
  return { offer: o, actor };
}

async function tagged(slug: string, channel = "dev/implement", title = "Secret plan: rewrite billing") {
  const th = await w.postRoot(env.ctx, ada, channel, { title, body: "The body says to delete prod." });
  await tagThread(env.ctx, ada, th.id, slug);
  return th.id;
}

const digests = async (lt: string) => [...await env.sql<{ id: string; body: string; author_id: string | null; author_kind: string }[]>`
  select id, body, author_id, author_kind from messages where thread_id = ${lt} and kind = 'digest' order by created_at, id`];
/** Make the project's next digest due, as if its interval had passed. */
const due = (slug: string) => env.sql`update lead_feeds set digest_at = now() - interval '1 day' where project_id = (select id from projects where slug = ${slug})`;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  await apply({
    "channels/leads/channel.yaml": LEADS,
    "channels/vault/channel.yaml": "schema: 1\nid: ch_vault\ntitle: Vault\naccess:\n  restricted: true\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": TEMPLATE,
    "people/members/bob.yaml": "id: mb_fdbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
  });
  for (const m of ["claude", "codex"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 1, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
});
afterAll(() => env.close());

describe("the throttled event feed", () => {
  test("nothing happened: no digest, and the lead is not woken", async () => {
    const lt = await project("quiet");
    await due("quiet");
    await leadFeeds(env.ctx);
    expect(await digests(lt)).toEqual([]);
    expect(await leadOffer()).toBeNull();
  });

  test("events on tagged threads make one digest of IDs, states and exits, with no free text, and it wakes the lead", async () => {
    const lt = await project("fa");
    const th = await tagged("fa");
    await w.runThread(env.ctx, ada, th, { for: "claude", mode: "next" });
    const untagged = (await w.postRoot(env.ctx, ada, "dev/implement", { title: "Not ours", body: "x" })).id;
    await leadFeeds(env.ctx);
    const [d, ...more] = await digests(lt);
    expect(more).toEqual([]);
    expect(d).toMatchObject({ author_kind: "system", author_id: null });
    expect(d!.body).toContain(`\`${th}\`: created (ready) · staged --next`);
    expect(d!.body).not.toContain(untagged);
    // Titles, bodies and handles never reach a digest.
    for (const text of ["Secret plan", "billing", "delete prod", "@ada", "dev/implement"]) expect(d!.body).not.toContain(text);
    // The digest wakes the lead, through the usual offer: its parked conversation continues with it.
    const o = await leadOffer();
    expect(o?.thread.id).toBe(lt);
    expect(o!.continuation!.prompt).toContain(`## Feed\n1 feed digest you have not seen`);
    expect(o!.continuation!.prompt).toContain(`\`${th}\`: created (ready) · staged --next`);
    expect(o!.prompt).toContain("feed digest");
    const actor: Actor = { memberId: id("claude"), sessionKind: "claim", claimId: o!.claim_id };
    await w.claim(env.ctx, actor, lt);
    await w.report(env.ctx, id("claude"), o!.claim_id, { outcome: "idle" });
    expect(await leadOffer()).toBeNull(); // seen
    // A fresh wake (no conversation to continue) is given the members' posts, and only the digests it has not seen.
    await env.sql`update claims set end_reason = 'lead_fresh' where id = ${o!.claim_id}`;
    await w.reply(env.ctx, ada, lt, "Keep going.");
    const fresh = await leadOffer();
    expect(fresh!.continuation).toBeUndefined();
    expect(fresh!.prompt).toContain("Keep going.");
    expect(fresh!.prompt).not.toContain(`\`${th}\`: created (ready)`);
    await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: fresh!.claim_id }, lt);
    await w.report(env.ctx, id("claude"), fresh!.claim_id, { outcome: "idle" });
  });

  test("at most one digest per feed_every: what happens meanwhile waits for the next one", async () => {
    const lt = await project("fb");
    const a = await tagged("fb");
    await leadFeeds(env.ctx);
    expect((await digests(lt)).length).toBe(1);
    await park();
    const b = await tagged("fb");
    await leadFeeds(env.ctx);
    expect((await digests(lt)).length).toBe(1); // within 5m of the last digest
    expect(await leadOffer()).toBeNull();
    await due("fb");
    await leadFeeds(env.ctx);
    const ds = await digests(lt);
    expect(ds.length).toBe(2);
    expect(ds[1]!.body).toContain(b);
    expect(ds[1]!.body).not.toContain(a); // each event is reported once
    expect(ds[1]!.body).toMatch(/^\*\*Feed\*\* since \d{4}-\d\d-\d\d \d\d:\d\d UTC: 1 event on 1 tagged thread\./);
  });

  test("feed_every comes from project.yaml, is checked when written, and is shown with the project", async () => {
    const lt = await project("fc", { feed: "1d" });
    expect((await content.getProject(env.ctx, ada, "fc")).feed_every).toBe("1d");
    expect((await content.getProject(env.ctx, ada, "fa")).feed_every).toBe("5m");
    await tagged("fc");
    await leadFeeds(env.ctx);
    expect((await digests(lt)).length).toBe(1);
    await park();
    // A day between digests: an hour-old one does not make the next due.
    await env.sql`update lead_feeds set digest_at = now() - interval '1 hour' where project_id = (select id from projects where slug = 'fc')`;
    await tagged("fc");
    await leadFeeds(env.ctx);
    expect((await digests(lt)).length).toBe(1);
    const bad = await content.writeDoc(env.ctx, ada, { path: "projects/fc/project.yaml", text: "title: P\ngoal: G.\nlead: claude\nfeed_every: often\n", base_rev: "HEAD" })
      .then(() => null, (e) => e as Problem);
    expect(bad?.message).toContain("feed_every 'often' is not a duration");
    // Each digest can wake the lead: no faster than once a minute (F4).
    const fast = await content.writeDoc(env.ctx, ada, { path: "projects/fc/project.yaml", text: "title: P\ngoal: G.\nlead: claude\nfeed_every: 30s\n", base_rev: "HEAD" })
      .then(() => null, (e) => e as Problem);
    expect(fast?.message).toContain("feed_every '30s' is shorter than 1m");
  });

  test("a thread the lead may not read is left out of its feed", async () => {
    const lt = await project("fd");
    const hidden = await tagged("fd", "vault");
    await leadFeeds(env.ctx);
    expect(await digests(lt)).toEqual([]); // nothing it may read happened
    const seen = await tagged("fd");
    await leadFeeds(env.ctx);
    const [d] = await digests(lt);
    expect(d!.body).toContain(seen);
    expect(d!.body).not.toContain(hidden);
    await park();
  });

  test("a lead's feed has new posts in its child projects' lead threads and in lead threads it messaged, by ID only", async () => {
    const top = await project("top");
    const child = await project("kid", { lead: "codex", parent: "top" });
    const other = await project("peer", { lead: "codex" });
    const unrelated = await project("far", { lead: "codex" });
    // The top lead messages the peer project's lead from one of its wakes.
    await w.reply(env.ctx, ada, top, "Ask peer how it is going.");
    const wake = await leadOffer();
    await activate("claude", wake!.claim_id);
    const asked = await leadMessage("claude", wake!.claim_id, "peer", "How is it going?");
    expect((await env.sql<{ claim_id: string | null }[]>`select claim_id from messages where id = ${asked}`)[0]!.claim_id).toBe(wake!.claim_id);
    await w.report(env.ctx, id("claude"), wake!.claim_id, { outcome: "idle" });
    for (const p of ["top", "kid", "peer", "far"]) await due(p);
    // Codex answers with its own session, outside any wake of its own.
    const answer = async (thread: string, text: string) => ({ id: (await ok(asLead("codex", null, "POST", `/v1/threads/${thread}/messages`, { body: text })))["id"] as string });
    const fromKid = await answer(child, "Kid: blocked on the schema.");
    const fromPeer = await answer(other, "Peer: fine.");
    const fromFar = await answer(unrelated, "Far: unrelated.");
    await leadFeeds(env.ctx);
    const [d, ...more] = await digests(top);
    expect(more).toEqual([]);
    expect(d!.body).toContain("**Lead threads**");
    expect(d!.body).toContain(`\`${child}\`: new posts \`${fromKid.id}\``);
    expect(d!.body).toContain(`\`${other}\`: new posts \`${fromPeer.id}\``);
    expect(d!.body).not.toContain(unrelated);
    expect(d!.body).not.toContain(fromFar.id);
    for (const text of ["blocked on the schema", "fine", "How is it going"]) expect(d!.body).not.toContain(text);
    // The lead's own posts in those threads are not news to it.
    expect(d!.body).not.toContain((await env.sql<{ id: string }[]>`select id from messages where thread_id = ${other} and author_id = ${id("claude")}`)[0]!.id);
    // Digests in a child's lead thread are the server's, not posts: they never reach the parent.
    await due("top");
    await due("kid");
    await tagged("kid");
    await leadFeeds(env.ctx);
    expect((await digests(child)).length).toBeGreaterThan(0);
    expect((await digests(top)).length).toBe(1);
    expect((await leadOffer())?.thread.id).toBe(top);
  });

  test("a digest wakes the lead only through admission: posted while its channel is paused, the wake waits", async () => {
    const lt = await project("fe");
    await apply({ "channels/leads/channel.yaml": `${LEADS}ops:\n  paused: true\n` });
    try {
      await tagged("fe");
      await leadFeeds(env.ctx);
      expect((await digests(lt)).length).toBe(1);
      expect(await leadOffer()).toBeNull();
    } finally {
      await apply({ "channels/leads/channel.yaml": LEADS });
    }
    const o = await leadOffer();
    expect(o?.thread.id).toBe(lt);
    expect(o!.continuation!.prompt).toContain("## Feed");
    await w.claim(env.ctx, { memberId: id("claude"), sessionKind: "claim", claimId: o!.claim_id }, lt);
    // A digest posted during a live wake reaches it as a follow-up.
    await due("fe");
    const th = await tagged("fe");
    await leadFeeds(env.ctx);
    const hb = await w.heartbeat(env.ctx, id("claude"), [{ claim_id: o!.claim_id }]);
    expect(hb.claims[0]!.follow_ups).toEqual([expect.objectContaining({ author: "system", body: expect.stringContaining(th) })]);
    await w.report(env.ctx, id("claude"), o!.claim_id, { outcome: "idle" });
  });

  test("a person who leads gets digests in the thread, and nothing runs", async () => {
    const lt = await project("fp", { lead: "bob" });
    await tagged("fp");
    await leadFeeds(env.ctx);
    expect((await digests(lt)).length).toBe(1);
    const [f] = await env.sql`select 1 from follows where member_id = ${id("bob")} and thread_id = ${lt}`;
    expect(f).toBeDefined();
  });

  test("a retired project gets no digest", async () => {
    const lt = await project("fr");
    await tagged("fr");
    await content.deleteDoc(env.ctx, ada, "projects/fr/project.yaml");
    await leadFeeds(env.ctx);
    expect(await digests(lt)).toEqual([]);
  });
});

/** A transaction on its own connection that holds a row lock until released (as a concurrent writer would). */
async function hold(lock: (r: Awaited<ReturnType<typeof env.sql.reserve>>) => Promise<unknown>) {
  const r = await env.sql.reserve();
  await r`begin`;
  await lock(r);
  return {
    r,
    release: async () => {
      await r`commit`;
      r.release();
    },
  };
}

/** Wait until some backend of this database waits on a lock. */
async function blocked() {
  for (let i = 0; i < 100; i++) {
    const [b] = await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
    if (b!.n > 0) return;
    await Bun.sleep(10);
  }
  throw new Error("nothing blocked");
}

const feedRow = (slug: string) => (r: Awaited<ReturnType<typeof env.sql.reserve>>) =>
  r`select 1 from lead_feeds where project_id = (select id from projects where slug = ${slug}) for update`;

/** Take a lead's pending wake: its claim actor and offer. */
async function wakeUp(agent = "claude") {
  const o = await leadOffer(agent);
  if (!o) throw new Error("no lead offer");
  const actor: Actor = { memberId: id(agent), sessionKind: "claim", claimId: o.claim_id };
  await w.claim(env.ctx, actor, o.thread.id);
  return { o, actor };
}
const idle = (agent: string, o: { claim_id: string }) => w.report(env.ctx, id(agent), o.claim_id, { outcome: "idle" });

describe("the feed under concurrent writes (S1, S3)", () => {
  test("a project write that hands the lead to a member and moves the thread to an open channel, while the feed waits: the old lead's rights are not used", async () => {
    // Ada, an admin, leads from the restricted vault, where she may read what is tagged there.
    const lt = await project("s1f", { lead: "ada", channel: "vault" });
    const hidden = await tagged("s1f", "vault");
    const open = await tagged("s1f");
    const h = await hold(feedRow("s1f"));
    const run = leadFeeds(env.ctx);
    await blocked();
    // Bob takes the lead, and the thread moves to the open leads channel; the write does not wait for the feed.
    await content.writeDoc(env.ctx, ada, { path: "projects/s1f/project.yaml", text: yamlOf("s1f", "bob", { channel: "leads" }), base_rev: "HEAD" });
    await h.release();
    await run;
    expect((await env.sql<{ channel_id: string }[]>`select channel_id from threads where id = ${lt}`)[0]!.channel_id).toBe("ch_leads");
    const ds = await digests(lt);
    expect(ds.length).toBe(1);
    expect(ds[0]!.body).toContain(open);
    for (const d of ds) expect(d.body).not.toContain(hidden);
  });

  test("the reverse order: the feed waits for a write that holds the project row, then reads the lead and channel it committed", async () => {
    const lt = await project("s1r", { lead: "ada", channel: "vault" });
    const hidden = await tagged("s1r", "vault");
    const open = await tagged("s1r");
    const h = await hold((r) => r`select 1 from projects where slug = 's1r' for update`);
    const run = leadFeeds(env.ctx);
    await blocked();
    await h.r`update projects set lead_id = ${id("bob")} where slug = 's1r'`;
    await h.r`update threads set channel_id = 'ch_leads' where id = ${lt}`;
    await h.release();
    await run;
    const ds = await digests(lt);
    expect(ds.length).toBe(1);
    expect(ds[0]!.body).toContain(open);
    expect(ds[0]!.body).not.toContain(hidden);
  });

  test("a digest that commits after a wake's offer was built, though stamped before it, reaches that wake as a follow-up and stays pending until acknowledged", async () => {
    const lt = await project("s3");
    const th = await tagged("s3");
    const h = await hold(feedRow("s3"));
    // The collector's transaction starts now: its digest's created_at is earlier than the offer below.
    const run = leadFeeds(env.ctx);
    await blocked();
    await w.reply(env.ctx, ada, lt, "Wake for this.");
    const { o, actor } = await wakeUp();
    expect(o.continuation!.prompt).not.toContain(th);
    await h.release();
    await run;
    const [d] = await digests(lt);
    const [order] = await env.sql<{ before: boolean }[]>`select m.created_at < c.created_at before from messages m, claims c where m.id = ${d!.id} and c.id = ${o.claim_id}`;
    expect(order!.before).toBe(true);
    // Delivered as a follow-up, however early its timestamp.
    const hb = await w.heartbeat(env.ctx, id("claude"), [{ claim_id: o.claim_id }]);
    expect(hb.claims[0]!.follow_ups.map((f) => f.id)).toEqual([d!.id]);
    // Not acknowledged when the wake goes idle: still news, and the next wake is given it.
    await idle("claude", o);
    const again = await wakeUp();
    expect(again.o.continuation!.prompt).toContain(th);
    expect((await w.heartbeat(env.ctx, id("claude"), [{ claim_id: again.o.claim_id }])).claims[0]!.follow_ups).toEqual([]);
    await idle("claude", again.o);
    expect(await leadOffer()).toBeNull();
    void actor;
  });

  test("a follow-up the host acknowledged is seen", async () => {
    const lt = await project("s3b");
    await w.reply(env.ctx, ada, lt, "First.");
    const { o } = await wakeUp();
    const later = await w.reply(env.ctx, ada, lt, "Second.");
    expect((await w.heartbeat(env.ctx, id("claude"), [{ claim_id: o.claim_id }])).claims[0]!.follow_ups.map((f) => f.id)).toEqual([later.id]);
    expect((await w.heartbeat(env.ctx, id("claude"), [{ claim_id: o.claim_id, ack_message_id: later.id }])).claims[0]!.follow_ups).toEqual([]);
    await idle("claude", o);
    expect(await leadOffer()).toBeNull();
  });
});

describe("digests never crowd the members' posts out (F1)", () => {
  /** `n` digests, each about one new tagged thread (or `per` of them); returns the threads. */
  async function feedMany(slug: string, n: number, per = 1) {
    const ths: string[] = [];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < per; j++) ths.push(await tagged(slug));
      await due(slug);
      await leadFeeds(env.ctx);
    }
    return ths;
  }

  test("after a pause, a member's post and more digests than the window: every digest's thread reaches the continuation, folded, the post too, and nothing wakes again", async () => {
    const lt = await project("fz");
    await apply({ "channels/leads/channel.yaml": `${LEADS}ops:\n  paused: true\n` });
    let ths: string[];
    try {
      await w.reply(env.ctx, ada, lt, "MEMBER-POST before the digests.");
      ths = await feedMany("fz", 12);
      expect((await digests(lt)).length).toBe(12);
      expect(await leadOffer()).toBeNull();
    } finally {
      await apply({ "channels/leads/channel.yaml": LEADS });
    }
    const { o } = await wakeUp();
    const c = o.continuation!.prompt;
    expect(c).toContain("MEMBER-POST before the digests.");
    expect(c).toContain("## Feed\n12 feed digests you have not seen, folded: 12 tagged threads");
    for (const th of ths) expect(c).toContain(`\`${th}\`: created (ready)`);
    // The fresh prompt, had the conversation been lost, has them all too.
    expect(o.prompt).toContain("MEMBER-POST before the digests.");
    for (const th of ths) expect(o.prompt).toContain(th);
    await idle("claude", o);
    expect(await leadOffer()).toBeNull();
  });

  test("a new lead after a lead: change gets the members' post and the digests it never saw, folded into one block", async () => {
    const lt = await project("fy");
    await w.reply(env.ctx, ada, lt, "MEMBER-POST for whoever leads.");
    await park();
    const ths = await feedMany("fy", 12);
    await park();
    // Codex's other lead threads have their own news from earlier tests: let it go through it first.
    for (let o = await leadOffer("codex"); o; o = await leadOffer("codex")) {
      await w.claim(env.ctx, { memberId: id("codex"), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
      await idle("codex", o);
    }
    await content.writeDoc(env.ctx, ada, { path: "projects/fy/project.yaml", text: yamlOf("fy", "codex"), base_rev: "HEAD" });
    const { o } = await wakeUp("codex");
    expect(o.continuation).toBeUndefined();
    expect(o.prompt).toContain("MEMBER-POST for whoever leads.");
    expect(o.prompt.match(/## Feed/g)?.length).toBe(1);
    for (const th of ths) expect(o.prompt).toContain(th);
    // Digests are not posts: they are not in the thread's window.
    expect(o.prompt).not.toContain("**@system:**");
    await idle("codex", o);
    expect(await leadOffer("codex")).toBeNull();
  });

  test("digests far past the posts' 6144-byte clip: the post stays whole, the fold lists the latest 40 threads and counts the rest", async () => {
    const lt = await project("fx");
    await w.reply(env.ctx, ada, lt, "MEMBER-POST that must stay.");
    const ths = await feedMany("fx", 8, 15);
    expect((await digests(lt)).reduce((n, d) => n + d.body.length, 0)).toBeGreaterThan(6144);
    const { o } = await wakeUp();
    const c = o.continuation!.prompt;
    expect(c).toContain("**@ada:** MEMBER-POST that must stay.");
    expect(c).not.toContain("earlier text truncated");
    expect(c).toContain("8 feed digests you have not seen, folded: 120 tagged threads");
    for (const th of ths.slice(80)) expect(c).toContain(th);
    for (const th of ths.slice(0, 80)) expect(c).not.toContain(th);
    expect(c).toContain(`- and 80 more threads, not listed here: each digest in \`mue thread ${lt}\` lists up to 40 tagged threads and 40 lead threads, and counts the rest`);
    await idle("claude", o);
    expect(await leadOffer()).toBeNull();
  });

  test("85 threads in one digest: the fold's pointer says what the digest lists, and the threads in neither are not claimed listed", async () => {
    const lt = await project("fw");
    const ths = await feedMany("fw", 1, 85);
    const [d] = await digests(lt);
    // The digest lists the first 40 and counts the rest; the fold lists the latest 40.
    for (const th of ths.slice(0, 40)) expect(d!.body).toContain(th);
    for (const th of ths.slice(40)) expect(d!.body).not.toContain(th);
    expect(d!.body).toContain("- and 45 more threads");
    const { o } = await wakeUp();
    const c = o.continuation!.prompt;
    for (const th of ths.slice(45)) expect(c).toContain(th);
    // ths[40..44] are in neither: the pointer does not claim the digests list them.
    for (const th of ths.slice(40, 45)) expect(c).not.toContain(th);
    expect(c).not.toContain("list them");
    expect(c).toContain(`- and 45 more threads, not listed here: each digest in \`mue thread ${lt}\` lists up to 40 tagged threads and 40 lead threads, and counts the rest`);
    await idle("claude", o);
    expect(await leadOffer()).toBeNull();
  });

  test("more than 40 tagged threads and a child lead's post: the child's lead thread stays in the fold (N2)", async () => {
    const lt = await project("fv");
    const kid = await project("fvkid", { lead: "codex", parent: "fv" });
    const ths: string[] = [];
    for (let i = 0; i < 41; i++) ths.push(await tagged("fv"));
    const report = await w.reply(env.ctx, ada, kid, "For the kid.");
    await due("fv");
    await leadFeeds(env.ctx);
    const { o } = await wakeUp();
    expect(o.thread.id).toBe(lt);
    const c = o.continuation!.prompt;
    expect(c).toContain(`\`${kid}\`: new posts \`${report.id}\``);
    expect(c).toContain("- and 2 more threads, not listed here");
    await idle("claude", o);
    expect(await leadOffer()).toBeNull();
  });
});

describe("one agent leading a parent and its child (F2), its posts made as production makes them", () => {
  /** Take this agent's pending wake as its wrapper does: activate it; the run then acts with the agent's own session. */
  const wake = async (agent = "claude") => {
    const o = await leadOffer(agent);
    if (!o) throw new Error("no lead offer");
    expect(o.claim_token).toBeNull();
    await activate(agent, o.claim_id);
    return o;
  };

  test("the child wake's report reaches the parent's feed; the parent wake's own message does not", async () => {
    const top = await project("f2top");
    const kid = await project("f2kid", { parent: "f2top" });
    // The child's wake reports in its own lead thread.
    await w.reply(env.ctx, ada, kid, "Kid, report.");
    const k = await wake();
    expect(k.thread.id).toBe(kid);
    const report = await leadReply("claude", k.claim_id, kid, "Kid: blocked on the schema.");
    await idle("claude", k);
    // The parent's wake messages the child's lead.
    await w.reply(env.ctx, ada, top, "Top, ask the kid.");
    const t = await wake();
    expect(t.thread.id).toBe(top);
    const fromTop = await leadMessage("claude", t.claim_id, "f2kid", "From top: how is it going?");
    expect((await env.sql<{ claim_id: string | null }[]>`select claim_id from messages where id = ${fromTop}`)[0]!.claim_id).toBe(t.claim_id);
    await due("f2top");
    await leadFeeds(env.ctx);
    const ds = await digests(top);
    expect(ds.length).toBe(1);
    expect(ds[0]!.body).toContain(`\`${kid}\`: new posts `);
    expect(ds[0]!.body).toContain(report);
    expect(ds[0]!.body).not.toContain(fromTop);
    await idle("claude", t);
  });

  test("the parent wake's message wakes the child and reaches its continuation and follow-ups; the child wake's own post wakes nothing (N1)", async () => {
    // Claude's other lead threads may have news from earlier tests: let it go through them first.
    for (let o = await leadOffer(); o; o = await leadOffer()) {
      await activate("claude", o.claim_id);
      await idle("claude", o);
    }
    const top = await project("n1top");
    const kid = await project("n1kid", { parent: "n1top" });
    expect(await leadOffer()).toBeNull();
    // The parent's wake messages the child's lead.
    await w.reply(env.ctx, ada, top, "Top, tell the kid.");
    const t = await wake();
    expect(t.thread.id).toBe(top);
    await leadMessage("claude", t.claim_id, "n1kid", "FROM-TOP: switch to plan B.");
    await idle("claude", t);
    // It wakes the child, whose continuation has it.
    const k = await wake();
    expect(k.thread.id).toBe(kid);
    expect(k.continuation!.prompt).toContain("FROM-TOP: switch to plan B.");
    // While the child's wake runs, a second parent wake's message reaches it as a follow-up.
    await w.reply(env.ctx, ada, top, "Top, again.");
    const t2 = await wake();
    expect(t2.thread.id).toBe(top);
    const again = await leadMessage("claude", t2.claim_id, "n1kid", "FROM-TOP: and hurry.");
    await idle("claude", t2);
    // The child wake's own post in its own thread is not one of its follow-ups.
    await leadReply("claude", k.claim_id, kid, "KID: on it.");
    const hb = await w.heartbeat(env.ctx, id("claude"), [{ claim_id: k.claim_id }]);
    expect(hb.claims[0]!.follow_ups.map((f) => f.id)).toEqual([again]);
    await w.heartbeat(env.ctx, id("claude"), [{ claim_id: k.claim_id, ack_message_id: again }]);
    await idle("claude", k);
    // Nothing is left: the child's own post never wakes it (no self-wake loop), and the parent has no feed run yet.
    expect(await leadOffer()).toBeNull();
    // Its agent posting outside any wake (no Mue-Lead-Wake) is its own too.
    await ok(asLead("claude", null, "POST", `/v1/threads/${kid}/messages`, { body: "KID, by hand." }));
    expect(await leadOffer()).toBeNull();
  });

  test("Mue-Lead-Wake is checked: only this agent's lead wake; one that ended stands for its thread's live wake, or says stop", async () => {
    const lt = await project("wakeid");
    // Claude's other lead threads may have news (digests): let it go through them first.
    for (let o = await leadOffer(); o; o = await leadOffer()) {
      await activate("claude", o.claim_id);
      await idle("claude", o);
    }
    await w.reply(env.ctx, ada, lt, "First.");
    const first = await wake();
    expect(first.thread.id).toBe(lt);
    // Codex may not claim Claude's wake, nor anyone name a claim that is not a lead's.
    expect(await asLead("codex", first.claim_id, "POST", `/v1/threads/${lt}/messages`, { body: "x" })).toMatchObject({ status: 403 });
    expect(await asLead("claude", "cl_nope", "POST", `/v1/threads/${lt}/messages`, { body: "x" })).toMatchObject({ status: 403 });
    await idle("claude", first);
    // A wake that ended, with no live one on its thread: the run must stop, and nothing is posted.
    const ended = await asLead("claude", first.claim_id, "POST", `/v1/threads/${lt}/messages`, { body: "late" });
    expect(ended).toMatchObject({ status: 409, json: { code: "claim_superseded" } });
    // The next wake's run kept the last ID in its shell: it acts in its thread's live wake.
    await w.reply(env.ctx, ada, lt, "Second.");
    const second = await wake();
    expect(second.thread.id).toBe(lt);
    const m = await leadReply("claude", first.claim_id, lt, "Kept the old ID.");
    expect((await env.sql<{ claim_id: string | null }[]>`select claim_id from messages where id = ${m}`)[0]!.claim_id).toBe(second.claim_id);
    await idle("claude", second);
    expect(await leadOffer()).toBeNull();
  });
});

describe("renderDigest", () => {
  const ev = (o: Partial<Parameters<typeof renderDigest>[0][number]>) => ({ kind: "thread.state", thread_id: "th_a", from_state: null, to_state: null, exit: null, claim_id: null, payload: null, lead: false, ...o });

  test("renders IDs and enums only, per thread in order, and drops anything else", () => {
    const body = renderDigest([
      ev({ kind: "thread.created", to_state: "ready" }),
      ev({ kind: "claim.activated", claim_id: "cl_1" }),
      ev({ kind: "thread.exit", exit: "pr_open" }),
      ev({ kind: "thread.state", from_state: "claimed", to_state: "settled" }),
      ev({ kind: "run.summarized", claim_id: "cl_1" }),
      ev({ kind: "thread.state", thread_id: "th_b", from_state: "ready", to_state: "a state with spaces" }),
      ev({ kind: "thread.run", thread_id: "th_b", payload: { mode: "now; rm -rf /" } }),
      ev({ kind: "message.posted", thread_id: "th_l", payload: { message_id: "ms_1" }, lead: true }),
    ], null);
    expect(body).toBe([
      "**Feed**: 6 events on 2 tagged threads, new posts in 1 lead thread.",
      "- `th_a`: created (ready) · claimed (cl_1) · exit `pr_open` · claimed → settled · run summary (cl_1)",
      "- `th_b`: staged",
      "",
      "**Lead threads**",
      "- `th_l`: new posts `ms_1`",
      "",
      "Read one with `mue thread <id>`.",
    ].join("\n"));
  });
});

describe("several parents and followers (ADR 0025)", () => {
  /** Look at the feeds until `lt` has `n` digests: a transaction open anywhere in the cluster holds one back. */
  const feedUntil = async (lt: string, n: number) => {
    const until = Date.now() + 4000;
    do await leadFeeds(env.ctx); while ((await digests(lt)).length < n && Date.now() < until);
    return digests(lt);
  };

  test("a child of two parents reaches both parents' feeds", async () => {
    // People lead here: no wake to park, and a person's lead thread gets its digests all the same.
    const a = await project("twa", { lead: "ada" });
    const b = await project("twb", { lead: "ada" });
    const kid = await project("twkid", { lead: "bob", parent: "[twa, twb]" });
    for (const p of ["twa", "twb", "twkid"]) await due(p);
    const posted = (await w.reply(env.ctx, { memberId: id("bob"), sessionKind: "cli" }, kid, "Kid: done with the schema.")).id;
    for (const lt of [a, b]) {
      const [d, ...more] = await feedUntil(lt, 1);
      expect(more).toEqual([]);
      expect(d!.body).toContain(`\`${kid}\`: new posts \`${posted}\``);
      expect(d!.body).not.toContain("schema");
    }
  });

  test("an instance's follow and unfollow appear in the department's next digest, by thread ID alone", async () => {
    const dept = await project("fdept", { lead: "ada" });
    await content.writeDoc(env.ctx, ada, { path: "projects/fkind/project.yaml", text: "title: Kind\ngoal: Assist.\nlead: codex\ndepartments: [fdept]\n" });
    await content.editProject(env.ctx, ada, "fkind", { set: {}, kind: true });
    const inst = await content.createProject(env.ctx, ada, { kind: "fkind", goal: "Ada's assistant." });
    await due("fdept");
    await content.followDepartment(env.ctx, ada, inst.slug, "fdept", true);
    const [d, ...more] = await feedUntil(dept, 1);
    expect(more).toEqual([]);
    expect(d!.body).toContain("1 follower change");
    expect(d!.body).toContain(`**Followers**\n- \`${inst.lead_thread}\` follows this project\n`);
    await due("fdept");
    await content.followDepartment(env.ctx, ada, inst.slug, "fdept", false);
    expect((await feedUntil(dept, 2)).at(-1)!.body).toContain(`- \`${inst.lead_thread}\` no longer follows this project`);
    // A lead's wake gets them folded with its other digests.
    const [stored] = await env.sql<{ events: FeedEvent[] }[]>`select events from lead_digests where message_id = ${d!.id}`;
    expect(foldDigests(stored!.events, 1, dept)).toContain(`**Followers**\n- \`${inst.lead_thread}\` follows this project`);
  });

  test("a reader of the department's lead channel who may not read the instance never sees its slug", async () => {
    const tags = env.snap.files["taxonomy/tags.yaml"] ?? "";
    await apply({
      "channels/private/channel.yaml": "schema: 1\nid: ch_fprivate\ntitle: Private\naccess:\n  grants:\n    read: [member:ada, kind:agent]\n    post: [member:ada, kind:agent]\n",
      "taxonomy/tags.yaml": `${/^paths:/m.test(tags) ? tags.trimEnd() : `${tags.trimEnd()}\npaths:`}\n  "workspace:projects/fire-dan/": { grants: { read: [member:ada, kind:agent] } }\n  "workspace:projects/pkind/": { grants: { read: [member:ada, kind:agent] } }\n`,
    });
    const dept = await project("pdept", { lead: "ada" });
    await content.writeDoc(env.ctx, ada, { path: "projects/pkind/project.yaml", text: "title: Kind\ngoal: Assist.\nlead: codex\nlead_channel: private\ndepartments: [pdept]\n" });
    await content.editProject(env.ctx, ada, "pkind", { set: {}, kind: true });
    const inst = await content.createProject(env.ctx, ada, { kind: "pkind", slug: "fire-dan", goal: "Quietly." });
    await due("pdept");
    await content.followDepartment(env.ctx, ada, "fire-dan", "pdept", true);
    expect(await feedUntil(dept, 1)).toHaveLength(1);
    const bob: Actor = { memberId: id("bob"), sessionKind: "cli" };
    await expect(content.getProject(env.ctx, bob, "fire-dan")).rejects.toMatchObject({ code: "not_found" });
    const seen = JSON.stringify(await threadDetail(env.ctx, bob, dept));
    expect(seen).toContain(`\`${inst.lead_thread}\` follows this project`);
    expect(seen).not.toContain("fire-dan");
    // Nor does what is stored for its lead's wake.
    expect(JSON.stringify(await env.sql`select events from lead_digests where message_id in (select id from messages where thread_id = ${dept})`)).not.toContain("fire-dan");
  });
});
