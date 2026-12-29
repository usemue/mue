// When a wrapper's long poll (`host.offer`) looks again: an idle sweep wakes no poll; what falls due by time alone wakes them
// at the next sweep; what changes by an event wakes them through the tail; and a wake during a poll's own look is not lost.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { mayOffer, Tailer } from "../src/server/events.ts";
import { buildApp } from "../src/server/http.ts";
import * as people from "../src/server/people.ts";
import { setReroute } from "../src/server/reroute.ts";
import * as swarm from "../src/server/swarm-core.ts";
import { tagThread } from "../src/server/tags.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: Actor;
let lead: string;
const tokens: Record<string, string> = {};
/** Every wake since the last `beforeEach`, by reason. */
let wakes: string[] = [];
const id = (handle: string) => env.snap.byHandle.get(handle)!;

/** A wrapper's poll, waiting up to 10 s; `got` once it was answered. */
function poll(handle: string, lane: "work" | "lead" = "work") {
  const p = { got: undefined as any, ms: 0 };
  const t0 = performance.now();
  const done = (async () => {
    const res = await app.fetch(new Request("http://test/v1/host/offer", {
      method: "POST", headers: { authorization: `Bearer ${tokens[handle]}`, "content-type": "application/json" }, body: JSON.stringify({ wait_ms: 10_000, lane }),
    }));
    p.got = await res.json();
    p.ms = performance.now() - t0;
  })();
  return { p, done };
}
/** A poll refused what is there now, and waiting. */
async function waiting(handle: string, lane: "work" | "lead" = "work") {
  const x = poll(handle, lane);
  await Bun.sleep(250);
  expect(x.p.got).toBeUndefined();
  return x;
}
async function apply(files: Record<string, string>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "offer wakes");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
}
const root = (title: string) => w.postRoot(env.ctx, ada, "dev/implement", { title, body: "" });

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const files = (await active(env.ctx)).files;
  const impl = "channels/dev/implement/channel.yaml";
  await apply({
    [impl]: files[impl]!.replace("work: [member:claude]", "work: [member:claude, member:codex]"),
    "channels/leads/channel.yaml": "schema: 1\nid: ch_leads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n",
    "ops/installation.yaml": `${files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
  });
  for (const h of ["claude", "codex"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(h)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 2, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
    tokens[h] = await createSession(env.ctx, id(h), "host");
  }
  lead = (await content.createProject(env.ctx, ada, { slug: "wakes", title: "Wakes", goal: "Wake.", lead: "claude" })).lead_thread!;
  env.ctx.wake = (reason) => void wakes.push(reason);
  app = buildApp(env.ctx);
});
beforeEach(async () => {
  await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'lead_idle', slot = null where status <> 'ended'`;
  await env.sql`update claims set end_reason = 'lead_idle' where kind = 'lead'`; // no retry pause left over
  await env.sql`update channel_slots set claim_id = null`;
  await env.sql`update threads set state = 'cancelled', claim_id = null where state in ('ready', 'claimed')`;
  await env.sql`delete from provider_holds`;
  // Nothing new for the lead, and the window what falls due is judged in starts here.
  await env.sql`update messages set kind = 'event' where thread_id = ${lead}`;
  await w.sweep(env.ctx);
  wakes = [];
});
afterAll(() => env.close());

