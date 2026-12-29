// The server security sweep: what a run may move, name, shorten and read (work.ts, exits.ts), and what the server takes
// from and tells a browser (http.ts). The rest sits with its module: pgcluster, databases, markdown, doc-roundtrip,
// preview-gateway and startup.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createBunWebSocket } from "hono/bun";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { ROUTES } from "../src/schema/routes.ts";
import { createSession, issueTicket } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { migrate } from "../src/server/db.ts";
import { Tailer } from "../src/server/events.ts";
import { buildApp, type SelfTelemetry } from "../src/server/http.ts";
import { deliverSecrets, setSecret } from "../src/server/secrets.ts";
import { channelThreads, needsMe, threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import * as swarm from "../src/server/swarm-core.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { newProject } from "./support/telemetry.ts";

let env: TestEnv;
let ada: Actor, bob: Actor;
let app: ReturnType<typeof buildApp>;
const token: Record<string, string> = {};
const ids: Record<string, string> = {};
const SECRET = "dk_live_sweep_1";

const RUN = "run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }";
const person = (handle: string, id: string) => `id: ${id}\nname: ${handle}\nkind: human\nrole: member\nteams: [people]\n`;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const files = (await active(env.ctx)).files;
  const implement = "channels/dev/implement/channel.yaml";
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/bob.yaml": person("bob", "mb_swpbob"),
    "secrets.yaml": "deploy-key:\n  delivery: env\n  agent_visible: true\n  grants: { use: [member:claude], reveal: [member:claude, member:ada], edit: [member:ada] }\n",
    [implement]: files[implement]!.replace("  run: {", "  secrets: [deploy-key]\n  run: {").replace("access:\n  grants:", "access:\n  secrets: [deploy-key]\n  grants:"),
    // Restricted: its installation admins alone read it.
    "channels/vault/channel.yaml": "schema: 1\nid: ch_swpvault\ntitle: Vault\nprocess:\n  exits:\n    hush: { kind: settle, fields: { codename: { type: string, required: true } } }\naccess:\n  restricted: true\n",
    // Ada and Bob alone read it.
    "channels/pair/channel.yaml": "schema: 1\nid: ch_swppair\ntitle: Pair\naccess:\n  grants:\n    read: [member:ada, member:bob]\n    reply: [member:ada, member:bob]\n",
    // One ask acts by itself when nobody answers in time; the other only reminds.
    "channels/veto/channel.yaml": `schema: 1\nid: ch_swpveto\ntitle: Veto\nprocess:\n  prompt: prompt.md\n  ${RUN}\n  exits:\n    ship: { kind: settle }\n    propose:\n      kind: wait\n      ask: { pattern: approval, to: owner, default: { exit: ship }, deadline: 24h }\n    ask:\n      kind: wait\n      ask: { pattern: question, to: owner, default: hold, deadline: 24h }\naccess:\n  grants:\n    work: [member:claude, member:bob]\n`,
    "channels/veto/prompt.md": "Propose.\n",
  }, "sweep");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const snap = await active(env.ctx);
  for (const m of ["ada", "bob", "claude", "codex"]) ids[m] = snap.byHandle.get(m)!;
  bob = { memberId: ids["bob"]!, sessionKind: "cli" };
  await setSecret(env.ctx, ada, "deploy-key", SECRET);
  for (const m of ["claude", "codex"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${ids[m]!}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 25,
      runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }, { provider: "codex", model: "gpt-6.1-sol", efforts: ["high", "medium", "low"] }],
    } as never)})`;
  }
  app = buildApp(env.ctx);
  for (const m of ["ada", "bob"]) token[m] = await createSession(env.ctx, ids[m]!, "browser");
});
afterAll(() => env.close());

const problem = async (p: Promise<unknown>): Promise<Problem> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof Problem) return e;
    throw e;
  }
  throw new Error("expected a refusal");
};
const state = async (id: string) => (await w.getThread(env.sql, id)).state;

/** A thread in `channel`, claimed by `agent`'s run. */
async function run(agent: string, channel: string, title: string): Promise<{ id: string; claim: string; actor: Actor }> {
  const th = await w.postRoot(env.ctx, ada, channel, { title, body: "" });
  const o = (await w.offer(env.ctx, ids[agent]!, th.id))!;
  expect(o.thread.id).toBe(th.id);
  await w.hostClaimActivate(env.ctx, ids[agent]!, o.claim_id);
  return { id: th.id, claim: o.claim_id, actor: { memberId: ids[agent]!, sessionKind: "claim", claimId: o.claim_id } };
}

describe("`ready` never goes around an open ask (S1)", () => {
  async function asked(title: string) {
    const r = await run("claude", "dev/implement", title);
    await w.exitThread(env.ctx, r.actor, r.id, { exit: "question", ask: { body: "Ship it?", options: ["yes", "no"] } });
    expect(await state(r.id)).toBe("waiting");
    return r;
  }

  test("a run, an operator and another member are refused, and are not offered it; who may answer it does it", async () => {
    const r = await asked("Waits for ada");
    const other = await run("claude", "dev/implement", "Another task");
    const operator: Actor = { memberId: ids["codex"]!, sessionKind: "cli" };
    for (const actor of [other.actor, operator]) {
      expect(await problem(w.threadVerb(env.ctx, actor, r.id, "ready"))).toMatchObject({ status: 403, code: "ask_open" });
      expect((await threadDetail(env.ctx, actor, r.id)).can.ready).toBe(false);
    }
    expect(await state(r.id)).toBe("waiting");
    expect((await threadDetail(env.ctx, ada, r.id)).can.ready).toBe(true);
    await w.threadVerb(env.ctx, ada, r.id, "ready");
    expect(await state(r.id)).toBe("ready");
    await w.threadVerb(env.ctx, ada, r.id, "cancel");
    await w.release(env.ctx, ada, other.id);
    await w.threadVerb(env.ctx, ada, other.id, "cancel");
  });

  test("an untrusted run is refused with or without an ask; a trusted one still readies a wait nobody was asked about", async () => {
    const r = await asked("Waits, then not");
    const claim: Actor = { memberId: ids["claude"]!, sessionKind: "claim" };
    const untrusted: Actor = { ...claim, untrusted: true };
    expect(await problem(w.threadVerb(env.ctx, untrusted, r.id, "ready"))).toMatchObject({ code: "forbidden" });
    await env.sql`update questions set to_kind = 'system', to_id = null where thread_id = ${r.id}`;
    expect(await problem(w.threadVerb(env.ctx, untrusted, r.id, "ready"))).toMatchObject({ code: "forbidden" });
    expect((await threadDetail(env.ctx, untrusted, r.id)).can.ready).toBe(false);
    expect((await threadDetail(env.ctx, claim, r.id)).can.ready).toBe(true);
    await w.threadVerb(env.ctx, claim, r.id, "ready");
    expect(await state(r.id)).toBe("ready");
    await w.threadVerb(env.ctx, ada, r.id, "cancel");
  });
});

describe("an exit without a claim never goes around an open ask either (S1)", () => {
  const asked = async (title: string, to: string) => {
    const r = await run("claude", "veto", title);
    await w.exitThread(env.ctx, r.actor, r.id, { exit: "ask", ask: { body: "Ship it?" } });
    await env.sql`update questions set to_id = ${ids[to]!} where thread_id = ${r.id}`;
    return r.id;
  };
  const offered = async (actor: Actor, id: string) =>
    [(await threadDetail(env.ctx, actor, id)).can.settle, (await channelThreads(env.ctx, actor, "veto", {})).threads.find((x) => x.id === id)!.can.settle];

  test("a member with `work` and an agent's own session are refused, and not offered it; the ask stays open", async () => {
    const id = await asked("Waits for ada, not for them", "ada");
    for (const actor of [bob, { memberId: ids["claude"]!, sessionKind: "cli" } as Actor]) {
      expect(await problem(w.exitThread(env.ctx, actor, id, { exit: "ship" }))).toMatchObject({ status: 403, code: "ask_open" });
      expect(await offered(actor, id)).toEqual([false, false]);
    }
    expect(await state(id)).toBe("waiting");
    expect(await env.sql`select 1 from questions where thread_id = ${id} and answered_at is null`).toHaveLength(1);
    // Mue's own exit, an ask's default, still applies.
    expect((await w.exitThread(env.ctx, null, id, { exit: "ship" })).state).toBe("settled");
  });

  test("the person asked may; so may any of them once nothing is asked", async () => {
    const id = await asked("Waits for bob", "bob");
    expect(await offered(bob, id)).toEqual([true, true]);
    expect((await w.exitThread(env.ctx, bob, id, { exit: "ship" })).state).toBe("settled");
    const free = await asked("Asked nobody", "ada");
    await env.sql`delete from questions where thread_id = ${free}`;
    expect(await offered(bob, free)).toEqual([true, true]);
    expect((await w.exitThread(env.ctx, bob, free, { exit: "ship" })).state).toBe("settled");
  });
});

describe("a failed dependency gives the resolver only what its readers read (S3)", () => {
  const post = (channel: string, title: string) => w.postRoot(env.ctx, ada, channel, { title, body: "" });
  const waitOn = async (id: string, on: string) => {
    await env.sql`insert into thread_deps (thread_id, depends_on_id, mode) values (${id}, ${on}, 'hard')`;
    await env.sql`update threads set state = 'blocked' where id = ${id}`;
  };
  const resolver = (failed: string) => env.sql<{ id: string; body: string; system_grant: { threads: string[] } }[]>`
    select t.id, t.system_grant, m.body from threads t join messages m on m.thread_id = t.id and m.kind = 'root' where t.parent_id = ${failed}`;
  const questions = (id: string) => env.sql<{ to_kind: string; to_id: string; body: string; blocking: boolean }[]>`select to_kind, to_id, body, blocking from questions where thread_id = ${id}`;

  test("a restricted waiting thread is neither granted nor named: its owner is asked on it", async () => {
    const failed = await post("people/decide", "Open and failed");
    const seen = await post("people/decide", "Open and waiting");
    const hidden = await post("vault", "Codename Osprey");
    for (const b of [seen, hidden]) await waitOn(b.id, failed.id);
    await w.threadVerb(env.ctx, ada, failed.id, "fail", { reason: "no" });
    const [res, ...more] = await resolver(failed.id);
    expect(more).toEqual([]);
    expect(res!.system_grant.threads.sort()).toEqual([failed.id, seen.id].sort());
    expect(res!.body).toContain(seen.id);
    expect(res!.body).not.toContain("Osprey");
    expect(res!.body).not.toContain(hidden.id);
    const [asked, ...others] = await questions(hidden.id);
    expect(others).toEqual([]);
    expect(asked).toMatchObject({ to_kind: "member", to_id: ids["ada"]!, blocking: false });
    expect(asked!.body).toContain(failed.id);
    expect(await questions(seen.id)).toHaveLength(0);
    await w.threadVerb(env.ctx, ada, res!.id, "cancel");
  });

  test("a restricted failed thread raises no resolver thread: the owners are asked", async () => {
    const failed = await post("vault", "Codename Heron");
    const open = await post("people/decide", "Waits on a secret");
    const hidden = await post("vault", "Also secret");
    for (const b of [open, hidden]) await waitOn(b.id, failed.id);
    await w.threadVerb(env.ctx, ada, failed.id, "fail", { reason: "no" });
    expect(await resolver(failed.id)).toHaveLength(0);
    expect((await questions(failed.id)).map((q) => q.to_id)).toEqual([ids["ada"]!]);
    // Asked where only the vault's readers see it; nothing is written on the open thread, whose readers may not read it.
    const [asked] = await questions(failed.id);
    for (const b of [open, hidden]) {
      expect(asked!.body).toContain(b.id);
      expect(await questions(b.id)).toHaveLength(0);
    }
  });

  test("an owner who cannot see the ask, or is suspended, is not the one asked: the channel's admins are", async () => {
    /** Who finds the ask on `id` in their Needs me. */
    const shown = async (id: string) => {
      const who: string[] = [];
      for (const m of ["ada", "bob"]) if ((await needsMe(env.ctx, { memberId: ids[m]!, sessionKind: "cli" })).fyi.some((q) => q.thread_id === id)) who.push(m);
      return who;
    };
    const ofBob = async (channel: string, title: string) => {
      const th = await post(channel, title);
      await env.sql`update lineages set owner_id = ${ids["bob"]!} where root_id = ${th.lineage_id}`;
      return th.id;
    };
    const fail = (id: string) => w.threadVerb(env.ctx, ada, id, "fail", { reason: "no" });
    // The waiting thread, where its owner Bob reads it and where he does not.
    const a = await ofBob("people/decide", "Fails in the open");
    const pair = await ofBob("pair", "Bob reads this"), vault = await ofBob("vault", "Bob does not");
    for (const b of [pair, vault]) await waitOn(b, a);
    await fail(a);
    expect([await shown(pair), await shown(vault)]).toEqual([["bob"], ["ada"]]);
    // The failed thread itself.
    const hidden = await ofBob("vault", "Fails unseen");
    await waitOn(await ofBob("vault", "Waits unseen"), hidden);
    await fail(hidden);
    expect(await shown(hidden)).toEqual(["ada"]);
    // Suspended: Bob keeps his grants, and cannot sign in.
    const c = await ofBob("people/decide", "Fails while he is away");
    const away = await ofBob("pair", "Bob is suspended");
    await waitOn(away, c);
    await env.sql`update members set disabled_at = now() where id = ${ids["bob"]!}`;
    try {
      await fail(c);
      expect(await shown(away)).toEqual(["ada"]);
    } finally {
      await env.sql`update members set disabled_at = null where id = ${ids["bob"]!}`;
    }
  });
});

describe("a claim runs its own agent only on steps it works (S8)", () => {
  test("not on the review of its own work, now or next; on a step it works, yes", async () => {
    const r = await run("claude", "dev/implement", "Reviewed by someone else");
    const pr = "https://github.com/x/y/pull/7";
    const [review] = (await w.exitThread(env.ctx, r.actor, r.id, { exit: "done", summary: "ok", fields: { pr } })).successors;
    const own = await run("claude", "dev/implement", "The run that stages");
    for (const mode of ["now", "next"] as const) {
      expect(await problem(w.runThread(env.ctx, own.actor, review!.id, { for: "claude", mode }))).toMatchObject({ code: "forbidden" });
    }
    expect((await w.getThread(env.sql, review!.id)).run_for).toBeNull();
    expect((await threadDetail(env.ctx, own.actor, review!.id)).run_targets ?? []).not.toContain("claude");
    const mine = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Its own kind of step", body: "" });
    await w.runThread(env.ctx, own.actor, mine.id, { for: "claude", mode: "next" });
    expect((await w.getThread(env.sql, mine.id)).run_for).toBe(ids["claude"]!);
    // A person may still stage it there.
    await w.runThread(env.ctx, ada, review!.id, { for: "claude", mode: "next" });
    for (const id of [mine.id, review!.id]) await w.threadVerb(env.ctx, ada, id, "cancel");
    await w.release(env.ctx, ada, own.id);
    await w.threadVerb(env.ctx, ada, own.id, "cancel");
  });
});

describe("exit requests", () => {
  test("an ask that acts by itself keeps at least its configured deadline; one that holds may remind sooner", async () => {
    const r = await run("claude", "veto", "Proposes");
    const p = await problem(w.exitThread(env.ctx, r.actor, r.id, { exit: "propose", ask: { body: "Ship?", options: ["ship", "wait"], deadline: "1m" } }));
    expect(p.code).toBe("exit_fields");
    expect(JSON.stringify(p.extra["invalid"])).toContain("at least 24h");
    expect(await state(r.id)).toBe("claimed");
    await w.exitThread(env.ctx, r.actor, r.id, { exit: "propose", ask: { body: "Ship?", options: ["ship", "wait"], deadline: "48h" } });
    expect(await state(r.id)).toBe("waiting");
    const h = await run("claude", "veto", "Asks");
    await w.exitThread(env.ctx, h.actor, h.id, { exit: "ask", ask: { body: "Which one?", deadline: "1h" } });
    expect(await state(h.id)).toBe("waiting");
    for (const id of [r.id, h.id]) await w.threadVerb(env.ctx, ada, id, "cancel");
  });

  test("a name every object has is no exit and no field", async () => {
    const r = await run("claude", "dev/implement", "Named badly");
    for (const exit of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      const p = await problem(w.exitThread(env.ctx, r.actor, r.id, { exit }));
      expect(p.code).toBe("unknown_exit");
      expect(p.extra["exits"]).toContain("done");
    }
    const p = await problem(w.exitThread(env.ctx, r.actor, r.id, { exit: "done", summary: "x", fields: { pr: "https://github.com/x/y/pull/1", toString: "x" } as never }));
    expect(JSON.stringify(p.extra["invalid"])).toContain("fields.toString");
    await w.release(env.ctx, ada, r.id);
    await w.threadVerb(env.ctx, ada, r.id, "cancel");
  });

  test("a refused exit tells nothing of a channel its caller may not read", async () => {
    const th = await w.postRoot(env.ctx, ada, "vault", { title: "Codename Kite", body: "" });
    for (const req of [{ exit: "nope" }, { exit: "hush" }, { exit: "hush", fields: { codename: "x" } }]) {
      const p = await problem(w.exitThread(env.ctx, bob, th.id, req));
      expect(p).toMatchObject({ status: 404, code: "not_found" });
      expect(JSON.stringify(p.toJSON())).not.toMatch(/vault|hush|codename/i);
    }
    // Its readers still get the help.
    expect((await problem(w.exitThread(env.ctx, ada, th.id, { exit: "nope" }))).extra["exits"]).toContain("hush");
    await w.threadVerb(env.ctx, ada, th.id, "cancel");
  });
});

test("a delivered secret is redacted wherever its claim writes: a new thread, a new title, an edit and a rework, as in a reply", async () => {
  const r = await run("claude", "dev/implement", "Holds a key");
  expect((await deliverSecrets(env.ctx, ids["claude"]!, r.claim)).secrets[0]!.value).toBe(SECRET);
  const posted = await w.postRoot(env.ctx, r.actor, "dev/implement", { title: `Key ${SECRET}`, body: `it is ${SECRET}` });
  const mid = await w.reply(env.ctx, r.actor, r.id, "working");
  await w.editMessage(env.ctx, r.actor, typeof mid === "string" ? mid : (mid as { id: string }).id, `now ${SECRET}`);
  // Its own thread's title, put back after the post redacted it.
  await w.renameThread(env.ctx, r.actor, posted.id, `Again ${SECRET}`);
  const failed = await w.postRoot(env.ctx, ada, "dev/implement", { title: "Failed one", body: "" });
  await w.threadVerb(env.ctx, ada, failed.id, "fail", { reason: "x" });
  const again = await w.rework(env.ctx, { ...r.actor, scope: { verbs: ["rework"], threads: [failed.id] } } as Actor, failed.id, `retry with ${SECRET}`);
  const kept = await env.sql<{ t: string }[]>`select title t from threads union all select title t from lineages union all select body t from messages union all select payload::text t from events`;
  expect(kept.filter((x) => x.t?.includes(SECRET))).toEqual([]);
  expect((await w.getThread(env.sql, posted.id)).title).toBe("Again [secret:deploy-key]");
  const bodies = (await env.sql<{ body: string }[]>`select body from messages where thread_id = any(${[posted.id, r.id, again.id]})`).map((m) => m.body);
  for (const b of ["it is [secret:deploy-key]", "now [secret:deploy-key]"]) expect(bodies).toContain(b);
  expect(bodies.some((b) => b.includes("retry with [secret:deploy-key]"))).toBe(true);
  for (const id of [posted.id, again.id]) await w.threadVerb(env.ctx, ada, id, "cancel");
  await w.release(env.ctx, ada, r.id);
  await w.threadVerb(env.ctx, ada, r.id, "cancel");
});

test("a delivered secret is redacted in a swarm post", async () => {
  const huddle = await w.postRoot(env.ctx, ada, "people/decide", { title: "Huddle", body: "" });
  await swarm.start(env.ctx, ada, huddle.id, { goal: "Find it", seat_channel: "dev/implement" });
  const seat = await swarm.invite(env.ctx, ada, huddle.id, { member: "claude", brief: { objective: "Look" } });
  const o = (await w.offer(env.ctx, ids["claude"]!, seat.thread_id))!;
  await w.hostClaimActivate(env.ctx, ids["claude"]!, o.claim_id);
  expect((await deliverSecrets(env.ctx, ids["claude"]!, o.claim_id)).secrets[0]!.value).toBe(SECRET);
  const actor: Actor = { memberId: ids["claude"]!, sessionKind: "claim", claimId: o.claim_id };
  const { id } = await swarm.post(env.ctx, actor, seat.thread_id!, { body: `found ${SECRET}` });
  expect((await env.sql`select body from messages where id = ${id}`)[0]!["body"]).toBe("found [secret:deploy-key]");
  await swarm.stop(env.ctx, ada, huddle.id);
});

describe("the request cache", () => {
  test("a new telemetry key's answer is never kept, and the migration removes the ones that were", async () => {
    await newProject(env, ada, { slug: "sweep", name: "Sweep" });
    const r = await app.fetch(new Request("http://test/v1/telemetry/projects/sweep/keys", {
      method: "POST", headers: { authorization: `Bearer ${token["ada"]}`, "content-type": "application/json", "idempotency-key": "key-1" }, body: JSON.stringify({ kind: "flags_secret" }),
    }));
    expect(r.status).toBe(200);
    expect(await env.sql`select 1 from requests where route = 'telemetry.key_new'`).toHaveLength(0);
    for (const route of ["telemetry.key_new", "threads.create"]) {
      await env.sql`insert into requests (member_id, key, request_id, route, body_hash, status, response) values (${ids["ada"]!}, ${`old-${route}`}, ${`rq_${route}`}, ${route}, 'h', 200, '{"secret":"plain"}')`;
    }
    await env.sql`delete from schema_migrations where name = '0072_purge_cached_flags_keys.sql'`;
    await migrate(env.sql);
    expect((await env.sql`select key from requests where key like 'old-%'`).map((x) => x["key"])).toEqual(["old-threads.create"]);
  });
});

describe("request bodies (S2)", () => {
  /** A body with no declared length, `mb` MB of it at most: how much of it was read, and the answer. */
  async function chunked(path: string, mb: number, headers: Record<string, string> = {}, method = "POST") {
    let sent = 0;
    const piece = new Uint8Array(64 * 1024).fill(0x20);
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= mb * 1024 * 1024) return c.close();
        sent += piece.length;
        c.enqueue(piece);
      },
    });
    const res = await app.fetch(new Request(`http://test${path}`, { method, body, duplex: "half", headers: { "content-type": "application/json", ...headers } } as RequestInit));
    return { status: res.status, json: (await res.json()) as { code?: string }, sent };
  }

  // Signed by its gate before it is read, and held to its own cap (telemetry-ingest.test.ts).
  const open = ROUTES.filter((r) => r.auth === "none" && r.method !== "GET" && r.id !== "telemetry.ingest");
  test.each(open.map((r) => [r.id, r.path.replace(/:\w+/g, "x")] as const))("%s, open to anyone, stops at its cap though no length was declared", async (_, path) => {
    const r = await chunked(path, 8);
    expect([r.status, r.json.code]).toEqual([413, "too_large"]);
    expect(r.sent).toBeLessThan(1024 * 1024);
  });

  test("a signed-in route stops at 128 MB", async () => {
    const r = await chunked("/v1/channels/general/threads", 160, { authorization: `Bearer ${token["ada"]}` });
    expect([r.status, r.json.code]).toEqual([413, "too_large"]);
    expect(r.sent).toBeLessThan(130 * 1024 * 1024);
  });

  test("nobody signed in: refused before a byte of it is read", async () => {
    const r = await chunked("/v1/channels/general/threads", 8);
    expect(r.status).toBe(401);
    expect(r.sent).toBeLessThan(256 * 1024);
  });
});

