// Live previews (ADR 0022), the server's half: which domain may serve them, who sees and stops one, what a wrapper may
// record, and that a preview never outlives its thread, its wrapper or its limits on the record.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { bunTooOld, previewDomain } from "../src/domain/previews.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { tx } from "../src/server/db.ts";
import { buildApp } from "../src/server/http.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

test("previews need Bun 1.4.4", () => {
  for (const ok of ["1.4.4", "1.4.5", "1.4.10", "1.5.0", "2.0.0", "1.4.5-canary.1"]) expect([ok, bunTooOld(ok)]).toEqual([ok, null]);
  for (const no of ["1.3.3", "1.3.14", "1.4.0", "1.4.3", "0.9.9"]) expect(bunTooOld(no)).toBe(`live previews need Bun 1.4.4 or later, and this is ${no}`);
});

test("MUE_PREVIEW_DOMAIN must be a host name on another registrable domain than Mue's", () => {
  const at = (domain: string | undefined, url = "https://mue.example.com") => previewDomain(domain, url);
  expect(at(undefined)).toEqual({ domain: null });
  expect(at("  ")).toEqual({ domain: null });
  expect(at(" Mue-Previews.dev ")).toEqual({ domain: "mue-previews.dev" });
  expect(at("previews.example.org")).toEqual({ domain: "previews.example.org" });
  expect(at("preview.localhost", "http://127.0.0.1:7420")).toEqual({ domain: "preview.localhost" });
  expect(at("bar.co.uk", "https://mue.foo.co.uk")).toEqual({ domain: "bar.co.uk" });
  for (const same of ["mue.example.com", "preview.example.com", "example.com", "a.preview.mue.example.com"]) expect(at(same).problem).toContain("shares a registrable domain");
  expect(at("p.foo.co.uk", "https://mue.foo.co.uk").problem).toContain("shares a registrable domain");
  for (const bad of ["https://p.dev", "*.p.dev", "p.dev:443", "previews", "127.0.0.1", "-p.dev", "p..dev"]) expect(at(bad).problem).toContain("is not a domain name");
});

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: Actor;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const RUN = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
const member = (key: string, kind: string, extra = "") => `id: mb_01psv${key.padEnd(21, "0")}\nname: ${key}\nkind: ${kind}\nrole: member\n${extra}`;

