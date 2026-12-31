// What a launcher outside Mue reads (`mue fleet demand`, ADR 0014): how many new wrappers of a worker class have something
// to do now, by environment. And the machine it starts: one claim, a goodbye, its place in fleet.max free.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Actor } from "../src/domain/access.ts";
import { ApiError, Client } from "../src/cli/client.ts";
import { serve, type HostT3, type Stay } from "../src/host/main.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { kill, lift, why } from "../src/server/ops.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const OPUS = "claudeAgent:claude-opus-5-5:high", SOL = "codex:gpt-6.1-sol:high";
const member = (h: string, more = "") => `id: mb_fd${h}\nname: ${h}\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n${more}`;
const channel = (name: string, o: { run?: string; ops?: string; read?: string; sensitive?: boolean } = {}) =>
  `schema: 1\nid: ch_fd${name}\ntitle: ${name}\n${o.sensitive ? "sensitive: true\n" : ""}process:\n  run: { adapter: t3code, workspace: monorepo, ${o.run ?? "provider: claudeAgent, model: claude-opus-5-5, effort: high"} }\n  exits:\n    done: { kind: settle }\n    ask: { kind: wait, ask: { pattern: question, to: owner } }\nops:\n  on_lost: requeue\n${o.ops ?? ""}access:\n  grants:\n    read: ${o.read ?? "[all]"}\n    post: ${o.read ?? "[all]"}\n    reply: ${o.read ?? "[all]"}\n    work: [member:pool, member:tower]\n`;
const MEDIA = "provider: claudeAgent, model: claude-opus-5-5, effort: high, environment: media";

let env: TestEnv;
let ada: Actor;
let server: ReturnType<typeof Bun.serve>;
const tokens: Record<string, string> = {};
const id = (h: string) => env.snap.byHandle.get(h)!;
const as = (token: string) => new Client(server.url.origin, token);
const post = async (ch: string) => (await w.postRoot(env.ctx, ada, ch, { title: `Work in ${ch}`, body: "Do it." })).id;
const demand = async (who = "ada") => (await as(tokens[who]!).call("fleet.demand")).classes.find((k: any) => k.handle === "pool");
const ready = async (who = "ada") => Object.fromEntries((await demand(who)).demand.map((d: any) => [d.environment ?? "-", d.ready]));
async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "demand test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}
/** A machine started for the class: enrolled, and serving what `runs` says once it said hello. */
async function machine(environments: string[] = []) {
  const t = (await as(tokens["ada"]!).call("fleet.rotate", { handle: "pool" })).token;
  const r = await new Client(server.url.origin, undefined).call("host.enrol", {}, { class_token: t });
  const c = as(r.token);
  const runs = [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }, { provider: "codex", model: "gpt-6.1-sol", efforts: ["high"] }];
  await c.call("host.hello", {}, { workspaces: ["monorepo"], runs, capacity: 1, environments: environments.map((name) => ({ name })) });
  return { c, id: r.host_id as string, token: r.token as string };
}
const take = async (c: Client, thread: string) => {
  const o = await c.call("host.offer", {}, { wait_ms: 0, thread });
  expect(o.thread?.id).toBe(thread);
  await c.call("claims.activate", { id: o.claim_id });
  return o.claim_id as string;
};

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await apply({
    "people/members/pool.yaml": member("pool", "fleet: { max: 2 }\n"), "people/members/tower.yaml": member("tower"), "people/members/eve.yaml": member("eve"),
    "environments/media/environment.yaml": "description: ffmpeg\n", "environments/media/build.sh": "true\n",
    "channels/fd/channel.yaml": "schema: 1\nid: ch_fdroot\ntitle: Demand\n",
    "channels/fd/plain/channel.yaml": channel("plain"),
    "channels/fd/video/channel.yaml": channel("video", { run: MEDIA }),
    "channels/fd/one/channel.yaml": channel("one", { run: MEDIA, ops: "  max_concurrent: 1\n" }),
    "channels/fd/sol/channel.yaml": channel("sol", { run: "provider: codex, model: gpt-6.1-sol, effort: high" }),
    "channels/fd/hidden/channel.yaml": channel("hidden", { run: MEDIA, read: "[member:pool, member:ada]" }),
    "channels/fd/manual/channel.yaml": channel("manual", { ops: "  dispatch: manual\n" }),
  });
  server = Bun.serve({ port: 0, idleTimeout: 60, fetch: buildApp(env.ctx).fetch });
  for (const h of ["ada", "eve"]) tokens[h] = await createSession(env.ctx, id(h), "cli");
});
afterAll(async () => {
  await server.stop(true);
  await env.close();
});
beforeEach(async () => {
  await as(tokens["ada"]!).call("fleet.revoke", { handle: "pool" }, { live: true });
  await env.sql`delete from provider_holds`;
  await env.sql`update questions set answered_at = now() where answered_at is null`;
  await env.sql`update channel_slots set claim_id = null`;
  await env.sql`update claims set status = 'ended', ended_at = now(), end_reason = 'exited' where status <> 'ended'`;
  await env.sql`update claims set created_at = created_at - interval '2 days'`;
  await env.sql`update threads set state = 'cancelled', claim_id = null where state in ('ready', 'claimed', 'waiting', 'blocked')`;
});