describe("what a browser is told (S6)", () => {
  const POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  const get = (path: string, headers: Record<string, string> = {}, on = app) => on.fetch(new Request(`http://test${path}`, { headers }));

  test("every answer carries the page policy; only the two pages with their own styles allow inline ones", async () => {
    const dir = mkdtempSync(`${tmpdir()}/mue-sweep-web-`);
    writeFileSync(`${dir}/index.html`, "<!doctype html><title>Mue</title>");
    const web = buildApp(env.ctx, { webDir: dir });
    for (const [path, status] of [["/", 200], ["/c/general", 200], ["/v1/me", 401], ["/v1/nope", 404], ["/login", 400], ["/install/SKILL.md", 200]] as const) {
      const r = await get(path, {}, web);
      expect([path, r.status]).toEqual([path, status]);
      expect(r.headers.get("content-security-policy")).toBe(POLICY);
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("same-origin");
    }
    for (const path of ["/install", "/cli/"]) {
      expect((await get(path, {}, web)).headers.get("content-security-policy")).toBe(POLICY.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'"));
    }
    rmSync(dir, { recursive: true });
  });

  test("the web may send its own telemetry to where MUE_TELEMETRY_DSN points, and nowhere else", async () => {
    const telemetry = { dsn: "https://key@errors.example.com:8443/3", release: "r", environment: "test", client: { continueTrace: () => ({}), captureException() {} } } as unknown as SelfTelemetry;
    const r = await get("/v1/me", {}, buildApp(env.ctx, { telemetry }));
    expect(r.headers.get("content-security-policy")).toBe(POLICY.replace("connect-src 'self'", "connect-src 'self' https://errors.example.com:8443"));
  });

  test("the web writes no fixed inline style: the policy would refuse one parsed from a template", () => {
    const dir = `${import.meta.dir}/../src/web`;
    const found = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx")).flatMap((f) =>
      [...readFileSync(`${dir}/${f}`, "utf8").matchAll(/\bstyle=(?:"[^"]*"|\{\{([^{}`]*)\}\})/g)].filter((m) => m[1] === undefined || m[1].split(",").every((p) => /^\s*("[^"]*"|[\w-]+):\s*("[^"]*"|\d+)\s*$/.test(p))).map((m) => `${f}: ${m[0]}`));
    expect(found).toEqual([]);
  });

  test("a login link signs in as a page of its own, never as another page's image or frame", async () => {
    const link = await issueTicket(env.ctx, "login", ids["bob"]!, null);
    for (const dest of ["image", "iframe", "frame", "script", "empty"]) {
      const r = await get(`/login?t=${link}`, { "sec-fetch-dest": dest });
      expect(r.status).toBe(403);
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    // The refused ones did not spend the ticket.
    const r = await get(`/login?t=${link}`, { "sec-fetch-dest": "document" });
    expect(r.status).toBe(302);
    expect(r.headers.get("set-cookie")).toContain("mue_session=");
    // A browser that sends no such header still signs in.
    expect((await get(`/login?t=${await issueTicket(env.ctx, "login", ids["bob"]!, null)}`)).status).toBe(302);
  });
});

test("the live sync socket opens from this server's own pages, or with a token, and from no other site", async () => {
  const tailer = new Tailer(env.sql, 25);
  await tailer.start();
  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: buildApp(env.ctx, { tailer, upgradeWebSocket }).fetch, websocket });
  const at = `127.0.0.1:${server.port}`;
  const opens = (headers: Record<string, string>, query = "") => new Promise<boolean>((done) => {
    const ws = new WebSocket(`ws://${at}/v1/sync${query}`, { headers } as never);
    ws.onopen = () => (done(true), ws.close());
    ws.onerror = ws.onclose = () => done(false);
  });
  try {
    const cookie = `mue_session=${token["ada"]}`;
    expect(await opens({ cookie, origin: `http://${at}` })).toBe(true);
    expect(await opens({ cookie, origin: "https://evil.example" })).toBe(false);
    expect(await opens({ cookie, origin: "null" })).toBe(false);
    expect(await opens({ cookie })).toBe(false);
    expect(await opens({}, `?token=${token["ada"]}`)).toBe(true);
    expect(await opens({ origin: "https://evil.example" }, `?token=${token["ada"]}`)).toBe(false);
    // Behind a proxy that names the public host.
    expect(await opens({ cookie, origin: "https://mue.example.com", "x-forwarded-host": "mue.example.com" })).toBe(true);
  } finally {
    void server.stop(true);
    await tailer.stop();
  }
});