async function call(who: string, method: string, path: string, body: unknown = {}) {
  const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${tokens[who] ?? who}`, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) }));
  return { status: res.status, json: (await res.json()) as any };
}
const post = (who: string, path: string, body?: unknown) => call(who, "POST", path, body);

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, {
    // mgr manages the agent; own starts the work; adm administers the channel; opr is an operator who cannot read it;
    // rdr only reads it; out sees nothing of it.
    "people/members/mgr.yaml": member("mgr", "human"),
    "people/members/own.yaml": member("own", "human"),
    "people/members/adm.yaml": member("adm", "human"),
    "people/members/opr.yaml": member("opr", "human", "capabilities: [operator]\n"),
    "people/members/rdr.yaml": member("rdr", "human"),
    "people/members/out.yaml": member("out", "human"),
    "people/members/bot.yaml": member("bot", "agent", "manager: mgr\n"),
    "people/members/bot2.yaml": member("bot2", "agent"),
    "channels/psv/channel.yaml": `schema: 1\nid: ch_01psv${"psv".padEnd(21, "0")}\ntitle: psv\nprocess:\n  run: ${JSON.stringify(RUN)}\n  exits:\n    done: { kind: settle, summary: { required: false } }\naccess:\n  grants:\n    read: [member:rdr, member:own, member:bot]\n    post: [member:own]\n    admin: [member:adm]\n    work: [member:bot, member:bot2]\n`,
  }, "previews");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const snap = await active(env.ctx);
  for (const m of ["ada", "mgr", "own", "adm", "opr", "rdr", "out", "bot", "bot2"]) {
    ids[m] = snap.byHandle.get(m)!;
    tokens[m] = await createSession(env.ctx, ids[m], "cli");
  }
  for (const m of ["bot", "bot2"]) {
    tokens[`${m}:host`] = await createSession(env.ctx, ids[m]!, "host");
    expect((await post(`${m}:host`, "/v1/host/hello", HELLO)).status).toBe(200);
  }
});
afterAll(() => env.close());
beforeEach(() => void (env.ctx.previewDomain = "previews.test"));
const HELLO = { version: "test", workspaces: ["monorepo"], runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }], capacity: 50, previews: 2 };

/** A thread of @own's, claimed by `bot`'s wrapper: its claim, and the claim's own token. */
async function claimed(o: { untrusted?: boolean; host?: string } = {}) {
  const th = await w.postRoot(env.ctx, { memberId: ids["own"]!, sessionKind: "cli" }, "psv", { title: "Secret plan", body: "" });
  if (o.untrusted) await env.sql`update threads set trust = 'untrusted' where id = ${th.id}`;
  const of = (await post(o.host ?? "bot:host", "/v1/host/offer", { wait_ms: 0, thread: th.id })).json;
  expect(of.claim_id).toBeString();
  expect((await post(o.host ?? "bot:host", `/v1/claims/${of.claim_id}/activate`)).status).toBe(200);
  return { thread: th.id, claim: of.claim_id as string, token: of.claim_token as string };
}
async function live(c: { claim: string }, extra: Record<string, unknown> = { title: "The page", notes: "Click **Save**" }) {
  const r = await post("bot:host", "/v1/host/previews", { claim_id: c.claim, ...extra });
  expect(r.status).toBe(200);
  expect((await post("bot:host", `/v1/host/previews/${r.json.id}`, { state: "live", port: 47_010 })).status).toBe(200);
  return r.json.id as string;
}
const row = async (id: string) => (await env.sql<{ state: string; ended_reason: string | null; notes: string | null; stopped_by: string | null }[]>`select state, ended_reason, notes, stopped_by from previews where id = ${id}`)[0]!;
const listed = async (who: string, id: string) => ((await call(who, "GET", "/v1/previews")).json.previews as any[]).find((p) => p.id === id);
const beat = async (running: string[], who = "bot:host") => (await post(who, "/v1/host/heartbeat", { claims: [], previews: running })).json.previews;

describe("who sees and stops a preview (D2)", () => {
  test("the lineage owner, the agent's managers, channel admins, operators and admins see it; the last two stop it", async () => {
    const c = await claimed();
    const id = await live(c);
    for (const who of ["ada", "mgr", "own", "adm", "opr"]) {
      const p = await listed(who, id);
      expect([who, p?.can_stop]).toEqual([who, who === "ada" || who === "opr"]);
      expect(p).toMatchObject({ thread: c.thread, state: "live", port: 47_010, agent: "bot", wrapper: "bot" });
      // What was written goes to those who read the thread's channel; an operator who does not still identifies it.
      expect([who, p.title, p.notes_md, p.thread_title]).toEqual(who === "opr" ? [who, null, null, null] : [who, "The page", "Click **Save**", "Secret plan"]);
    }
    for (const who of ["rdr", "out", "bot2"]) {
      expect(await listed(who, id)).toBeUndefined();
      expect((await post(who, `/v1/previews/${id}/stop`)).status).toBe(404);
    }
    for (const who of ["mgr", "own", "adm"]) expect((await post(who, `/v1/previews/${id}/stop`)).status).toBe(403);
    expect((await row(id)).state).toBe("live");
    expect((await post("opr", `/v1/previews/${id}/stop`)).json).toEqual({ id, state: "stopping" });
    expect(await row(id)).toMatchObject({ state: "stopping", ended_reason: "person", stopped_by: ids["opr"]! });
    expect(await listed("ada", id)).toMatchObject({ state: "stopping", ended_reason: "person", can_stop: false });
    // Its wrapper hears of it on its next beat, by ID, and confirms; the reason stays the one that ended it.
    expect(await beat([id])).toEqual({ on: true, stop: [{ id, reason: "person" }] });
    await post("bot:host", `/v1/host/previews/${id}`, { state: "ended", reason: "exited" });
    expect(await row(id)).toMatchObject({ state: "ended", ended_reason: "person" });
    expect(await listed("ada", id)).toBeUndefined();
  });

  test("an untrusted thread's preview shows only to its lineage owner, admins and operators", async () => {
    const id = await live(await claimed({ untrusted: true }));
    const see = await Promise.all(["ada", "own", "opr", "mgr", "adm", "rdr"].map(async (who) => [who, !!(await listed(who, id))]));
    expect(Object.fromEntries(see)).toEqual({ ada: true, own: true, opr: true, mgr: false, adm: false, rdr: false });
  });

  test("a thread that becomes untrusted after the start hides its preview from managers and channel admins", async () => {
    const c = await claimed();
    const id = await live(c);
    const see = async () => Object.fromEntries(await Promise.all(["ada", "own", "opr", "mgr", "adm"].map(async (who) => [who, !!(await listed(who, id))])));
    expect(await see()).toEqual({ ada: true, own: true, opr: true, mgr: true, adm: true });
    await env.sql`update threads set trust = 'untrusted' where id = ${c.thread}`; // as mail on it does
    expect(await see()).toEqual({ ada: true, own: true, opr: true, mgr: false, adm: false });
  });

  test("a claim sees its own thread's previews only", async () => {
    const a = await claimed();
    const b = await claimed();
    const id = await live(a);
    expect(await listed(a.token, id)).toMatchObject({ id, can_stop: false });
    expect(await listed(b.token, id)).toBeUndefined();
  });
});

describe("a preview on its thread", () => {
  const onThread = async (who: string, thread: string) => (await call(who, "GET", `/v1/threads/${thread}`)).json.previews;

  test("the thread lists its own open previews as `mue previews` does, to whoever sees them", async () => {
    const c = await claimed();
    const other = await live(await claimed());
    const id = await live(c);
    for (const who of ["ada", "mgr", "own", "adm", c.token]) expect(await onThread(who, c.thread)).toEqual([await listed(who, id)]);
    // A reader of the thread hears of it once it is shared.
    expect(await onThread("rdr", c.thread)).toEqual([]);
    await post("own", `/v1/previews/${id}/share`);
    expect(await onThread("rdr", c.thread)).toEqual([await listed("rdr", id)]);
    expect((await onThread("rdr", c.thread))[0]).toMatchObject({ notes_md: "Click **Save**", can_open: true, can_stop: false });
    expect(await listed("ada", other)).toBeDefined();
    await post("bot:host", `/v1/host/previews/${id}`, { state: "ended", reason: "agent" });
    expect(await onThread("ada", c.thread)).toEqual([]);
  });

  test("with previews off it shows none", async () => {
    const c = await claimed();
    await live(c);
    delete env.ctx.previewDomain;
    expect(await onThread("ada", c.thread)).toEqual([]);
  });

  test("changed notes tell the thread's readers to look again", async () => {
    const c = await claimed();
    const id = await live(c);
    expect((await post("bot:host", `/v1/host/previews/${id}`, { notes: "Now try **Undo**" })).status).toBe(200);
    expect((await onThread("own", c.thread))[0].notes_md).toBe("Now try **Undo**");
    const [e] = await env.sql`select thread_id, channel_id, payload from events where kind = 'preview.notes' and payload->>'preview' = ${id}`;
    expect(e).toMatchObject({ thread_id: c.thread, channel_id: `ch_01psv${"psv".padEnd(21, "0")}`, payload: { preview: id } });
  });
});

describe("who opens, shares and revokes a preview (D2)", () => {
  const act = (who: string, id: string, verb: "share" | "revoke", body?: unknown) => post(who, `/v1/previews/${id}/${verb}`, body);
  const open = async (who: string, id: string) => {
    const r = await app.fetch(new Request(`http://test/v1/previews/${id}/open`, { headers: { authorization: `Bearer ${tokens[who] ?? who}` } }));
    return r.status === 302 ? new URL(r.headers.get("location")!).host : r.status;
  };
  const every = async <T>(who: string[], f: (who: string) => Promise<T>) => Object.fromEntries(await Promise.all(who.map(async (x) => [x, await f(x)])));
  const can = (who: string) => async (id: string) => {
    const p = await listed(who, id);
    return p ? [p.can_open, p.can_share, p.can_revoke] : null;
  };

  test("its default viewers do all three; sharing lets the thread's readers open it, and only that", async () => {
    const c = await claimed();
    const id = await live(c);
    const at = `${id.replace("_", "-")}.previews.test`;
    const people = ["ada", "mgr", "own", "adm", "opr", "rdr", "out", "bot2"];
    expect(await every(people, (who) => open(who, id))).toEqual({ ada: at, mgr: at, own: at, adm: at, opr: at, rdr: 404, out: 404, bot2: 404 });
    expect(await every(["rdr", "out", "bot2"], async (who) => (await act(who, id, "share")).status)).toEqual({ rdr: 404, out: 404, bot2: 404 });
    for (const who of ["ada", "mgr", "own", "adm", "opr"]) {
      expect(await can(who)(id)).toEqual([true, true, true]);
      expect((await act(who, id, "share")).json).toEqual({ id, shared: true });
      expect((await act(who, id, "share", { undo: true })).json).toEqual({ id, shared: false });
    }
    expect((await act("own", id, "share")).status).toBe(200);
    expect(await every(["rdr", "out", "bot2"], (who) => open(who, id))).toEqual({ rdr: at, out: 404, bot2: 404 });
    expect(await listed("rdr", id)).toMatchObject({ title: "The page", shared: true, can_open: true, can_share: false, can_revoke: false, can_stop: false, url_open: `${env.ctx.publicUrl}/v1/previews/${id}/open` });
    for (const verb of ["share", "revoke"] as const) expect((await act("rdr", id, verb)).status).toBe(403);
    // Revoke undoes the sharing too, and leaves the process: `stop` ends that.
    expect((await act("adm", id, "revoke")).json).toEqual({ id, shared: false });
    expect(await open("rdr", id)).toBe(404);
    expect(await env.sql`select 1 from preview_viewers where preview_id = ${id}`).toHaveLength(0);
    expect((await row(id)).state).toBe("live");
    const kinds = await env.sql<{ kind: string }[]>`select kind from events where payload->>'preview' = ${id} and kind ~ '(shared|revoked)' order by id`;
    expect(kinds.map((e) => e.kind)).toEqual([...Array(5).fill(["preview.shared", "preview.unshared"]).flat(), "preview.shared", "preview.revoked"]);
  });

  test("never with a claim, or a lead's session, whoever's it is", async () => {
    const c = await claimed();
    const id = await live(c);
    await act("own", id, "share");
    expect(await open(c.token, id)).toBe(403);
    for (const verb of ["share", "revoke"] as const) expect((await act(c.token, id, verb)).status).toBe(403);
    expect(await listed(c.token, id)).toMatchObject({ can_open: false, can_share: false, can_revoke: false });
    expect((await row(id)).state).toBe("live");
    // The agent's own session on its wrapper is not a person's either.
    expect(await open("bot:host", id)).toBe(403);
  });

  test("an untrusted thread's opens for its lineage owner and installation admins only, and is not shared", async () => {
    const started = await live(await claimed({ untrusted: true }));
    const c = await claimed();
    const tainted = await live(c);
    await act("own", tainted, "share");
    await env.sql`update threads set trust = 'untrusted' where id = ${c.thread}`; // as mail on it does
    for (const id of [started, tainted]) {
      const at = `${id.replace("_", "-")}.previews.test`;
      expect(await every(["ada", "own", "opr", "mgr", "adm", "rdr"], (who) => open(who, id))).toEqual({ ada: at, own: at, opr: 403, mgr: 404, adm: 404, rdr: 404 });
      for (const who of ["ada", "own"]) {
        expect(await can(who)(id)).toEqual([true, false, true]);
        expect(await act(who, id, "share")).toMatchObject({ status: 409, json: { code: "untrusted_thread" } });
      }
      expect(await can("opr")(id)).toEqual([false, false, false]);
      for (const verb of ["share", "revoke"] as const) expect((await act("opr", id, verb)).status).toBe(403);
      expect((await act("own", id, "revoke")).status).toBe(200);
    }
  });

  test("only a live one opens, and none with previews off", async () => {
    const c = await claimed();
    const { json } = await post("bot:host", "/v1/host/previews", { claim_id: c.claim });
    expect(await open("own", json.id)).toBe(409);
    expect(await listed("own", json.id)).toMatchObject({ state: "starting", url_open: null, can_open: false });
    const id = await live(c);
    delete env.ctx.previewDomain;
    expect(await open("own", id)).toBe(409);
    expect(await listed("own", id)).toMatchObject({ url_open: null, can_open: false });
    env.ctx.previewDomain = "previews.test";
    await post("opr", `/v1/previews/${id}/stop`);
    expect(await open("own", id)).toBe(409);
    await post("bot:host", `/v1/host/previews/${id}`, { state: "ended", reason: "person" });
    expect(await open("own", id)).toBe(404);
  });
});

