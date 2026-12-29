// `mue repin`: work that has not started moves to the active configuration in place, keeping its id,
// messages, staged run and dependants. A config change that renames a channel's workspace no longer
// strands its ready threads.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { issueTicket } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { why } from "../src/server/ops.ts";
import { threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor, bob: Actor;
const id = (handle: string) => env.snap.byHandle.get(handle)!;
const SHELF = "channels/shelf/channel.yaml";
const shelf = (workspace: string, exits = "    done: { kind: settle }\n") => `schema: 1\nid: ch_01repinshelf0000000000000\ntitle: Shelf\nprocess:\n  run: ${JSON.stringify({ adapter: "t3code", workspace, provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" })}\n  exits:\n${exits}access:\n  grants:\n    read: [member:bob, member:claude]\n    post: [member:bob]\n    work: [member:claude]\n`;

async function apply(files: Record<string, string>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

async function code(p: Promise<unknown>): Promise<Problem> {
  const e = await p.then(() => null, (x) => x);
  if (!(e instanceof Problem)) throw new Error(`expected a problem, got ${e}`);
  return e;
}

/** Cancel open work so each test starts from an empty queue. */
async function reset() {
  for (const c of await env.sql<{ id: string; host_id: string }[]>`select id, host_id from claims where status <> 'ended' and kind <> 'human'`) {
    await w.report(env.ctx, c.host_id, c.id, { outcome: "host_terminating" });
  }
  for (const t of await env.sql<{ id: string }[]>`select id from threads where state in ('ready','blocked','waiting','claimed')`) {
    await w.threadVerb(env.ctx, ada, t.id, "cancel").catch(() => {});
  }
  await apply({ [SHELF]: shelf("old-ws") });
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await apply({ "people/members/bob.yaml": "id: mb_01repinbob00000000000000\nname: bob\nkind: human\nrole: member\nteams: [people]\n" });
  bob = { memberId: id("bob"), sessionKind: "cli" };
  // claude's wrapper only has the renamed workspace.
  await env.sql`insert into hosts (member_id, adverts) values (${id("claude")}, ${env.sql.json({ workspaces: ["new-ws"], capacity: 25, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})
                on conflict (id) do update set adverts = excluded.adverts`;
});
afterAll(() => env.close());

describe("repin", () => {
  test("a ready thread stranded by a workspace rename is re-pinned in place and offered", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "shelf", { title: "stranded", body: "the ticket" });
    await w.reply(env.ctx, ada, th.id, "a note before the rename");
    const dep = await w.postRoot(env.ctx, ada, "shelf", { title: "after it", body: "" });
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${dep.id}, ${th.id}, 'hard')`;
    await env.sql`update threads set state = 'blocked' where id = ${dep.id}`;
    const oldRev = th.config_rev;
    await apply({ [SHELF]: shelf("new-ws") });

    // Before: nobody is offered it; `why` names the stale pin and suggests the re-pin.
    const before = await why(env.ctx, ada, th.id);
    expect(before.candidates).toEqual([]);
    expect(before.reasons).toContain("@claude: no workspace old-ws");
    expect(before.repin?.from.workspace).toBe("old-ws");
    expect(before.repin?.to.workspace).toBe("new-ws");
    expect(before.reasons[0]).toContain(`mue repin ${th.id}`);
    expect((await threadDetail(env.ctx, ada, th.id)).can.repin).toBe(true);
    expect((await threadDetail(env.ctx, bob, th.id)).can.repin).toBe(false);
    const messages = (await threadDetail(env.ctx, ada, th.id)).messages.length;

    expect((await w.threadVerb(env.ctx, ada, th.id, "repin")).state).toBe("ready");
    const after = await w.getThread(env.sql, th.id);
    expect(after.config_rev).toBe(env.snap.rev);
    expect(after.config_rev).not.toBe(oldRev);
    expect(after.run_workspace).toBe("new-ws");
    expect(after.state).toBe("ready");
    const detail = await threadDetail(env.ctx, ada, th.id);
    expect(detail.messages.length).toBe(messages);
    expect(detail.dependents.map((d: { id: string }) => d.id)).toEqual([dep.id]);
    expect(detail.can.repin).toBe(false);
    const [ev] = await env.sql<{ payload: { from: string; to: string } }[]>`select payload from events where kind = 'thread.repinned' and thread_id = ${th.id}`;
    expect(ev?.payload).toMatchObject({ from: oldRev, to: env.snap.rev });

    const now = await why(env.ctx, ada, th.id);
    expect(now.candidates).toEqual(["@claude"]);
    expect(now.repin).toBeNull();
    expect((await w.offer(env.ctx, id("claude")))?.thread.id).toBe(th.id);

    // A blocked dependant is re-pinned too, and stays blocked.
    await w.threadVerb(env.ctx, ada, dep.id, "repin");
    expect((await w.getThread(env.sql, dep.id))).toMatchObject({ state: "blocked", run_workspace: "new-ws" });
  });

  test("a staged run stays staged, and its blockers name the stale pin", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "shelf", { title: "staged", body: "" });
    await w.runThread(env.ctx, ada, th.id, { for: "claude", mode: "now" });
    await apply({ [SHELF]: shelf("new-ws") });
    const before = await why(env.ctx, ada, th.id);
    expect(before.run?.blockers.some((b) => b.includes(`mue repin ${th.id}`))).toBe(true);
    expect(before.run?.blockers).toContain("@claude has no workspace old-ws");

    await w.threadVerb(env.ctx, ada, th.id, "repin");
    const after = await w.getThread(env.sql, th.id);
    expect(after).toMatchObject({ run_for: id("claude"), run_mode: "now", run_workspace: "new-ws" });
    expect((await why(env.ctx, ada, th.id)).run?.blockers).toEqual([]);
    expect((await w.offer(env.ctx, id("claude")))?.thread.id).toBe(th.id);
  });

  test("refused on claimed and finished threads, and for anyone who cannot operate", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "shelf", { title: "refusals", body: "" });
    await apply({ [SHELF]: shelf("new-ws") });
    expect((await code(w.threadVerb(env.ctx, bob, th.id, "repin"))).status).toBe(403);

    expect(await w.offer(env.ctx, id("claude"))).toBeNull(); // the old pin matches no wrapper
    await w.threadVerb(env.ctx, ada, th.id, "repin");
    const offer = (await w.offer(env.ctx, id("claude")))!;
    const agent: Actor = { memberId: id("claude"), sessionKind: "claim", claimId: offer.claim_id };
    await w.claim(env.ctx, agent, th.id);
    const claimed = await code(w.threadVerb(env.ctx, ada, th.id, "repin"));
    expect([claimed.status, claimed.code]).toEqual([409, "state_changed"]);
    expect(claimed.message).toContain("thread is claimed");

    await w.threadVerb(env.ctx, ada, th.id, "fail", { reason: "test" });
    const failed = await code(w.threadVerb(env.ctx, ada, th.id, "repin"));
    expect(failed.status).toBe(409);
    expect(failed.extra.try).toBe(`mue retry ${th.id} --repin`);

    const done = await w.postRoot(env.ctx, ada, "shelf", { title: "done", body: "" });
    await w.threadVerb(env.ctx, ada, done.id, "cancel");
    expect((await code(w.threadVerb(env.ctx, ada, done.id, "repin"))).status).toBe(409);
  });

  test("a thread already on the active revision is left as it is", async () => {
    await reset();
    const th = await w.postRoot(env.ctx, ada, "shelf", { title: "current", body: "" });
    const v = (await w.getThread(env.sql, th.id)).version;
    expect((await w.threadVerb(env.ctx, ada, th.id, "repin")).state).toBe("ready");
    expect((await w.getThread(env.sql, th.id)).version).toBe(v);
    expect((await env.sql`select 1 from events where kind = 'thread.repinned' and thread_id = ${th.id}`).length).toBe(0);
  });

  test("POST /v1/threads/:id/repin, as `mue repin` calls it", async () => {
    await reset();
    const app = buildApp(env.ctx);
    const call = async (path: string, auth: string, body?: unknown) => {
      const res = await app.fetch(new Request(`http://test${path}`, {
        method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body ?? {}),
      }));
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };
    const login = async (handle: string) => (await call("/v1/auth/exchange", "", { ticket: await issueTicket(env.ctx, "cli-login", id(handle), null) })).json["token"] as string;
    const th = await w.postRoot(env.ctx, ada, "shelf", { title: "over http", body: "" });
    await apply({ [SHELF]: shelf("new-ws") });
    expect((await call(`/v1/threads/${th.id}/repin`, await login("bob"))).status).toBe(403);
    const token = await login("ada");
    const r = await call(`/v1/threads/${th.id}/repin`, token);
    expect(r.status).toBe(200);
    const [rev] = await env.sql<{ number: string }[]>`select number from config_revisions where id = ${env.snap.rev}`;
    // `mue repin` prints "re-pinned to rN", then "already on rN".
    expect(r.json).toEqual({ state: "ready", repinned: true, rev: Number(rev!.number) });
    expect((await w.getThread(env.sql, th.id)).run_workspace).toBe("new-ws");
    expect((await call(`/v1/threads/${th.id}/repin`, token)).json).toEqual({ state: "ready", repinned: false, rev: Number(rev!.number) });
  });

  // A timed wait settles through its default exit when the deadline passes (the sweeper).
  const WAIT = "    done: { kind: settle }\n    hold:\n      kind: wait\n      until: { duration: 1h }\n      timeout_exit: expire\n    expire: { kind: settle }\n";
  async function waiting(title: string) {
    await apply({ [SHELF]: shelf("new-ws", WAIT) });
    const th = await w.postRoot(env.ctx, ada, "shelf", { title, body: "" });
    const o = (await w.offer(env.ctx, id("claude")))!;
    expect(o.thread.id).toBe(th.id);
    const agent: Actor = { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id };
    await w.claim(env.ctx, agent, th.id);
    await w.exitThread(env.ctx, agent, th.id, { exit: "hold" });
    const [q] = await env.sql<{ id: string; default_exit: string; deadline: Date }[]>`select id, default_exit, deadline from questions where thread_id = ${th.id} and answered_at is null`;
    expect(q?.default_exit).toBe("expire");
    return { th: await w.getThread(env.sql, th.id), q: q! };
  }

  test("refused, with nothing changed, when an open timed wait's default exit is not in the new process", async () => {
    await reset();
    const { th, q } = await waiting("wait, incompatible");
    await apply({ [SHELF]: shelf("new-ws", "    done: { kind: settle }\n    hold: { kind: wait, until: { duration: 1h } }\n") });
    const e = await code(w.threadVerb(env.ctx, ada, th.id, "repin"));
    expect([e.status, e.code]).toEqual([409, "default_exit_removed"]);
    expect(e.message).toContain("expire");
    expect(e.extra.try).toBe(`mue ready ${th.id}`);
    expect(await w.getThread(env.sql, th.id)).toEqual(th);
    expect((await env.sql<{ id: string; default_exit: string; deadline: Date }[]>`select id, default_exit, deadline from questions where thread_id = ${th.id} and answered_at is null`)[0]).toEqual(q);
    expect((await env.sql`select 1 from events where kind = 'thread.repinned' and thread_id = ${th.id}`).length).toBe(0);
  });

  test("a compatible default still re-pins, and the sweeper settles the wait through it", async () => {
    await reset();
    const { th } = await waiting("wait, compatible");
    await apply({ [SHELF]: shelf("new-ws", WAIT.replace("done: { kind: settle }", "done: { kind: settle, description: finished }")) });
    expect(await w.threadVerb(env.ctx, ada, th.id, "repin")).toMatchObject({ state: "waiting", repinned: true });
    expect((await w.getThread(env.sql, th.id)).config_rev).toBe(env.snap.rev);
    await env.sql`update questions set deadline = now() - interval '1 second' where thread_id = ${th.id} and answered_at is null`;
    await w.sweep(env.ctx);
    expect(await w.getThread(env.sql, th.id)).toMatchObject({ state: "settled", exit: "expire" });
  });

  test("bug-work-wait-default: refused, with nothing changed, when the default exit survives but now needs input", async () => {
    await reset();
    const { th, q } = await waiting("wait, new contract");
    // `expire` is still an exit, but the sweeper calls it with no summary: it would answer 422 every hour.
    await apply({ [SHELF]: shelf("new-ws", "    done: { kind: settle }\n    hold: { kind: wait, until: { duration: 1h } }\n    expire: { kind: settle, summary: { required: true } }\n") });
    const e = await code(w.threadVerb(env.ctx, ada, th.id, "repin"));
    expect([e.status, e.code]).toEqual([409, "default_exit_incompatible"]);
    expect(e.message).toContain("expire");
    expect(e.message).toContain("summary");
    expect(e.extra.try).toBe(`mue ready ${th.id}`);
    expect(await w.getThread(env.sql, th.id)).toEqual(th);
    expect((await env.sql<{ id: string; default_exit: string; deadline: Date }[]>`select id, default_exit, deadline from questions where thread_id = ${th.id} and answered_at is null`)[0]).toEqual(q);
    expect((await env.sql`select 1 from events where kind = 'thread.repinned' and thread_id = ${th.id}`).length).toBe(0);
  });

  test("a new run or workspace drops the last host's affinity; an unchanged one keeps it", async () => {
    await reset();
    const affinity = async (thread: string) => (await env.sql<{ resume_host_id: string | null; affinity_until: Date | null }[]>`select resume_host_id, affinity_until from threads where id = ${thread}`)[0]!;
    const hold = (thread: string) => env.sql`update threads set resume_host_id = ${id("claude")}, affinity_until = now() + interval '24 hours' where id = ${thread}`;
    const moved = await w.postRoot(env.ctx, ada, "shelf", { title: "affinity, moved", body: "" });
    await hold(moved.id);
    await apply({ [SHELF]: shelf("new-ws") });
    await w.threadVerb(env.ctx, ada, moved.id, "repin");
    expect(await affinity(moved.id)).toEqual({ resume_host_id: null, affinity_until: null });
    // Same run and workspace (only an exit's description changed): the conversation can still continue there.
    const kept = await w.postRoot(env.ctx, ada, "shelf", { title: "affinity, kept", body: "" });
    await hold(kept.id);
    await apply({ [SHELF]: shelf("new-ws", "    done: { kind: settle, description: finished }\n") });
    expect(await w.threadVerb(env.ctx, ada, kept.id, "repin")).toMatchObject({ repinned: true });
    expect((await affinity(kept.id)).resume_host_id).toBe(id("claude"));
  });

  test("race-work-repin-sweeper-default: refused while the sweeper has closed a wait through a default exit the new process lacks", async () => {
    await reset();
    const { th, q } = await waiting("wait, sweeper gap");
    // The sweeper's first step (autocommit): the ask is closed through its default; the exit has not run yet.
    await env.sql`update questions set answered_at = now(), answered_via = 'default', answer = default_exit where id = ${q.id}`;
    await apply({ [SHELF]: shelf("new-ws", "    done: { kind: settle }\n    hold: { kind: wait, until: { duration: 1h } }\n") });
    const e = await code(w.threadVerb(env.ctx, ada, th.id, "repin"));
    expect([e.status, e.code]).toEqual([409, "default_exit_removed"]);
    expect((await w.getThread(env.sql, th.id)).config_rev).toBe(th.config_rev);
  });

  describe("edge-work-repin-affinity: leaving the wait never prefers a host that cannot continue", () => {
    // codex's wrapper only has old-ws; claude's only new-ws. Both may work the channel.
    const both = (workspace: string, exits: string) => shelf(workspace, exits).replace("work: [member:claude]", "work: [member:claude, member:codex]");
    const ASK = "    done: { kind: settle }\n    question:\n      kind: wait\n      ask: { pattern: question, to: owner, options: optional }\n";
    const TIMED = "    done: { kind: settle }\n    hold:\n      kind: wait\n      until: { resume: true, duration: 1h }\n";
    const affinity = async (thread: string) => (await env.sql<{ resume_host_id: string | null }[]>`select resume_host_id from threads where id = ${thread}`)[0]!.resume_host_id;

    beforeAll(async () => {
      await env.sql`insert into hosts (member_id, adverts) values (${id("codex")}, ${env.sql.json({ workspaces: ["old-ws"], capacity: 25, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})
                    on conflict (id) do update set adverts = excluded.adverts`;
    });
    afterAll(async () => {
      // Its claims still name the row (claims.host_id): an empty advert takes it out of offers.
      await env.sql`update hosts set adverts = '{}' where member_id = ${id("codex")}`;
    });

    /** Run on codex under old-ws and take the wait exit; then (after `upgrade`) a revision with `workspace`, and a repin. */
    async function parked(title: string, exits: string, exit: string, workspace: string, upgrade?: (thread: string) => Promise<void>) {
      await reset();
      await apply({ [SHELF]: both("old-ws", exits) });
      const th = await w.postRoot(env.ctx, ada, "shelf", { title, body: "" });
      expect(await w.offer(env.ctx, id("claude"))).toBeNull();
      const o = (await w.offer(env.ctx, id("codex")))!;
      expect(o.thread.id).toBe(th.id);
      const agent: Actor = { memberId: id("codex"), sessionKind: "claim", claimId: o.claim_id };
      await w.claim(env.ctx, agent, th.id);
      await w.exitThread(env.ctx, agent, th.id, exit === "question" ? { exit, ask: { body: "Go on?", options: [] } } : { exit });
      expect((await w.getThread(env.sql, th.id)).state).toBe("waiting");
      await upgrade?.(th.id);
      // The same run either way; only the workspace may change (a description keeps the revision new).
      await apply({ [SHELF]: both(workspace, exits.replace("done: { kind: settle }", "done: { kind: settle, description: finished }")) });
      expect(await w.threadVerb(env.ctx, ada, th.id, "repin")).toMatchObject({ state: "waiting", repinned: true });
      const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id} and answered_at is null`;
      return { th, q: q! };
    }

    test("an answer after a workspace change: offered to the host that has it, no affinity", async () => {
      const { th, q } = await parked("answer, moved", ASK, "question", "new-ws");
      await w.answerAsk(env.ctx, ada, q.id, "yes");
      expect(await affinity(th.id)).toBeNull();
      expect((await w.offer(env.ctx, id("claude")))?.thread.id).toBe(th.id);
    });

    test("an elapsed wait after a workspace change (the sweeper): no affinity", async () => {
      const { th, q } = await parked("elapsed, moved", TIMED, "hold", "new-ws");
      await env.sql`update questions set deadline = now() - interval '1 second' where id = ${q.id}`;
      await w.sweep(env.ctx);
      expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
      expect(await affinity(th.id)).toBeNull();
      expect((await w.offer(env.ctx, id("claude")))?.thread.id).toBe(th.id);
    });

    test("reply --resume after a workspace change: no affinity", async () => {
      const { th } = await parked("resume, moved", TIMED, "hold", "new-ws");
      expect((await w.reply(env.ctx, ada, th.id, "carry on", true)).resumed).toBe(true);
      expect(await affinity(th.id)).toBeNull();
      expect((await w.offer(env.ctx, id("claude")))?.thread.id).toBe(th.id);
    });

    test("a claim from before 0016 (no pin recorded), backfilled by 0017: no affinity after a workspace change", async () => {
      const { th, q } = await parked("answer, upgraded", ASK, "question", "new-ws", async (thread) => {
        await env.sql`update claims set config_rev = null, run_key = null, run_workspace = null where thread_id = ${thread}`;
        await env.sql.unsafe(await Bun.file(new URL("../migrations/0017_claim_pin_backfill.sql", import.meta.url).pathname).text());
        expect((await env.sql`select 1 from claims where thread_id = ${thread} and run_workspace = 'old-ws'`).length).toBe(1);
      });
      await w.answerAsk(env.ctx, ada, q.id, "yes");
      expect(await affinity(th.id)).toBeNull();
      expect((await w.offer(env.ctx, id("claude")))?.thread.id).toBe(th.id);
    });

    test("control: a repin that keeps the run and workspace still prefers the last host after the answer", async () => {
      const { th, q } = await parked("answer, kept", ASK, "question", "old-ws");
      await w.answerAsk(env.ctx, ada, q.id, "yes");
      expect(await affinity(th.id)).toBe(id("codex"));
      expect((await w.offer(env.ctx, id("codex")))?.thread.id).toBe(th.id);
    });
  });
});
