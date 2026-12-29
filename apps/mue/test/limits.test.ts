// Usage limits: a limited thread stays with its host until the hold lifts, and a host coming out of
// a hold takes one claim on that provider until a run gets through.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { clearHolds } from "../src/server/holds.ts";
import { why } from "../src/server/ops.ts";
import { members } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const agentId = (handle: string) => env.snap.byHandle.get(handle)!;

async function capacity(handle: string, n: number) {
  await env.sql`insert into hosts (member_id, adverts) values (${agentId(handle)}, ${env.sql.json({
    workspaces: ["monorepo"], capacity: n,
    runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }, { provider: "codex", model: "gpt-6.1-sol", efforts: ["high", "medium", "low"] }],
  } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
}

async function take(handle: string): Promise<{ offer: w.Offer; actor: Actor }> {
  const offer = await w.offer(env.ctx, agentId(handle));
  if (!offer) throw new Error(`no offer for ${handle}`);
  const actor: Actor = { memberId: agentId(handle), sessionKind: "claim", claimId: offer.claim_id };
  await w.claim(env.ctx, actor, offer.thread.id);
  return { offer, actor };
}

const hold = async (handle: string) =>
  (await env.sql<{ until: Date }[]>`select until from provider_holds where host_id = ${agentId(handle)} and provider = 'claudeAgent'`)[0] ?? null;

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  // Both agents work dev/implement, so another host is free to take a limited thread.
  const file = "channels/dev/implement/channel.yaml";
  const d = await createDraft(env.ctx, ada.memberId, { [file]: (await active(env.ctx)).files[file]!.replace("work: [member:claude]", "work: [member:claude, member:codex]") }, "test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
});
beforeEach(async () => {
  // A failed test must not leave live claims behind to eat the next test's capacity.
  await env.sql`update claims set status = 'ended', end_reason = 'cancelled', slot = null where status <> 'ended'`;
  await env.sql`update channel_slots set claim_id = null`;
  await env.sql`update threads set state = 'cancelled', claim_id = null where state in ('ready', 'claimed')`;
  await env.sql`delete from provider_holds`;
  await capacity("claude", 2);
  await capacity("codex", 2);
});
afterAll(() => env.close());

// A wrapper whose provider cannot sign in (an expired login) holds that provider like a usage limit, but the thread is
// the wrapper's victim: it goes back to ready for any other wrapper, unpinned, and the run never counts as unfinished.
describe("sign-in failures", () => {
  const EXPIRED = "Failed to authenticate: this login reached its time limit and cannot be renewed.";
  const state = async (id: string) => (await env.sql<{ state: string; resume_host_id: string | null; affinity_until: Date | null }[]>`
    select state, resume_host_id, affinity_until from threads where id = ${id}`)[0]!;

  test("an auth_hold holds the provider on that host only and hands the thread, unpinned, to another host at once", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "expired login", body: "" });
    const { offer } = await take("claude");
    expect(offer.thread.id).toBe(th.id);
    const until = new Date(Date.now() + 30 * 60_000);
    await w.report(env.ctx, agentId("claude"), offer.claim_id, { outcome: "auth_hold", until: until.toISOString(), error: EXPIRED });

    expect((await hold("claude"))!.until.getTime()).toBe(until.getTime());
    const [c] = await env.sql<{ end_reason: string }[]>`select end_reason from claims where id = ${offer.claim_id}`;
    expect(c!.end_reason).toBe("auth_failed");
    expect(await state(th.id)).toEqual({ state: "ready", resume_host_id: null, affinity_until: null });
    const [m] = await env.sql<{ body: string }[]>`select body from messages where thread_id = ${th.id} and kind = 'event' order by created_at desc limit 1`;
    expect(m!.body).toContain("claudeAgent could not sign in on its wrapper");
    expect(m!.body).toContain("login reached its time limit");

    // why: claude is held for a sign-in failure, codex can take it.
    const r = await why(env.ctx, ada, th.id);
    expect(r.candidates).toContain("@codex");
    expect(r.reasons).toContain(`@claude's claudeAgent could not sign in: held there until ${until.toISOString()} (sign it in again on that machine)`);

    // claude gets nothing on its held provider; codex takes the thread now.
    expect(await w.offer(env.ctx, agentId("claude"))).toBeNull();
    const o = await w.offer(env.ctx, agentId("codex"));
    expect(o?.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("codex"), o!.claim_id, { outcome: "host_terminating" });
  });

  test("an auth_hold drops the pins of ready threads on that provider to that host", async () => {
    const pinned = await w.postRoot(env.ctx, ada, "dev/implement", { title: "pinned to claude", body: "" });
    await env.sql`update threads set resume_host_id = ${agentId("claude")}, affinity_until = now() + interval '1 day' where id = ${pinned.id}`;
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "expired login 2", body: "" });
    // The pinned thread would go to claude first: take both, end the pinned one's claim, then fail the other on sign-in.
    const first = await take("claude");
    expect(first.offer.thread.id).toBe(pinned.id);
    await w.report(env.ctx, agentId("claude"), first.offer.claim_id, { outcome: "host_terminating" });
    await env.sql`update threads set resume_host_id = ${agentId("claude")}, affinity_until = now() + interval '1 day' where id = ${pinned.id}`;
    const second = await w.offer(env.ctx, agentId("claude"), th.id);
    expect(second?.thread.id).toBe(th.id);
    await w.claim(env.ctx, { memberId: agentId("claude"), sessionKind: "claim", claimId: second!.claim_id }, th.id);
    await w.report(env.ctx, agentId("claude"), second!.claim_id, { outcome: "auth_hold", error: EXPIRED });
    expect(await state(pinned.id)).toEqual({ state: "ready", resume_host_id: null, affinity_until: null });
    const o = await w.offer(env.ctx, agentId("codex"), pinned.id);
    expect(o?.thread.id).toBe(pinned.id);
    await w.report(env.ctx, agentId("codex"), o!.claim_id, { outcome: "host_terminating" });
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("sign-in failures never count toward the unfinished-run hold, nor break a run of real failures", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "victim", body: "" });
    const run = async (outcome: string) => {
      await env.sql`delete from provider_holds`;
      const o = await w.offer(env.ctx, agentId("claude"), th.id);
      expect(o?.thread.id).toBe(th.id);
      await w.report(env.ctx, agentId("claude"), o!.claim_id, { outcome, ...(outcome === "auth_hold" ? { error: EXPIRED } : {}) });
    };
    for (let i = 0; i < 4; i++) await run("auth_hold");
    expect((await state(th.id)).state).toBe("ready");
    // Two real failures, a sign-in failure between them, and a third: three in a row hold it (ADR 0010).
    await run("run_failed");
    await run("auth_hold");
    await run("run_failed");
    expect((await state(th.id)).state).toBe("ready");
    await run("run_failed");
    expect((await state(th.id)).state).toBe("waiting");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  test("a sign-in failure probe renews the hold; why says it is probing after a sign-in failure", async () => {
    await env.sql`insert into provider_holds (host_id, provider, until) values (${agentId("claude")}, 'claudeAgent', now() - interval '1 second')`;
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "probe", body: "" });
    const first = await take("claude");
    await w.report(env.ctx, agentId("claude"), first.offer.claim_id, { outcome: "auth_hold", error: EXPIRED });
    expect((await hold("claude"))!.until.getTime()).toBeGreaterThan(Date.now());
    // Lifted again, with a probe live: why names the sign-in failure.
    await env.sql`update provider_holds set until = now() - interval '1 second'`;
    const probe = await take("claude");
    const other = await w.postRoot(env.ctx, ada, "dev/implement", { title: "waits for the probe", body: "" });
    expect((await why(env.ctx, ada, other.id)).reasons).toContain("@claude is probing claudeAgent after a sign-in failure: one run at a time there until one gets through");
    await w.report(env.ctx, agentId("claude"), probe.offer.claim_id, { outcome: "host_terminating" });
    for (const id of [th.id, other.id, probe.offer.thread.id]) await w.threadVerb(env.ctx, ada, id, "cancel").catch(() => {});
  });

  test("an auth_hold tells the admins once per hold: a renewal while the notice is open posts none, the notice closes when a run gets through, and a later hold posts again", async () => {
    await env.sql`update questions set answered_at = now() where answered_at is null and pattern = 'fyi' and thread_id is null`;
    const notices = () => env.sql<{ id: string; to_kind: string; to_id: string; body: string }[]>`
      select id, to_kind, to_id, body from questions where pattern = 'fyi' and thread_id is null and answered_at is null and body like '%could not sign in%'`;
    const fail = async (title: string) => {
      const th = await w.postRoot(env.ctx, ada, "dev/implement", { title, body: "" });
      const o = await w.offer(env.ctx, agentId("claude"), th.id);
      expect(o?.thread.id).toBe(th.id);
      await w.report(env.ctx, agentId("claude"), o!.claim_id, { outcome: "auth_hold", error: EXPIRED });
      await w.threadVerb(env.ctx, ada, th.id, "cancel");
    };
    const events = (kind: string) => env.sql<{ thread_id: string | null; channel_id: string | null; actor_id: string | null; payload: Record<string, unknown> }[]>`
      select thread_id, channel_id, actor_id, payload from events where kind = ${kind} and (payload->>'detector' = 'auth_hold' or kind = 'ask.closed') order by id`;
    const firedBefore = (await events("detector.fired")).length;
    await fail("first");
    // Needs me refreshes on it, wherever the thread is; the error text stays in the notice.
    const fired = (await events("detector.fired")).slice(firedBefore);
    expect(fired).toEqual([{ thread_id: null, channel_id: null, actor_id: null, payload: { detector: "auth_hold", subject: `${agentId("claude")}:claudeAgent` } }]);
    const [first, ...more] = await notices();
    expect(more).toEqual([]);
    expect(first).toMatchObject({ to_kind: "role", to_id: "admin" });
    expect(first!.body).toContain("@claude's wrapper could not sign in to claudeAgent: sign in again on that machine");
    expect(first!.body).toContain("for up to 30 minutes, even once you have signed in, then tries one");
    expect(first!.body).toContain("login reached its time limit");
    const [row] = await env.sql<{ reason: string; notice_id: string }[]>`select reason, notice_id from provider_holds where host_id = ${agentId("claude")}`;
    expect(row).toEqual({ reason: "auth", notice_id: first!.id });

    // The probe after the hold's time fails to sign in again: the hold renews, the open notice stands alone.
    await env.sql`update provider_holds set until = now() - interval '1 second'`;
    await fail("renewal");
    expect((await notices()).map((q) => q.id)).toEqual([first!.id]);

    // Signed in again: a probe gets through (its spend counts) and lifts the hold. The next sign-in failure is news.
    await env.sql`update provider_holds set until = now() - interval '1 second'`;
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "gets through", body: "" });
    const probe = await take("claude");
    expect(probe.offer.thread.id).toBe(th.id);
    await w.heartbeat(env.ctx, agentId("claude"), [{ claim_id: probe.offer.claim_id, usage_delta: 10, usage_seq: 1 }]);
    expect(await hold("claude")).toBeNull();
    // The notice closes with the hold, by no person, and Needs me refreshes.
    expect(await notices()).toHaveLength(0);
    const closed = async (id: string) => (await env.sql<{ answered_via: string; answered_by: string | null; answer: string | null }[]>`
      select answered_via, answered_by, answer from questions where id = ${id}`)[0];
    expect(await closed(first!.id)).toEqual({ answered_via: "closed", answered_by: null, answer: null });
    expect((await events("ask.closed")).filter((e) => e.payload["question_id"] === first!.id)).toEqual([{ thread_id: null, channel_id: null, actor_id: null, payload: { question_id: first!.id } }]);
    await w.report(env.ctx, agentId("claude"), probe.offer.claim_id, { outcome: "host_terminating" });
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
    await fail("later");
    const [later, ...others] = await notices();
    expect(others).toEqual([]);
    expect(later!.id).not.toBe(first!.id);

    // A probe that ends without counted spend lifts the hold as its claim ends: that closes the notice too.
    await env.sql`update provider_holds set until = now() - interval '1 second'`;
    const last = await w.postRoot(env.ctx, ada, "dev/implement", { title: "ends", body: "" });
    const ends = await take("claude");
    expect(ends.offer.thread.id).toBe(last.id);
    await w.report(env.ctx, agentId("claude"), ends.offer.claim_id, { outcome: "run_ended_without_exit" });
    expect(await hold("claude")).toBeNull();
    expect(await closed(later!.id)).toEqual({ answered_via: "closed", answered_by: null, answer: null });
    await w.threadVerb(env.ctx, ada, last.id, "cancel");
  });

  test("a usage limit after a sign-in closes the sign-in notice; a later sign-in failure posts exactly one", async () => {
    const open = () => env.sql<{ id: string }[]>`select id from questions where pattern = 'fyi' and answered_at is null and body like '%could not sign in%'`;
    const row = async () => (await env.sql<{ reason: string; notice_id: string | null }[]>`select reason, notice_id from provider_holds where host_id = ${agentId("claude")}`)[0];
    await env.sql`update questions set answered_at = now() where answered_at is null and pattern = 'fyi' and thread_id is null`;
    const end = async (outcome: "auth_hold" | "limit_hold") => {
      await env.sql`update provider_holds set until = now() - interval '1 second'`;
      const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: outcome, body: "" });
      const o = await w.offer(env.ctx, agentId("claude"), th.id);
      expect(o?.thread.id).toBe(th.id);
      await w.report(env.ctx, agentId("claude"), o!.claim_id, { outcome, ...(outcome === "auth_hold" ? { error: EXPIRED } : {}) });
      await w.threadVerb(env.ctx, ada, th.id, "cancel");
    };
    await end("auth_hold");
    const [first] = await open();
    expect(await row()).toEqual({ reason: "auth", notice_id: first!.id });
    // Signed in again, but the probe hits the usage limit: the hold stays, for another reason, and nobody has to sign in.
    await end("limit_hold");
    expect(await open()).toHaveLength(0);
    expect(await row()).toEqual({ reason: "limit", notice_id: null });
    const [closed] = await env.sql<{ answered_via: string }[]>`select answered_via from questions where id = ${first!.id}`;
    expect(closed).toEqual({ answered_via: "closed" });
    await end("auth_hold");
    const again = await open();
    expect(again).toHaveLength(1);
    expect(await row()).toEqual({ reason: "auth", notice_id: again[0]!.id });
  });

  test("an auth_hold notice goes to the wrapper agent's own manager when it has one, and a dismissed one is posted again on renewal", async () => {
    const file = "people/members/claude.yaml";
    const before = (await active(env.ctx)).files[file]!;
    const set = async (text: string) => {
      const d = await createDraft(env.ctx, ada.memberId, { [file]: text }, "test");
      await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    };
    await set(`${before.trimEnd()}\nmanager: ada\n`);
    try {
      const fail = async (title: string) => {
        const th = await w.postRoot(env.ctx, ada, "dev/implement", { title, body: "" });
        const o = await w.offer(env.ctx, agentId("claude"), th.id);
        await w.report(env.ctx, agentId("claude"), o!.claim_id, { outcome: "auth_hold", error: EXPIRED });
        await w.threadVerb(env.ctx, ada, th.id, "cancel");
      };
      const mine = () => env.sql<{ id: string }[]>`select id from questions where pattern = 'fyi' and to_kind = 'member' and to_id = ${ada.memberId} and answered_at is null and body like '%could not sign in%'`;
      await fail("managed");
      const [q] = await mine();
      expect(q).toBeDefined();
      // Dismissed while the login is still expired: the next renewal tells them again.
      await env.sql`update questions set answered_at = now(), answered_via = 'member' where id = ${q!.id}`;
      await env.sql`update provider_holds set until = now() - interval '1 second'`;
      await fail("still expired");
      const again = await mine();
      expect(again).toHaveLength(1);
      expect(again[0]!.id).not.toBe(q!.id);
    } finally {
      await set(before);
    }
  });

  test("an auth_hold on a lead's wake drops the pins of ready threads on that provider to that host", async () => {
    const pinned = await w.postRoot(env.ctx, ada, "dev/implement", { title: "pinned, lead case", body: "" });
    const other = await w.postRoot(env.ctx, ada, "dev/review", { title: "pinned, other provider", body: "" });
    await env.sql`update threads set resume_host_id = ${agentId("claude")}, affinity_until = now() + interval '1 day' where id in (${pinned.id}, ${other.id})`;
    // A lead wake's claim on claude, as the lead lane makes one (ADR 0009).
    const lead = await w.postRoot(env.ctx, ada, "dev/implement", { title: "the lead thread", body: "" });
    const claimId = `cl_leadauth${Date.now()}`;
    await env.sql`update threads set state = 'cancelled' where id = ${lead.id}`;
    await env.sql`insert into claims (id, thread_id, member_id, host_id, kind, status, channel_id, run_key)
                  select ${claimId}, id, ${agentId("claude")}, ${agentId("claude")}, 'lead', 'active', channel_id, run_key from threads where id = ${lead.id}`;
    await w.report(env.ctx, agentId("claude"), claimId, { outcome: "auth_hold", error: EXPIRED });
    const [c] = await env.sql<{ end_reason: string }[]>`select end_reason from claims where id = ${claimId}`;
    expect(c!.end_reason).toBe("auth_failed");
    expect(await state(pinned.id)).toEqual({ state: "ready", resume_host_id: null, affinity_until: null });
    const [review] = await env.sql<{ run_key: string; resume_host_id: string | null }[]>`select run_key, resume_host_id from threads where id = ${other.id}`;
    // dev/review runs on another provider: its pin there stands.
    expect(review!.run_key.split(":")[0]).not.toBe("claudeAgent");
    expect(review!.resume_host_id).toBe(agentId("claude"));
    for (const id of [pinned.id, other.id]) await w.threadVerb(env.ctx, ada, id, "cancel");
  });

  test("a usage limit's hold still reads as one in why", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "limit", body: "" });
    const { offer } = await take("claude");
    const until = new Date(Date.now() + 30 * 60_000);
    await w.report(env.ctx, agentId("claude"), offer.claim_id, { outcome: "limit_hold", until: until.toISOString() });
    await env.sql`update threads set resume_host_id = null, affinity_until = null where id = ${th.id}`;
    expect((await why(env.ctx, ada, th.id)).reasons).toContain(`@claude's claudeAgent account is on a usage hold until ${until.toISOString()}`);
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });
});