describe("the count", () => {
  test("by environment, with the runs it is made of, for a class with no machine; an agent that is no class is not listed", async () => {
    for (const ch of ["fd/plain", "fd/video", "fd/video", "fd/sol"]) await post(ch);
    const r = await as(tokens["ada"]!).call("fleet.demand");
    expect(r.classes.map((k: any) => k.handle)).toEqual(["pool"]);
    expect(r.classes[0]).toEqual({
      handle: "pool", max: 2, live: 0, busy: 0, holds: [],
      demand: [
        { environment: null, ready: 2, needs: [{ run: OPUS, workspace: "monorepo", ready: 1 }, { run: SOL, workspace: "monorepo", ready: 1 }] },
        { environment: "media", ready: 2, needs: [{ run: OPUS, workspace: "monorepo", ready: 2 }] },
      ],
    });
  });

  test("is what new machines then take: every thread counted is offered, and nothing is counted after", async () => {
    for (const ch of ["fd/plain", "fd/video", "fd/one", "fd/one", "fd/manual"]) await post(ch);
    expect(await ready()).toEqual({ "-": 1, media: 2 });
    const taken: string[] = [];
    for (;;) {
      const m = await machine(["media"]);
      const o = await m.c.call("host.offer", {}, { wait_ms: 0 });
      if (!o.claim_id) break;
      taken.push(o.thread.channel_path);
      // Room in fleet.max for the next one, with this claim still held.
      await env.sql`update hosts set pruned_at = now() where id = ${m.id}`;
    }
    expect(taken.sort()).toEqual(["fd/one", "fd/plain", "fd/video"]);
    // One is left, over its channel's max_concurrent.
    expect(await ready()).toEqual({});
  });

  test("leaves out what is not offered now: a kill switch, a suspended class, a thread kept for a live wrapper", async () => {
    const th = await post("fd/video");
    expect(await ready()).toEqual({ media: 1 });
    const { id: k } = await kill(env.ctx, ada, { scope: "channel_tree", target: "fd", mode: "drain", reason: "test" }) as { id: string };
    expect(await ready()).toEqual({});
    await lift(env.ctx, ada, k);

    // It asked, and the answer brings it back to the machine that has its conversation, while that is there.
    const m = await machine(["media"]);
    const claim = await take(m.c, th);
    expect(await demand()).toMatchObject({ live: 1, busy: 1, demand: [] });
    await w.exitThread(env.ctx, { memberId: id("pool"), sessionKind: "claim", claimId: claim, threadId: th } as Actor, th, { exit: "ask", ask: { body: "Which?" } } as never);
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th} and answered_at is null`;
    await w.answerAsk(env.ctx, ada, q!.id, "That one");
    expect(await demand()).toMatchObject({ live: 1, busy: 0, demand: [] });
    await m.c.call("host.bye", {}, { reason: "terminate" });
    expect(await demand()).toMatchObject({ live: 0, busy: 0, demand: [{ environment: "media", ready: 1 }] });

    await env.sql`update members set disabled_at = now() where id = ${id("pool")}`;
    expect(await ready()).toEqual({});
    await env.sql`update members set disabled_at = null where id = ${id("pool")}`;
  });

  test("any member reads it, for the channels they can read", async () => {
    await post("fd/video");
    await post("fd/hidden");
    expect([await ready(), await ready("eve")]).toEqual([{ media: 2 }, { media: 1 }]);
    expect(new Client(server.url.origin, undefined).call("fleet.demand")).rejects.toThrow(ApiError);
  });

});

// Every machine of a class uses one account, so a usage limit or a failed sign-in is the class's (`holderOf`): it outlives
// the machine that met it, and what is counted, offered, lifted and cleared is the same hold.
describe("a hold is the class's", () => {
  const bye = (m: { c: Client }) => m.c.call("host.bye", {}, { reason: "terminate" });
  /** What a machine is offered when it asks for whatever is next, or null. */
  const next = async (m: { c: Client }) => {
    const o = await m.c.call("host.offer", {}, { wait_ms: 0 });
    return o.claim_id ? { claim: o.claim_id as string, thread: o.thread.id as string } : null;
  };
  /** A machine that takes `thread`, meets the limit or cannot sign in, and (unless `stays`) is gone. */
  const meets = async (outcome: string, thread: string, stays = false) => {
    const m = await machine();
    await m.c.call("claims.report", { id: await take(m.c, thread) }, { outcome, until: new Date(Date.now() + 1_800_000).toISOString() });
    if (!stays) await bye(m);
    return m;
  };
  const over = () => env.sql`update provider_holds set until = now() - interval '1 second'`;
  const notices = async () => (await env.sql<{ body: string }[]>`select body from questions where pattern = 'fyi' and answered_at is null and body like '%could not sign in%'`).map((q) => q.body);
  const clear = (body: Record<string, unknown> = {}) => as(tokens["ada"]!).call("holds.clear", { handle: "pool" }, body);
  const shown = async () => (await as(tokens["ada"]!).call("members")).members.find((m: any) => m.handle === "pool");

  for (const [outcome, reason] of [["limit_hold", "limit"], ["auth_hold", "auth"]] as const) {
    test(`after a ${outcome}, whose machine is gone, new machines are offered the other work only; then one at a time tries`, async () => {
      const first = await post("fd/sol");
      await meets(outcome, first);
      const [plain] = [await post("fd/plain"), await post("fd/sol")];
      const held = await demand();
      expect(held.demand).toEqual([{ environment: null, ready: 1, needs: [{ run: OPUS, workspace: "monorepo", ready: 1 }] }]);
      expect(held.holds).toEqual([{ provider: "codex", reason, until: expect.any(String) }]);
      expect((await why(env.ctx, ada, first)).reasons.join("\n")).toContain(reason === "auth" ? "@pool's codex could not sign in: held there until" : "@pool's codex account is on a usage hold until");
      const [a, b] = [await machine(), await machine()];
      expect((await next(a))?.thread).toBe(plain!);
      expect(await next(b)).toBeNull();
      expect(await ready()).toEqual({});

      // Its time over, both ask at once: one of them tries, and nothing more is counted or offered meanwhile.
      await bye(a);
      await env.sql`update threads set state = 'cancelled' where id = ${plain!}`;
      await over();
      expect(await ready()).toEqual({ "-": 1 });
      const c = await machine();
      const tries = await Promise.all([next(b), next(c)]);
      expect(tries.filter(Boolean)).toHaveLength(1);
      expect(await ready()).toEqual({});
      expect(await next(tries[0] ? c : b)).toBeNull();

      // It spends, so the account serves again: the hold lifts then, not when the run ends.
      const claim = tries.find(Boolean)!.claim, trier = tries[0] ? b : c;
      await trier.c.call("claims.activate", { id: claim });
      await trier.c.call("host.heartbeat", {}, { claims: [{ claim_id: claim, usage_delta: 5_000, usage_seq: 1 }] });
      expect(await demand()).toMatchObject({ holds: [], demand: [{ ready: 1 }] });
      expect(await next(tries[0] ? c : b)).not.toBeNull();
    });
  }

  for (const end of ["exited", "run_failed"] as const) {
    test(`a sibling's run that ends (${end}) inside the wait lifts nothing; one that ends after it does`, async () => {
      const [mine, theirs, later] = [await post("fd/sol"), await post("fd/sol"), await post("fd/sol")];
      const finish = (m: { c: Client }, claim: string, th: string) => (end === "run_failed" ? m.c.call("claims.report", { id: claim }, { outcome: end })
        : w.exitThread(env.ctx, { memberId: id("pool"), sessionKind: "claim", claimId: claim, threadId: th } as Actor, th, { exit: "done", summary: "Done." } as never));
      const sibling = await machine();
      const claim = await take(sibling.c, theirs!);
      await meets("limit_hold", mine!);
      await finish(sibling, claim, theirs!);
      expect(await demand()).toMatchObject({ holds: [{ provider: "codex" }], demand: [] });
      expect(await next(sibling)).toBeNull();
      await over();
      await finish(sibling, await take(sibling.c, later!), later!);
      expect((await demand()).holds).toEqual([]);
    });
  }

  test("the sign-in notice stays open when the machine is gone, one for all of them, until a run gets through", async () => {
    const th = await post("fd/sol");
    const running = await machine();
    const claim = await take(running.c, await post("fd/sol"));
    await meets("auth_hold", th);
    await running.c.call("claims.report", { id: claim }, { outcome: "auth_hold" });
    await bye(running);
    const open = await notices();
    expect(open).toHaveLength(1);
    expect(open[0]).toContain("check the key or login that @pool's machines start with");
    expect(open[0]).toContain("`mue hold-clear pool codex`");
    // A person's prune says nothing about the account either.
    const kicked = await machine();
    await as(tokens["ada"]!).call("fleet.kick", { id: kicked.id });
    await w.sweep(env.ctx);
    expect(await notices()).toHaveLength(1);
    await over();
    const probe = await machine();
    await probe.c.call("claims.report", { id: await take(probe.c, th) }, { outcome: "run_failed" });
    expect([await notices(), (await demand()).holds]).toEqual([[], []]);
  });

  test("the notice and the hold end with the class: suspended, with no machine left", async () => {
    await meets("auth_hold", await post("fd/sol"));
    await env.sql`update members set disabled_at = now() where id = ${id("pool")}`;
    try {
      await w.sweep(env.ctx);
      expect([await notices(), (await demand()).holds]).toEqual([[], []]);
    } finally {
      await env.sql`update members set disabled_at = null where id = ${id("pool")}`;
    }
  });

  test("hold-clear lifts it while its machine lives and after it is gone, and members shows it either way", async () => {
    const th = await post("fd/sol");
    for (const stays of [true, false]) {
      for (const filter of ["none", "class", "its machine"]) {
        const m = await meets("auth_hold", th, stays);
        expect(await shown()).toMatchObject({ clear_holds: true, class_holds: [{ provider: "codex", reason: "auth", probing: false }] });
        const r = await clear(filter === "none" ? { provider: "codex" } : { wrapper: filter === "class" ? "class" : m.id });
        expect(r.cleared).toEqual([{ wrapper: "class", provider: "codex", reason: "auth" }]);
        expect([await notices(), (await shown()).class_holds, (await demand()).holds, await ready()]).toEqual([[], [], [], { "-": 1 }]);
        expect(clear()).rejects.toMatchObject({ status: 409 });
        if (stays) await bye(m);
      }
    }
  });

  test("each limit met again by the next machine waits longer", async () => {
    const th = await post("fd/sol");
    const minutes: number[] = [];
    for (let i = 0; i < 3; i++) {
      const m = await machine();
      await m.c.call("claims.report", { id: await take(m.c, th) }, { outcome: "limit_hold" });
      await bye(m);
      const [h] = await env.sql<{ m: number }[]>`select round(extract(epoch from until - now()) / 60)::int m from provider_holds`;
      minutes.push(h!.m);
      await over();
    }
    expect(minutes).toEqual([30, 60, 120]);
  });

  test("a permanent wrapper of the same agent keeps its own holds", async () => {
    const permanent = id("pool");
    await env.sql`insert into hosts (id, member_id) values (${permanent}, ${permanent}) on conflict (id) do nothing`;
    try {
      await meets("limit_hold", await post("fd/sol"));
      const held = async (holder: string) => (await env.sql.begin((t) => w.heldProviders(t as never, holder))).map((h) => h.provider);
      expect(await held(await w.holderOf(env.sql, permanent))).toEqual([]);
      await env.sql`insert into provider_holds (host_id, provider, until) values (${permanent}, 'claudeAgent', now() + interval '1 hour')`;
      expect((await demand()).holds.map((h: any) => h.provider)).toEqual(["codex"]);
      expect((await clear({ wrapper: permanent })).cleared).toMatchObject([{ wrapper: permanent, provider: "claudeAgent" }]);
      expect((await demand()).holds.map((h: any) => h.provider)).toEqual(["codex"]);
    } finally {
      await env.sql`delete from hosts where id = ${permanent}`;
    }
  });
});