describe("what a wrapper records", () => {
  test("with MUE_PREVIEW_DOMAIN unset nothing starts, and hello, beat and me say so", async () => {
    const c = await claimed();
    const id = await live(c);
    delete env.ctx.previewDomain;
    const r = await post("bot:host", "/v1/host/previews", { claim_id: c.claim });
    expect(r).toMatchObject({ status: 409, json: { code: "previews_off" } });
    expect(r.json.title).toContain("MUE_PREVIEW_DOMAIN");
    expect((await post("bot:host", "/v1/host/hello", HELLO)).json.previews).toBe(false);
    expect(await beat([id])).toEqual({ on: false, stop: [{ id, reason: "off" }] });
    expect((await call("ada", "GET", "/v1/previews")).json.enabled).toBe(false);
    expect((await call("ada", "GET", "/v1/me")).json.can.previews).toBe(false);
    env.ctx.previewDomain = "previews.test";
    expect((await post("bot:host", "/v1/host/hello", HELLO)).json.previews).toBe(true);
    expect((await call("out", "GET", "/v1/me")).json.can.previews).toBe(true);
  });

  test("only for its own live agent claim, only its own previews, only a port in the range", async () => {
    const c = await claimed();
    expect((await post("bot2:host", "/v1/host/previews", { claim_id: c.claim })).status).toBe(404);
    expect((await post("ada", "/v1/host/previews", { claim_id: c.claim })).status).toBe(403);
    expect((await post(c.token, "/v1/host/previews", { claim_id: c.claim })).status).toBe(403);
    expect((await post("bot:host", "/v1/host/previews", { claim_id: c.claim, title: "x".repeat(121) })).status).toBe(422);
    expect((await post("bot:host", "/v1/host/previews", { claim_id: c.claim, notes: 5 })).status).toBe(422);
    const { json } = await post("bot:host", "/v1/host/previews", { claim_id: c.claim });
    const report = (body: unknown, who = "bot:host") => post(who, `/v1/host/previews/${json.id}`, body);
    expect((await report({ state: "live", port: 47_001 }, "bot2:host")).status).toBe(404);
    for (const port of [22, 5432, 46_999, 48_000, "47001", undefined]) expect((await report({ state: "live", port })).status).toBe(422);
    expect((await report({ state: "ended", reason: "because" })).status).toBe(422);
    expect((await row(json.id)).state).toBe("starting");
    expect((await report({ notes: "new" })).status).toBe(200);
    expect((await row(json.id)).notes).toBe("new");
    await w.exitThread(env.ctx, { memberId: ids["bot"]!, sessionKind: "claim", claimId: c.claim }, c.thread, { exit: "done" });
    expect(await post("bot:host", "/v1/host/previews", { claim_id: c.claim })).toMatchObject({ status: 409, json: { code: "claim_superseded" } });
    // The thread settled while the preview started: it does not go live, and the wrapper is told why.
    expect(await report({ state: "live", port: 47_001 })).toMatchObject({ status: 409, json: { code: "preview_ended", reason: "thread_settled" } });
    expect((await report({ state: "ended", reason: "start_failed" })).status).toBe(200);
    expect(await row(json.id)).toMatchObject({ state: "ended", ended_reason: "thread_settled" });
    expect((await report({ notes: "late" })).status).toBe(409);
  });

  test("a thread that settles as its preview starts never leaves it open", async () => {
    for (let i = 0; i < 8; i++) {
      const c = await claimed();
      const [r] = await Promise.all([
        post("bot:host", "/v1/host/previews", { claim_id: c.claim }),
        w.exitThread(env.ctx, { memberId: ids["bot"]!, sessionKind: "claim", claimId: c.claim }, c.thread, { exit: "done" }),
      ]);
      expect([200, 409]).toContain(r.status);
      expect(await env.sql`select 1 from previews where thread_id = ${c.thread} and state in ('starting', 'live')`).toHaveLength(0);
    }
  });
});