describe("the sweep", () => {
  test("idle, it wakes no poll: with waiting, pinned and held work, a timer to come and an active swarm", async () => {
    const pinned = await root("pinned");
    await env.sql`update threads set resume_host_id = ${id("claude")}, affinity_until = now() + interval '1 hour' where id = ${pinned.id}`;
    await env.sql`insert into provider_holds (host_id, provider, until) values (${id("claude")}, 'claudeAgent', now() + interval '1 hour'), (${id("codex")}, 'claudeAgent', now() - interval '1 hour')`;
    await env.sql`update projects set wake_at = now() + interval '1 hour' where slug = 'wakes'`;
    const huddle = await w.postRoot(env.ctx, ada, "general", { title: "huddle", body: "" });
    await swarm.start(env.ctx, ada, huddle.id, { goal: "Find it", seat_channel: "dev/implement" });
    await w.sweep(env.ctx);
    const x = await waiting("claude");
    wakes = [];
    for (let i = 0; i < 3; i++) await w.sweep(env.ctx);
    expect(wakes).toEqual([]);
    expect(x.p.got).toBeUndefined();
    await swarm.stop(env.ctx, ada, huddle.id);
    await env.sql`update projects set wake_at = null where slug = 'wakes'`;
    await env.sql`delete from provider_holds`;
    env.ctx.wake("test");
    await x.done;
    expect(x.p.got.thread.id).toBe(pinned.id);
  });

  test("a pin to another wrapper that ends is offered at the next sweep", async () => {
    const th = await root("pinned");
    await env.sql`update threads set resume_host_id = ${id("claude")}, affinity_until = now() + interval '600 milliseconds' where id = ${th.id}`;
    const x = await waiting("codex");
    await Bun.sleep(500);
    await w.sweep(env.ctx);
    await x.done;
    expect(x.p.got.thread.id).toBe(th.id);
    expect(x.p.ms).toBeLessThan(5_000);
    // Once: the next sweep has nothing more due.
    wakes = [];
    await w.sweep(env.ctx);
    expect(wakes).toEqual([]);
  });

  test("a provider hold that ends is probed at the next sweep", async () => {
    const th = await root("held");
    await env.sql`insert into provider_holds (host_id, provider, until) values (${id("codex")}, 'claudeAgent', now() + interval '600 milliseconds')`;
    const x = await waiting("codex");
    await Bun.sleep(500);
    await w.sweep(env.ctx);
    await x.done;
    expect(x.p.got.thread.id).toBe(th.id);
    expect(x.p.ms).toBeLessThan(5_000);
  });

  test("a lead's timer that falls due wakes it at the next sweep", async () => {
    await env.sql`update projects set wake_at = now() + interval '600 milliseconds' where slug = 'wakes'`;
    const x = await waiting("claude", "lead");
    await Bun.sleep(500);
    await w.sweep(env.ctx);
    await x.done;
    await env.sql`update projects set wake_at = null where slug = 'wakes'`;
    expect(x.p.got.lead).toEqual({ project: "wakes" });
    expect(x.p.ms).toBeLessThan(5_000);
  });

  test("a lead's retry pause that ends wakes it at the next sweep: after the first pause, a longer one, and one a new post cut short", async () => {
    await content.leadMessage(env.ctx, ada, "wakes", "Are you there?");
    const fail = async () => {
      const o = (await w.offer(env.ctx, id("claude"), null, false, "lead"))!;
      await w.report(env.ctx, id("claude"), o.claim_id, { outcome: "run_failed", error: "down" });
      return o.claim_id;
    };
    /** The wake of `cid` ended so that its pause, `minutes` long, ends in 600 ms. */
    const endsSoon = (cid: string, minutes: number) => env.sql`update claims set ended_at = now() - make_interval(mins => ${minutes}) + interval '600 milliseconds' where id = ${cid}`;
    const due = async () => {
      const x = await waiting("claude", "lead");
      await w.sweep(env.ctx); // before it ends: nothing
      expect(x.p.got).toBeUndefined();
      await Bun.sleep(500);
      await w.sweep(env.ctx);
      await x.done;
      expect(x.p.got.lead).toEqual({ project: "wakes" });
      expect(x.p.ms).toBeLessThan(5_000);
      await w.report(env.ctx, id("claude"), x.p.got.claim_id, { outcome: "run_failed", error: "down" });
      return x.p.got.claim_id as string;
    };
    await endsSoon(await fail(), 5);
    const second = await due();
    await endsSoon(second, 10);
    const third = await due();
    // The third pause is 20 minutes; a post 5 minutes ago less 600 ms ends it now.
    await env.sql`update claims set ended_at = now() - interval '8 minutes' where id = ${third}`;
    const m = await content.leadMessage(env.ctx, ada, "wakes", "Ping.");
    await env.sql`update messages set created_at = now() - interval '5 minutes' + interval '600 milliseconds' where id = ${m.message}`;
    await due();
  });
});