test("mue fleet demand says the same, and refuses what it does not take", async () => {
  await post("fd/video");
  const cli = async (...args: string[]) => {
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], { env: { PATH: process.env["PATH"]!, HOME: tmpdir(), MUE_SERVER: server.url.origin, MUE_TOKEN: tokens["ada"]!, MUE_NO_UPDATE_NOTICE: "1" }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  };
  const [text, json, extra] = await Promise.all([cli("fleet", "demand"), cli("fleet", "demand", "--json"), cli("fleet", "demand", "pool")]);
  expect(text.out).toBe(`@pool  0 of 2 wrappers live, 0 busy\n     1 ready  environment media\n             1 × ${OPUS} in monorepo\n`);
  expect(JSON.parse(json.out)).toEqual(await as(tokens["ada"]!).call("fleet.demand"));
  expect([extra.code, extra.err]).toEqual([2, expect.stringContaining("fleet demand does not take 'pool'")]);
  // A hold gives its time while that is ahead; past it, one run at a time is tried, as the People page says.
  const holder = `class:${id("pool")}`;
  const until = new Date(Date.now() + 3_600_000);
  await env.sql`insert into provider_holds (host_id, provider, until) values (${holder}, 'claudeAgent', ${until}), (${holder}, 'codex', now() - interval '1 hour')`;
  const held = (await cli("fleet", "demand")).out.split("\n").filter((l) => l.includes("usage limit"));
  expect(held.sort()).toEqual([
    `  claudeAgent hit its usage limit: none counted until ${until.toISOString()}, then one at a time until a run gets through`,
    "  codex hit its usage limit: one run at a time until one gets through",
  ]);
});