// A person who fixed the account lifts the hold at once instead of waiting it out.
describe("clearing a hold", () => {
  const place = async (outcome: "auth_hold" | "limit_hold") => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: outcome, body: "" });
    const o = await w.offer(env.ctx, agentId("claude"), th.id);
    expect(o?.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("claude"), o!.claim_id, { outcome, until: new Date(Date.now() + 30 * 60_000).toISOString() });
    return th;
  };
  const shown = async (actor: Actor) => (await members(env.ctx, actor)).members.find((m) => m.handle === "claude")!.wrappers!;
  const status = (p: Promise<unknown>) => p.then(() => 200, (e: { status: number }) => e.status);

  for (const outcome of ["auth_hold", "limit_hold"] as const) {
    test(`an admin clears a hold from ${outcome}: why, its notice and members follow, and the wrapper takes the thread at once`, async () => {
      await env.sql`update questions set answered_at = now() where answered_at is null and pattern = 'fyi'`;
      const th = await place(outcome);
      const notices = () => env.sql<{ id: string }[]>`select id from questions where pattern = 'fyi' and answered_at is null and body like '%could not sign in%'`;
      expect(await notices()).toHaveLength(outcome === "auth_hold" ? 1 : 0);
      expect((await shown(ada))[0]).toMatchObject({ clear_holds: true, holds: [{ provider: "claudeAgent", reason: outcome === "auth_hold" ? "auth" : "limit", probing: false }] });
      expect((await why(env.ctx, ada, th.id)).candidates).not.toContain("@claude");
      expect(await w.offer(env.ctx, agentId("claude"))).toBeNull();

      const r = await clearHolds(env.ctx, ada, "@claude", { provider: "claudeAgent" });
      expect(r).toEqual({ handle: "claude", cleared: [{ wrapper: agentId("claude"), provider: "claudeAgent", reason: outcome === "auth_hold" ? "auth" : "limit" }] });
      expect(await hold("claude")).toBeNull();
      expect(await notices()).toHaveLength(0);
      expect((await shown(ada))[0]!.holds).toEqual([]);
      expect((await why(env.ctx, ada, th.id)).candidates).toContain("@claude");
      const { offer } = await take("claude");
      expect(offer.thread.id).toBe(th.id);
      const [ev] = await env.sql<{ actor_id: string; payload: unknown }[]>`select actor_id, payload from events where kind = 'provider_hold.cleared' order by id desc limit 1`;
      expect(ev).toEqual({ actor_id: ada.memberId, payload: { host_id: agentId("claude"), member_id: agentId("claude"), provider: "claudeAgent", reason: r.cleared[0]!.reason } });
    });
  }

  test("only the provider and wrapper named are cleared; none left, or a malformed filter, is an error that clears nothing", async () => {
    const put = (handle: string, provider: string) => env.sql`insert into provider_holds (host_id, provider, until) values (${agentId(handle)}, ${provider}, now() + interval '1 hour')`;
    await put("claude", "claudeAgent");
    await put("claude", "codex");
    await put("codex", "codex");
    const left = async () => (await env.sql<{ k: string }[]>`select host_id || ':' || provider k from provider_holds order by k`).map((r) => r.k);
    expect(await status(clearHolds(env.ctx, ada, "claude", { provider: "" }))).toBe(422);
    expect(await status(clearHolds(env.ctx, ada, "claude", { provider: 7 }))).toBe(422);
    expect(await status(clearHolds(env.ctx, ada, "claude", { wrapper: agentId("codex") }))).toBe(409);
    expect(await left()).toHaveLength(3);
    await clearHolds(env.ctx, ada, "claude", { provider: "codex" });
    expect(await status(clearHolds(env.ctx, ada, "claude", { provider: "codex" }))).toBe(409);
    await clearHolds(env.ctx, ada, "claude", {});
    expect(await left()).toEqual([`${agentId("codex")}:codex`]);
    expect(await status(clearHolds(env.ctx, ada, "claude", {}))).toBe(409);
    expect(await status(clearHolds(env.ctx, ada, "ada", {}))).toBe(422);
    expect(await status(clearHolds(env.ctx, ada, "nobody", {}))).toBe(404);
  });

  test("threads a limit pinned to the wrapper are any wrapper's once the grace after the clear is over", async () => {
    const post = (title: string) => w.postRoot(env.ctx, ada, "dev/implement", { title, body: "" });
    const run = async (id: string, outcome: string) => {
      const o = (await w.offer(env.ctx, agentId("claude"), id))!;
      expect(o.thread.id).toBe(id);
      await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome, until: new Date(Date.now() + 20 * 60 * 60_000).toISOString() });
    };
    const pin = async (id: string) => (await env.sql<{ resume_host_id: string | null; affinity_until: Date | null }[]>`select resume_host_id, affinity_until from threads where id = ${id}`)[0]!;
    const answered = await post("pinned by an answer");
    await run(answered.id, "host_terminating");
    const answerPin = { resume_host_id: agentId("claude"), affinity_until: new Date(Date.now() + 24 * 60 * 60_000) };
    await env.sql`update threads set resume_host_id = ${answerPin.resume_host_id}, affinity_until = ${answerPin.affinity_until} where id = ${answered.id}`;
    const limited = [await post("limited 1"), await post("limited 2"), await post("nearly free")];
    const [first, second, third] = limited.map((th) => th.id) as [string, string, string];
    // Two runs at once hit the limit; the third thread was limited before them.
    await run(third, "limit_hold");
    for (const id of [first, second]) {
      await env.sql`delete from provider_holds`;
      await run(id, "limit_hold");
    }
    const soon = new Date(Date.now() + 60_000);
    await env.sql`update threads set affinity_until = ${soon} where id = ${third}`;
    expect((await pin(second)).affinity_until!.getTime()).toBeGreaterThan(Date.now() + 19 * 60 * 60_000);

    await clearHolds(env.ctx, ada, "claude", {});
    for (const id of [first, second]) {
      const p = await pin(id);
      expect(p.resume_host_id).toBe(agentId("claude"));
      expect(Math.abs(p.affinity_until!.getTime() - Date.now() - 2 * 60_000)).toBeLessThan(30_000);
    }
    expect((await pin(third)).affinity_until).toEqual(soon); // never extended
    expect(await pin(answered.id)).toEqual(answerPin);

    // claude has room for one and takes the first. The second is still its own for the grace, then codex may take it.
    await env.sql`update threads set state = 'cancelled' where id = ${third}`;
    await capacity("claude", 1);
    expect((await w.offer(env.ctx, agentId("claude"), first))?.thread.id).toBe(first);
    expect(await w.offer(env.ctx, agentId("codex"))).toBeNull();
    await env.sql`update threads set affinity_until = affinity_until - interval '2 minutes 1 second' where id = any(${[second, answered.id]})`;
    expect((await w.offer(env.ctx, agentId("codex")))?.thread.id).toBe(second);
    expect(await w.offer(env.ctx, agentId("codex"))).toBeNull();
  });

  test("the agent's manager clears it; an unrelated member, the agent itself and a claim get 403", async () => {
    const files = (await active(env.ctx)).files;
    const line = "people/members/claude.yaml";
    const person = (handle: string) => `id: mb_${handle.padEnd(26, "0")}\nkind: human\nname: ${handle}\nrole: member\n`;
    const d = await createDraft(env.ctx, ada.memberId, {
      "people/members/boss.yaml": person("boss"), "people/members/other.yaml": person("other"),
      [line]: `${files[line]!.replace(/^manager:.*\n/m, "").trimEnd()}\nmanager: boss\n`,
    }, "a manager for claude");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const snap = await active(env.ctx);
    const as = (handle: string): Actor => ({ ...ada, memberId: snap.byHandle.get(handle)! });
    await place("auth_hold");
    for (const actor of [as("other"), as("claude"), { ...ada, sessionKind: "claim" as const }]) {
      expect((await shown(actor))[0]).toMatchObject({ clear_holds: false, holds: [{ provider: "claudeAgent" }] });
      expect(await status(clearHolds(env.ctx, actor, "claude", {}))).toBe(403);
    }
    expect(await hold("claude")).not.toBeNull();
    expect((await shown(as("boss")))[0]!.clear_holds).toBe(true);
    await clearHolds(env.ctx, as("boss"), "claude", {});
    expect(await hold("claude")).toBeNull();
  });
});