describe("the record closes when nothing can run it", () => {
  test("a person's claim leaves it; a beat that no longer names it, or limits its wrapper never reported, end it", async () => {
    const c = await claimed();
    const id = await live(c);
    await w.release(env.ctx, ada, c.thread);
    await w.claim(env.ctx, ada, c.thread);
    expect((await row(id)).state).toBe("live");
    expect(await beat([])).toEqual({ on: true, stop: [] });
    expect((await row(id)).state).toBe("live"); // too young to be sure
    expect(await beat(["pv_nobody", id])).toEqual({ on: true, stop: [{ id: "pv_nobody", reason: "unknown" }] });
    await env.sql`update previews set started_at = now() - interval '6 minutes' where id = ${id}`;
    await post("bot:host", "/v1/host/heartbeat", { claims: [] }); // a probe says nothing about previews
    await beat([], "bot2:host"); // nor does another wrapper's
    expect((await row(id)).state).toBe("live");
    await beat([]);
    expect(await row(id)).toMatchObject({ state: "ended", ended_reason: "wrapper_lost" });

    const idle = await live(await claimed());
    const hard = await live(await claimed());
    await env.sql`update previews set last_used_at = now() - interval '124 minutes' where id = ${idle}`;
    await env.sql`update previews set expires_at = now() - interval '4 minutes' where id = ${hard}`;
    await w.sweep(env.ctx);
    expect([(await row(idle)).state, (await row(hard)).state]).toEqual(["live", "live"]); // its wrapper's to end first
    await env.sql`update previews set last_used_at = now() - interval '126 minutes' where id = ${idle}`;
    await env.sql`update previews set expires_at = now() - interval '6 minutes' where id = ${hard}`;
    await w.sweep(env.ctx);
    expect([(await row(idle)).ended_reason, (await row(hard)).ended_reason]).toEqual(["idle", "expired"]);
  });

  test("its thread's next claim on another wrapper ends it, one on its own does not", async () => {
    const c = await claimed();
    const id = await live(c);
    const again = async (host: string) => {
      await w.release(env.ctx, ada, c.thread);
      const { json } = await post(host, "/v1/host/offer", { wait_ms: 0, thread: c.thread });
      expect((await post(host, `/v1/claims/${json.claim_id}/activate`)).status).toBe(200);
    };
    await again("bot:host");
    expect((await row(id)).state).toBe("live");
    await again("bot2:host");
    expect(await row(id)).toMatchObject({ state: "stopping", ended_reason: "claimed_elsewhere" });
  });

  test("a pruned wrapper's previews are over at once, and it starts no more", async () => {
    const c = await claimed();
    const id = await live(c);
    try {
      await tx(env.sql, async (t) => w.pruneWrapper(env.ctx, t, await active(env.ctx, t), ids["bot"]!, "kicked", ada.memberId));
      expect(await row(id)).toMatchObject({ state: "ended", ended_reason: "wrapper_stopped" });
      const kinds = await env.sql<{ kind: string }[]>`select kind from events where payload->>'preview' = ${id} order by id`;
      expect(kinds.map((e) => e.kind)).toEqual(["preview.starting", "preview.live", "preview.ended"]);
    } finally {
      await env.sql`update hosts set pruned_at = null, draining_at = null where id = ${ids["bot"]!}`;
    }
  });
});