describe("the machine", () => {
  /** The wrapper itself (`serve`) for a machine of the class, on a T3 Code whose agent takes the exit `done` at once. */
  async function run(stay: Stay) {
    const m = await machine(["media"]);
    const home = mkdtempSync(`${tmpdir()}/mue-demand-`);
    const claims: string[] = [];
    const t3 = {
      projects: async () => [{ id: "p1", title: "monorepo", workspaceRoot: home }],
      providers: async () => [{ id: "claudeAgent", runtimeModes: null, models: [{ slug: "claude-opus-5-5", effortOption: "effort", efforts: ["high"] }] }],
      runState: async () => ({ running: false, runId: "run", failed: false, usageLimited: false }),
      transcript: async () => ({ summary: "Done.", text: "Done." }), fullTranscript: async () => "{}",
      createThread: async () => {}, settle: async () => {}, interrupt: async () => {}, persistImages: async () => [],
      sendMessage: async (_t: string, _m: string, text: string) => {
        const file = /[^\s=]*\/claims\/(cl_\w+)\/token/.exec(text)!;
        claims.push(file[1]!);
        const [c] = await env.sql<{ thread_id: string }[]>`select thread_id from claims where id = ${file[1]!}`;
        await as(readFileSync(file[0], "utf8")).call("threads.exit", { id: c!.thread_id }, { exit: "done", summary: "Done." });
      },
    } as unknown as HostT3;
    try {
      const end = await serve({ conf: { server: server.url.origin, t3: { url: "http://t3.test" }, runtime_mode: "full-access", capacity: 1, ephemeral: true, environments: ["media"] }, c: m.c, t3, home, scratch: `${home}/scratch`, stay, environmentFile: `${home}/none.json`, timing: { beat: 50, held: 20 } });
      return { end, claims, id: m.id, token: m.token };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
  const pruned = async (hostId: string) => (await env.sql<{ gone: boolean }[]>`select pruned_at is not null gone from hosts where id = ${hostId}`)[0]!.gone;

  test("--once does one of two ready threads, uploads its transcript, says goodbye, and its place is free", async () => {
    const threads = [await post("fd/video"), await post("fd/video")];
    const r = await run({ once: true });
    expect(r.end).toBe("recycled");
    expect(r.claims).toHaveLength(1);
    expect((await env.sql<{ state: string }[]>`select state from threads where id = any(${threads}) order by created_at`).map((t) => t.state)).toEqual(["settled", "ready"]);
    expect(await env.sql`select 1 from claims where id = ${r.claims[0]!} and end_reason = 'exited'`).toHaveLength(1);
    expect(await pruned(r.id)).toBe(true);
    expect(await demand()).toMatchObject({ live: 0, busy: 0, demand: [{ environment: "media", ready: 1 }] });
    // Its session went with it.
    expect(as(r.token).call("host.offer", {}, { wait_ms: 0 })).rejects.toMatchObject({ status: 401 });
  });

  test("--idle-timeout with nothing it may take: a goodbye, and its place is free", async () => {
    await post("fd/sol"); // its T3 Code has no codex
    const r = await run({ once: true, idleTimeout: 200 });
    expect([r.end, r.claims, await pruned(r.id)]).toEqual(["recycled", [], true]);
    // The count cannot know that: it says which run it is.
    expect(await demand()).toMatchObject({ live: 0, demand: [{ environment: null, ready: 1, needs: [{ run: SOL }] }] });
  });
});