describe("usage limits", () => {
  test("a limited thread is not offered to another host before its hold lifts, then its own host gets it first", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "limited", body: "" });
    const { offer } = await take("claude");
    expect(offer.thread.id).toBe(th.id);
    const until = new Date(Date.now() + 30 * 60_000);
    await w.report(env.ctx, agentId("claude"), offer.claim_id, { outcome: "limit_hold", until: until.toISOString() });

    const [row] = await env.sql<{ state: string; resume_host_id: string; affinity_until: Date }[]>`select state, resume_host_id, affinity_until from threads where id = ${th.id}`;
    expect(row!.state).toBe("ready");
    expect(row!.resume_host_id).toBe(agentId("claude"));
    expect(row!.affinity_until.getTime()).toBe(until.getTime() + 2 * 60_000);
    // Codex is free and not limited, but the thread waits for claude; claude itself is on hold.
    expect(await w.offer(env.ctx, agentId("codex"))).toBeNull();
    expect(await w.offer(env.ctx, agentId("claude"))).toBeNull();

    // The hold lifts; inside the grace window the thread is still claude's.
    await env.sql`update provider_holds set until = now() - interval '1 second'`;
    await env.sql`update threads set affinity_until = now() + interval '1 minute' where id = ${th.id}`;
    expect(await w.offer(env.ctx, agentId("codex"))).toBeNull();
    const again = await w.offer(env.ctx, agentId("claude"));
    expect(again?.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("claude"), again!.claim_id, { outcome: "host_terminating" });
  });

  test("a host that never comes back releases the thread to everyone after the grace", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "orphaned", body: "" });
    const { offer } = await take("claude");
    await w.report(env.ctx, agentId("claude"), offer.claim_id, { outcome: "limit_hold" });
    expect(await w.offer(env.ctx, agentId("codex"))).toBeNull();
    await env.sql`update threads set affinity_until = now() - interval '1 second' where id = ${th.id}`;
    const o = await w.offer(env.ctx, agentId("codex"));
    expect(o?.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("codex"), o!.claim_id, { outcome: "host_terminating" });
  });

  test("after a hold, a host with capacity 2 takes one claim on that provider until a run gets through", async () => {
    await env.sql`insert into provider_holds (host_id, provider, until) values (${agentId("claude")}, 'claudeAgent', now() - interval '1 second')`;
    for (const n of [1, 2, 3]) await w.postRoot(env.ctx, ada, "dev/implement", { title: `probe ${n}`, body: "" });

    // Probing: one claim, then nothing more on claudeAgent.
    const first = await take("claude");
    expect(await w.offer(env.ctx, agentId("claude"))).toBeNull();

    // Limited again: the hold extends and the row stays.
    await w.report(env.ctx, agentId("claude"), first.offer.claim_id, { outcome: "limit_hold" });
    expect((await hold("claude"))!.until.getTime()).toBeGreaterThan(Date.now());
    expect(await w.offer(env.ctx, agentId("claude"))).toBeNull();

    // The new hold lifts: probe again; a claim that ends without running proves nothing.
    await env.sql`update provider_holds set until = now() - interval '1 second'`;
    const lapsed = (await w.offer(env.ctx, agentId("claude")))!;
    await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${lapsed.claim_id}`;
    await w.sweep(env.ctx);
    expect(await hold("claude")).not.toBeNull();

    // A run gets through (it takes an exit): the row goes and claude is back to capacity 2.
    const probe = await take("claude");
    expect(await w.offer(env.ctx, agentId("claude"))).toBeNull();
    await w.exitThread(env.ctx, probe.actor, probe.offer.thread.id, { exit: "give_up", reason: "test" });
    expect(await hold("claude")).toBeNull();
    const a = await w.offer(env.ctx, agentId("claude"));
    const b = await w.offer(env.ctx, agentId("claude"));
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    for (const o of [a!, b!]) await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome: "host_terminating" });
  });

  test("a stale probe revived by a late heartbeat does not make a second live claim on that provider", async () => {
    await env.sql`insert into provider_holds (host_id, provider, until) values (${agentId("claude")}, 'claudeAgent', now() - interval '1 second')`;
    for (const n of [1, 2]) await w.postRoot(env.ctx, ada, "dev/implement", { title: `stale probe ${n}`, body: "" });
    const t1 = await take("claude");
    await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${t1.offer.claim_id}`;
    await w.sweep(env.ctx);
    const t2 = await take("claude");
    await w.heartbeat(env.ctx, agentId("claude"), [{ claim_id: t1.offer.claim_id }, { claim_id: t2.offer.claim_id }]);
    const [live] = await env.sql<{ n: number }[]>`
      select count(*)::int n from claims c join threads th on th.id = c.thread_id
      where c.member_id = ${agentId("claude")} and c.status in ('offered','active') and split_part(th.run_key, ':', 1) = 'claudeAgent'`;
    expect(live!.n).toBe(1);
    for (const c of [t1, t2]) await w.report(env.ctx, agentId("claude"), c.offer.claim_id, { outcome: "host_terminating" });
  });

  test("a renewed hold keeps every thread limited on that host pinned until the new hold plus the grace", async () => {
    const t1 = await w.postRoot(env.ctx, ada, "dev/implement", { title: "pinned 1", body: "" });
    const t2 = await w.postRoot(env.ctx, ada, "dev/implement", { title: "pinned 2", body: "" });
    // Both hit the limit; their first hold (and grace) is already over, so the host is probing.
    const past = new Date(Date.now() - 10 * 60_000).toISOString();
    for (const th of [t1, t2]) {
      const o = (await w.offer(env.ctx, agentId("claude"), th.id))!;
      await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome: "limit_hold", until: past });
    }
    await env.sql`update provider_holds set until = ${past}`;
    // The probe of T1 hits the limit again: the hold renews, and T2 stays with claude too.
    const probe = (await w.offer(env.ctx, agentId("claude"), t1.id))!;
    const until = new Date(Date.now() + 150 * 60_000);
    await w.report(env.ctx, agentId("claude"), probe.claim_id, { outcome: "limit_hold", until: until.toISOString() });
    const [row] = await env.sql<{ affinity_until: Date }[]>`select affinity_until from threads where id = ${t2.id}`;
    expect(row!.affinity_until.getTime()).toBe(until.getTime() + 2 * 60_000);
    expect(await w.offer(env.ctx, agentId("codex"))).toBeNull();
    // After the new hold plus the grace, T2 goes to whoever is free.
    await env.sql`update threads set affinity_until = now() - interval '1 second' where id = ${t2.id}`;
    const o = await w.offer(env.ctx, agentId("codex"), t2.id);
    expect(o?.thread.id).toBe(t2.id);
    await w.report(env.ctx, agentId("codex"), o!.claim_id, { outcome: "host_terminating" });
  });

  test("each probe that meets the limit again waits longer: 30 minutes, 1 hour, then 2 hours each time", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "backs off", body: "" });
    const minutes = async () => {
      const [h] = await env.sql<{ until: Date; strikes: number }[]>`select until, strikes from provider_holds where host_id = ${agentId("claude")} and provider = 'claudeAgent'`;
      return [Math.round((h!.until.getTime() - Date.now()) / 60_000), h!.strikes];
    };
    // As the wrapper reports it: always 30 minutes from now.
    const limit = async (outcome: "limit_hold" | "auth_hold" = "limit_hold") => {
      const o = (await w.offer(env.ctx, agentId("claude"), th.id))!;
      await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome, until: new Date(Date.now() + 30 * 60_000).toISOString() });
    };
    const over = () => env.sql`update provider_holds set until = now() - interval '1 second'`;
    for (const want of [[30, 0], [60, 1], [120, 2], [120, 3]]) {
      await limit();
      expect(await minutes()).toEqual(want);
      await over();
    }
    // Two runs that both meet it within one wait are one strike.
    const [a, b] = [(await w.offer(env.ctx, agentId("claude"), th.id))!, await w.postRoot(env.ctx, ada, "dev/implement", { title: "beside", body: "" })];
    await env.sql`delete from provider_holds`;
    const beside = (await w.offer(env.ctx, agentId("claude"), b.id))!;
    for (const o of [a, beside]) await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome: "limit_hold", until: new Date(Date.now() + 30 * 60_000).toISOString() });
    expect(await minutes()).toEqual([30, 0]);
    // A sign-in failure always waits 30 minutes, and a limit after it counts from the start.
    await over();
    await limit("auth_hold");
    expect(await minutes()).toEqual([30, 0]);
    await over();
    await limit("auth_hold");
    expect(await minutes()).toEqual([30, 0]);
    // A run that gets through ends the count with the hold.
    await over();
    await limit();
    await over();
    const through = (await w.offer(env.ctx, agentId("claude"), th.id))!;
    await w.report(env.ctx, agentId("claude"), through.claim_id, { outcome: "run_failed" });
    await limit();
    expect(await minutes()).toEqual([30, 0]);
  });

  test("answer-time affinity is not extended by a renewed hold", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "answered", body: "" });
    // The thread was limited on claude, then ran there and is back with a short answer-time pin.
    const first = (await w.offer(env.ctx, agentId("claude"), th.id))!;
    await w.report(env.ctx, agentId("claude"), first.claim_id, { outcome: "limit_hold", until: new Date(Date.now() - 60_000).toISOString() });
    const again = (await w.offer(env.ctx, agentId("claude"), th.id))!;
    await w.report(env.ctx, agentId("claude"), again.claim_id, { outcome: "host_terminating" });
    await env.sql`update threads set affinity_until = now() + interval '10 minutes' where id = ${th.id}`;
    const other = await w.postRoot(env.ctx, ada, "dev/implement", { title: "renews", body: "" });
    const o = (await w.offer(env.ctx, agentId("claude"), other.id))!;
    await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome: "limit_hold", until: new Date(Date.now() + 60 * 60_000).toISOString() });
    const [row] = await env.sql<{ affinity_until: Date }[]>`select affinity_until from threads where id = ${th.id}`;
    expect(row!.affinity_until.getTime()).toBeLessThan(Date.now() + 11 * 60_000);
  });

  for (const outcome of ["run_failed", "run_ended_without_exit"] as const) {
    test(`a probe that ends ${outcome} gets through and clears the row`, async () => {
      await env.sql`insert into provider_holds (host_id, provider, until) values (${agentId("claude")}, 'claudeAgent', now() - interval '1 second')`;
      await w.postRoot(env.ctx, ada, "dev/implement", { title: outcome, body: "" });
      const probe = await take("claude");
      await w.report(env.ctx, agentId("claude"), probe.offer.claim_id, { outcome });
      expect(await hold("claude")).toBeNull();
    });
  }

  test("an exit during a live hold keeps the row", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "before the hold", body: "" });
    const run = await take("claude");
    await env.sql`insert into provider_holds (host_id, provider, until) values (${agentId("claude")}, 'claudeAgent', now() + interval '30 minutes')`;
    await w.exitThread(env.ctx, run.actor, th.id, { exit: "give_up", reason: "test" });
    expect(await hold("claude")).not.toBeNull();
  });

  test("another provider is still offered while one is probing", async () => {
    await env.sql`insert into provider_holds (host_id, provider, until) values (${agentId("codex")}, 'claudeAgent', now() - interval '1 second')`;
    await w.postRoot(env.ctx, ada, "dev/implement", { title: "probe", body: "" });
    const probe = await take("codex");
    const review = await w.postRoot(env.ctx, ada, "dev/review", { title: "other provider", body: "" });
    const o = await w.offer(env.ctx, agentId("codex"));
    expect(o?.thread.id).toBe(review.id);
    for (const id of [probe.offer.claim_id, o!.claim_id]) await w.report(env.ctx, agentId("codex"), id, { outcome: "host_terminating" });
  });

  test("a limit reset reported far off holds the host and pins the thread for a day at most; one already past holds nothing", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "far reset", body: "" });
    const { offer } = await take("claude");
    await w.report(env.ctx, agentId("claude"), offer.claim_id, { outcome: "limit_hold", until: "9999-01-01T00:00:00Z" });
    const day = Date.now() + w.LIMIT_HOLD_MAX_MS;
    expect((await hold("claude"))!.until.getTime()).toBeLessThanOrEqual(day);
    const [row] = await env.sql<{ affinity_until: Date }[]>`select affinity_until from threads where id = ${th.id}`;
    expect(row!.affinity_until.getTime()).toBeLessThanOrEqual(day + 2 * 60_000);

    await env.sql`delete from provider_holds`;
    await env.sql`update threads set affinity_until = null, resume_host_id = null where id = ${th.id}`;
    const again = await take("claude");
    await w.report(env.ctx, agentId("claude"), again.offer.claim_id, { outcome: "limit_hold", until: "2001-01-01T00:00:00Z" });
    expect((await hold("claude"))!.until.getTime()).toBeLessThanOrEqual(Date.now());
    expect((await hold("claude"))!.until.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  test("a hold stored far off before the cap shrinks to a day: on the next report, and by migration 0040", async () => {
    const day = () => Date.now() + w.LIMIT_HOLD_MAX_MS;
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "stored far", body: "" });
    const { offer } = await take("claude");
    await env.sql`insert into provider_holds (host_id, provider, until) values (${agentId("claude")}, 'claudeAgent', '9999-01-01T00:00:00Z')`;
    await w.report(env.ctx, agentId("claude"), offer.claim_id, { outcome: "limit_hold", until: new Date(Date.now() + 60 * 60_000).toISOString() });
    expect((await hold("claude"))!.until.getTime()).toBeLessThanOrEqual(day());
    const affinity = async () => (await env.sql<{ affinity_until: Date }[]>`select affinity_until from threads where id = ${th.id}`)[0]!.affinity_until.getTime();
    expect(await affinity()).toBeLessThanOrEqual(day() + 2 * 60_000);

    await env.sql`update provider_holds set until = '9999-01-01T00:00:00Z'`;
    await env.sql`update threads set affinity_until = '9999-01-01T00:02:00Z' where id = ${th.id}`;
    await env.sql.unsafe(await Bun.file(new URL("../migrations/0040_limit_hold_cap.sql", import.meta.url).pathname).text());
    expect((await hold("claude"))!.until.getTime()).toBeLessThanOrEqual(day());
    expect(await affinity()).toBeLessThanOrEqual(day() + 2 * 60_000);
  });

  test("a person's ready or retry frees a pinned thread from its host", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "pinned", body: "" });
    const { offer } = await take("claude");
    await w.report(env.ctx, agentId("claude"), offer.claim_id, { outcome: "limit_hold", until: new Date(Date.now() + 60 * 60_000).toISOString() });
    expect(await w.offer(env.ctx, agentId("codex"))).toBeNull();
    await w.threadVerb(env.ctx, ada, th.id, "fail", { reason: "test" });
    await w.threadVerb(env.ctx, ada, th.id, "retry");
    const pin = async () => (await env.sql<{ resume_host_id: string | null; affinity_until: Date | null }[]>`select resume_host_id, affinity_until from threads where id = ${th.id}`)[0]!;
    expect(await pin()).toEqual({ resume_host_id: null, affinity_until: null });
    const o = await w.offer(env.ctx, agentId("codex"));
    expect(o?.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("codex"), o!.claim_id, { outcome: "host_terminating" });

    // Waiting with a pin (an answer-time one, or a hold's), moved on by a person: free for any host too.
    await env.sql`update threads set state = 'waiting', resume_host_id = ${agentId("claude")}, affinity_until = now() + interval '1 hour' where id = ${th.id}`;
    await w.threadVerb(env.ctx, ada, th.id, "ready");
    expect(await pin()).toEqual({ resume_host_id: null, affinity_until: null });
    const p = await w.offer(env.ctx, agentId("codex"));
    expect(p?.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("codex"), p!.claim_id, { outcome: "host_terminating" });
  });

  test("lapsed offers fail a thread only five in a row: an activation, a person's lock or a retry starts the count again", async () => {
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "lapses", body: "" });
    const lapses = async () => (await env.sql<{ offer_lapses: number }[]>`select offer_lapses from threads where id = ${th.id}`)[0]!.offer_lapses;
    const lapse = async () => {
      const o = (await w.offer(env.ctx, agentId("claude"), th.id))!;
      await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${o.claim_id}`;
      await w.sweep(env.ctx);
    };
    for (let i = 0; i < 4; i++) await lapse();
    expect(await lapses()).toBe(4);
    const o = (await w.offer(env.ctx, agentId("claude"), th.id))!;
    expect((await w.hostClaimActivate(env.ctx, agentId("claude"), o.claim_id)).status).toBe("active");
    expect(await lapses()).toBe(0);
    await w.report(env.ctx, agentId("claude"), o.claim_id, { outcome: "host_terminating" });
    for (let i = 0; i < 4; i++) await lapse();
    expect((await env.sql<{ state: string }[]>`select state from threads where id = ${th.id}`)[0]!.state).toBe("ready");
    await lapse();
    expect((await env.sql<{ state: string; fail_reason: string }[]>`select state, fail_reason from threads where id = ${th.id}`)[0]).toEqual({ state: "failed", fail_reason: "launch_failed" });
    await w.threadVerb(env.ctx, ada, th.id, "retry");
    expect(await lapses()).toBe(0);
    await lapse();
    expect((await env.sql<{ state: string }[]>`select state from threads where id = ${th.id}`)[0]!.state).toBe("ready");
    // A person's lock is a claim activating too.
    expect(await lapses()).toBe(1);
    await w.claim(env.ctx, ada, th.id);
    expect(await lapses()).toBe(0);
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });

  // Last: it turns dev/implement into a manual-dispatch channel.
  test("an explicit run overrides a limited thread's affinity", async () => {
    const file = "channels/dev/implement/channel.yaml";
    const d = await createDraft(env.ctx, ada.memberId, { [file]: (await active(env.ctx)).files[file]!.replace("ops:\n", "ops:\n  dispatch: manual\n") }, "test");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "moved", body: "" });
    await w.runThread(env.ctx, ada, th.id, { for: "claude" });
    const { offer } = await take("claude");
    expect(offer.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("claude"), offer.claim_id, { outcome: "limit_hold" });
    await w.runThread(env.ctx, ada, th.id, { for: "codex" });
    const any = await w.offer(env.ctx, agentId("codex"));
    expect(any?.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("codex"), any!.claim_id, { outcome: "host_terminating" });
    const targeted = await w.offer(env.ctx, agentId("codex"), th.id);
    expect(targeted?.thread.id).toBe(th.id);
    await w.report(env.ctx, agentId("codex"), targeted!.claim_id, { outcome: "host_terminating" });
  });
});