describe("changes that wake the polls by their events, as the server tails them", () => {
  let tailer: Tailer;
  let seen: string[] = [];
  beforeAll(async () => {
    tailer = new Tailer(env.sql, 25);
    await tailer.start();
    tailer.subscribe((es) => {
      for (const e of es) if (mayOffer(e.kind)) seen.push(e.kind);
    });
  });
  afterAll(() => tailer.stop());
  const woken = async (kind: string) => {
    for (let i = 0; i < 100 && !seen.includes(kind); i++) await Bun.sleep(25);
    expect(seen).toContain(kind);
  };

  test("a merged configuration, a restored member, a tag put on or taken off, a project's change", async () => {
    seen = [];
    await apply({ "channels/other/channel.yaml": "schema: 1\nid: ch_other\ntitle: Other\n" });
    await woken("config.activated");
    await people.suspend(env.ctx, ada, "codex", true);
    await people.suspend(env.ctx, ada, "codex", false);
    await woken("member.restored");
    tokens["codex"] = await createSession(env.ctx, id("codex"), "host");
    const th = await root("tagged");
    await tagThread(env.ctx, ada, th.id, "wakes");
    await woken("thread.tagged");
    await tagThread(env.ctx, ada, th.id, "wakes", true);
    await woken("thread.untagged");
    seen = [];
    await content.writeDoc(env.ctx, ada, { path: "projects/wakes/project.yaml", text: "title: Wakes\ngoal: Wake.\nlead: claude\n", base_rev: "HEAD" });
    await woken("project.synced");
  });

  test("what the sweep ends: a stale claim's slot, a lapsed lead offer", async () => {
    const th = await root("goes stale");
    const o = (await w.offer(env.ctx, id("claude"), th.id))!;
    await w.hostClaimActivate(env.ctx, id("claude"), o.claim_id);
    await content.leadMessage(env.ctx, ada, "wakes", "Hello.");
    const l = (await w.offer(env.ctx, id("claude"), null, false, "lead"))!;
    await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${o.claim_id}`;
    await env.sql`update claims set offered_until = now() - interval '1 second' where id = ${l.claim_id}`;
    await Bun.sleep(100);
    seen = [];
    await w.sweep(env.ctx);
    await woken("claim.stale");
    await woken("claim.ended");
  });

  test("a channel's reroute: set, and lifted by the sweep when its time is up", async () => {
    seen = [];
    await setReroute(env.ctx, ada, "dev/implement", { fields: { agents: ["codex"] }, reason: "Try codex", until: new Date(Date.now() + 60_000).toISOString() });
    await woken("reroute.set");
    await env.sql`update channel_reroutes set until = now() - interval '1 second' where lifted_at is null`;
    await w.sweep(env.ctx);
    await woken("reroute.lifted");
  });
});

test("a probe that gets through lifts its provider's hold and wakes the polls: the next thread starts beside it", async () => {
  await env.sql`insert into provider_holds (host_id, provider, until) values (${id("claude")}, 'claudeAgent', now() - interval '1 second')`;
  const first = await root("the probe");
  const second = await root("after the probe");
  const o = (await w.offer(env.ctx, id("claude"), first.id))!;
  await w.hostClaimActivate(env.ctx, id("claude"), o.claim_id);
  const x = await waiting("claude");
  await w.heartbeat(env.ctx, id("claude"), [{ claim_id: o.claim_id, usage_delta: 10, usage_seq: 1 }]);
  await x.done;
  expect(x.p.got.thread.id).toBe(second.id);
  expect(x.p.ms).toBeLessThan(5_000);
  // A beat that lifts nothing wakes nobody.
  wakes = [];
  await w.heartbeat(env.ctx, id("claude"), [{ claim_id: o.claim_id, usage_delta: 10, usage_seq: 2 }]);
  expect(wakes).toEqual([]);
});

test("a staged run taken back wakes the polls: another agent is offered it", async () => {
  const th = await root("staged");
  await w.runThread(env.ctx, ada, th.id, { for: "claude" });
  const x = await waiting("codex");
  await w.unstageRun(env.ctx, ada, th.id);
  await x.done;
  expect(x.p.got.thread.id).toBe(th.id);
  expect(x.p.ms).toBeLessThan(5_000);
});

test("a wake while a poll is looking is not lost: it looks once more", async () => {
  const sql = env.ctx.sql;
  let made: string | null = null;
  // The poll's first look has read nothing; a thread is posted, and its wake comes, before that look returns.
  env.ctx.sql = new Proxy(sql, {
    get(target, key) {
      if (key !== "begin") return Reflect.get(target, key);
      return async (...args: unknown[]) => {
        const out = await (target.begin as (...a: unknown[]) => Promise<unknown>)(...args);
        if (out === null && made === null) {
          made = "";
          env.ctx.sql = sql;
          made = (await root("posted meanwhile")).id;
        }
        return out;
      };
    },
  });
  try {
    const x = poll("claude");
    await x.done;
    expect(made).toBeString();
    expect(x.p.got.thread.id).toBe(made);
    expect(x.p.ms).toBeLessThan(5_000);
  } finally {
    env.ctx.sql = sql;
  }
});
