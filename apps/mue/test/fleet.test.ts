// Fleet wrappers (ADR 0014): a worker class's identical, ephemeral wrappers enrol with one reusable class token, each a
// machine of its own (advert, drain, capacity, affinity, claims) acting with the class agent's authority, and vanish
// when they stop, are kicked, their token is revoked with --live, or go unheard for offline_after.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { leadAssignment, type Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import { createSession, issueTicket, LEAD_DEVICE } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { migrate, tx } from "../src/server/db.ts";
import { buildApp } from "../src/server/http.ts";
import * as people from "../src/server/people.ts";
import { slidingWindow } from "../src/server/ratelimit.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let ada: Actor;
const tokens: Record<string, string> = {};
const id = (handle: string) => env.snap.byHandle.get(handle)!;

const member = (key: string, kind: string, extra = "") =>
  `id: mb_01flt${key.padEnd(21, "0")}\nname: ${key}\nkind: ${kind}\nrole: member\nteams: [${kind === "agent" ? "agents" : "people"}]\n${extra}`;
const RUN = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
const channel = (key: string, onLost: string) =>
  `schema: 1\nid: ch_01flt${key.padEnd(21, "0")}\ntitle: ${key}\nprocess:\n  run: ${JSON.stringify(RUN)}\n  exits:\n    done: { kind: settle }\n    question: { kind: wait, ask: { pattern: question, to: owner, options: optional } }\nops:\n  on_lost: ${onLost}\naccess:\n  grants:\n    read: [member:qa-worker, member:lena]\n    work: [member:qa-worker]\n`;
const ADVERT = { version: "test", workspaces: ["monorepo"], runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] };

/** `peer`: the socket address Bun.serve's `requestIP` would give (none: as `app.fetch` without a server). */
async function call(method: string, path: string, body?: unknown, auth = tokens["ada"]!, headers: Record<string, string> = {}, peer?: string) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method,
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), peer ? { requestIP: () => ({ address: peer, family: "IPv4", port: 1 }) } : undefined);
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

const rotate = (as = "ada", handle = "qa-worker") => call("POST", `/v1/fleet/${handle}/rotate`, {}, tokens[as]);
const revoke = (live: boolean, as = "ada") => call("POST", "/v1/fleet/qa-worker/revoke", { live }, tokens[as]);
let clients = 0;
/** Enrol with a class token; each test's failures count against its own client (the limiter is per client). */
const enrol = (classToken: string, name?: string, client = `test-${clients}`) =>
  call("POST", "/v1/host/enrol", { class_token: classToken, instance_id: "i-test", ...(name ? { name } : {}) }, "", { "x-forwarded-for": client });
const hello = (host: string, capacity = 1) => call("POST", "/v1/host/hello", { ...ADVERT, capacity }, host);
const offer = (host: string, extra: Record<string, unknown> = {}) => call("POST", "/v1/host/offer", { wait_ms: 0, ...extra }, host);
const post = (title: string, ch = "qa") => w.postRoot(env.ctx, ada, ch, { title, body: "" });
const hostRow = async (hostId: string) => (await env.sql<{ member_id: string; ephemeral: boolean; leads: boolean; draining_at: Date | null; pruned_at: Date | null; name: string | null }[]>`
  select member_id, ephemeral, leads, draining_at, pruned_at, name from hosts where id = ${hostId}`)[0];
const claimRow = async (claimId: string) => (await env.sql<{ status: string; end_reason: string | null; host_id: string }[]>`select status, end_reason, host_id from claims where id = ${claimId}`)[0]!;
const qaMember = async (as = "ada") => (await call("GET", "/v1/members", undefined, tokens[as])).json["members"].find((m: any) => m.handle === "qa-worker");
const activate = async (claimId: string, host: string) => expect((await call("POST", `/v1/claims/${claimId}/activate`, {}, host)).status).toBe(200);
const terminate = (host: string) => call("POST", "/v1/host/bye", { reason: "terminate" }, host);
/** Let the sweeper find `hostId` unheard for longer than the class's offline_after (1h), and run it. */
async function sweepGone(hostId: string) {
  await env.sql`update hosts set last_seen_at = now() - interval '61 minutes' where id = ${hostId}`;
  await w.sweep(env.ctx);
}
/** The class's wrappers and their host sessions, to see that a refused enrolment wrote neither. */
const machines = async () => (await env.sql<{ hosts: number; sessions: number }[]>`
  select (select count(*)::int from hosts where member_id = ${id("qa-worker")}) hosts,
         (select count(*)::int from sessions s join hosts h on h.id = s.host_id where h.member_id = ${id("qa-worker")}) sessions`)[0]!;

async function until(ok: () => Promise<boolean>) {
  for (let i = 0; i < 500; i++) {
    if (await ok()) return;
    await Bun.sleep(10);
  }
  throw new Error("timed out");
}

/**
 * Hold the class's member row from a third transaction, start `first`, then `second`, see both wait on that lock in
 * pg_stat_activity, then let go: `second` runs after `first` committed, as when it was queued behind it.
 */
async function queuedBehind<A, B>(first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  let release!: () => void;
  let locked!: () => void;
  const held = new Promise<void>((r) => (locked = r));
  const side = env.sql.begin(async (t) => {
    await t`select 1 from members where id = ${id("qa-worker")} for update`;
    locked();
    await new Promise<void>((r) => (release = r));
  });
  await held;
  const waiting = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock' and query ilike '%from members where id = $1 for update%'`)[0]!.n;
  const a = first();
  await until(async () => (await waiting()) === 1);
  const b = second();
  await until(async () => (await waiting()) === 2);
  release();
  await side;
  return [await a, await b];
}

/** A fresh class token and `n` enrolled, hello'd wrappers: their host tokens and ids. */
async function fleetOf(n: number, capacity = 1) {
  const t = (await rotate()).json["token"] as string;
  const out: { token: string; id: string }[] = [];
  for (let i = 0; i < n; i++) {
    const r = await enrol(t, `w${i}`);
    expect(r.status).toBe(200);
    expect((await hello(r.json["token"], capacity)).status).toBe(200);
    out.push({ token: r.json["token"], id: r.json["host_id"] });
  }
  return { classToken: t, wrappers: out };
}

/** Each test starts with no live wrapper, no token and an empty queue. */
async function reset() {
  clients++;
  await call("POST", "/v1/fleet/qa-worker/revoke", { live: true });
  for (const t of await env.sql<{ id: string }[]>`select id from threads where state in ('ready','blocked','waiting','claimed')`) {
    await w.threadVerb(env.ctx, ada, t.id, "cancel").catch(() => {});
  }
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  // lena → foreman-like lead agent `boss` → qa-worker: both are above the class. bob is nobody's manager.
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/lena.yaml": member("lena", "human"),
    "people/members/bob.yaml": member("bob", "human"),
    "people/members/boss.yaml": member("boss", "agent", "manager: lena\n"),
    "people/members/qa-worker.yaml": member("qaworker", "agent", "manager: boss\nfleet: { max: 2, offline_after: 1h }\n"),
    "channels/qa/channel.yaml": channel("qa", "requeue"),
    "channels/qa-fail/channel.yaml": channel("qafail", "fail"),
    "channels/qa-hold/channel.yaml": channel("qahold", "hold"),
    "channels/qa-one/channel.yaml": channel("qaone", "hold").replace("ops:\n", "ops:\n  max_concurrent: 1\n"),
  }, "fleet");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
  const t = await issueTicket(env.ctx, "cli-login", id("ada"), null);
  tokens["ada"] = (await call("POST", "/v1/auth/exchange", { ticket: t }, "")).json["token"];
  for (const h of ["lena", "bob", "boss"]) tokens[h] = await createSession(env.ctx, id(h), "cli");
  tokens["boss-lead"] = await createSession(env.ctx, id("boss"), "cli", LEAD_DEVICE);
});
afterAll(() => env.close());

describe("configuration", () => {
  test("fleet: is an agent's, with the member role, a whole max of at least 1 and a valid offline_after; never a lead", async () => {
    const files = env.snap.files;
    const bad = (yaml: string) => {
      try {
        compile("t", { ...files, "people/members/qa-worker.yaml": yaml });
        return [];
      } catch (e) {
        return (e as { problems?: { message: string }[] }).problems?.map((p) => p.message) ?? [String(e)];
      }
    };
    expect(bad(member("qaworker", "agent", "fleet: { max: 3 }\n"))).toEqual([]);
    expect(bad(member("qaworker", "human", "fleet: { max: 3 }\n")).join()).toContain("only an agent is a worker class");
    expect(bad(member("qaworker", "agent", "fleet: { max: 3 }\n").replace("role: member", "role: admin")).join()).toContain("member role");
    expect(bad(member("qaworker", "agent", "fleet: { max: 0 }\n")).join()).toContain("fleet.max");
    expect(bad(member("qaworker", "agent", "fleet: { max: 1.5 }\n")).join()).toContain("fleet.max");
    expect(bad(member("qaworker", "agent", "fleet: { max: 2, offline_after: soon }\n")).join()).toContain("fleet.offline_after");
    expect(bad(member("qaworker", "agent", "fleet: { max: 2, offline_after: 10s }\n")).join()).toContain("at least 1m");
    // Enrolment keeps it as whole seconds in a Postgres int: past that it is refused here (a 422), never a 500 there.
    expect(bad(member("qaworker", "agent", "fleet: { max: 2, offline_after: 24856d }\n")).join()).toContain("at most 24855d");
    expect(bad(member("qaworker", "agent", "fleet: { max: 2, offline_after: 24855d }\n"))).toEqual([]);
    const big = { "people/members/qa-worker.yaml": member("qaworker", "agent", "manager: boss\nfleet: { max: 2, offline_after: 24856d }\n") };
    const refused = await createDraft(env.ctx, ada.memberId, big, "too long").then((d) => mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash)).catch((e) => e);
    expect([refused.status, refused.code]).toEqual([422, "config_invalid"]);
    const leads = [...env.snap.channels.values()].find((c) => c.path === "qa");
    expect(leadAssignment(env.snap, ada, { lead: "qa-worker" }, leads)?.code).toBe("lead_fleet");
  });
});

describe("class tokens", () => {
  test("admins and anyone above the class rotate and revoke it; a claim, an outsider or a class without fleet: never", async () => {
    await reset();
    expect((await rotate("ada")).status).toBe(200);
    const byLena = await rotate("lena");
    expect(byLena.status).toBe(200);
    expect(byLena.json).toMatchObject({ handle: "qa-worker", replaced: true, max: 2, offline_after: "1h" });
    expect((await rotate("boss")).status).toBe(200);
    // A project lead's own session (ADR 0009) manages its workforce too.
    expect((await rotate("boss-lead")).status).toBe(200);
    expect((await rotate("bob")).status).toBe(403);
    expect((await revoke(false, "bob")).status).toBe(403);
    expect((await rotate("ada", "claude")).json["code"]).toBe("not_a_worker_class");
    // A worker's claim token never mints or ends machines, even for its own class.
    const { wrappers: [a] } = await fleetOf(1);
    await post("work");
    const o = (await offer(a!.token)).json;
    expect(o["claim_token"]).toBeTruthy();
    const claimed = await call("POST", "/v1/fleet/qa-worker/rotate", {}, o["claim_token"]);
    expect(claimed.status).toBe(403);
    expect(claimed.json["title"]).toContain("a claim never manages a worker class");
    expect((await call("POST", `/v1/wrappers/${a!.id}/kick`, {}, o["claim_token"])).status).toBe(403);
    // A host token calls the host protocol only.
    expect((await call("POST", "/v1/fleet/qa-worker/rotate", {}, a!.token)).status).toBe(403);
    // Only its hash is kept; managers see when it was issued and used, others only the fleet's size.
    const [row] = await env.sql<{ n: number }[]>`select count(*)::int n from fleet_tokens where token_hash = ${o["claim_token"]}`;
    expect(row!.n).toBe(0);
    const asBob = (await call("GET", "/v1/members", undefined, tokens["bob"])).json["members"].find((m: any) => m.handle === "qa-worker");
    expect(asBob.fleet).toEqual({ max: 2, offline_after: "1h", live: 1, manage: false });
    expect((await qaMember()).fleet).toMatchObject({ manage: true, live: 1, token: { created_at: expect.any(String), last_used_at: expect.any(String) } });
  });

  test("zero grace: a rotated or revoked token enrols nothing more at once; --live ends the wrappers it enrolled", async () => {
    await reset();
    const t1 = (await rotate()).json["token"];
    const a = (await enrol(t1, "a")).json;
    expect((await hello(a["token"])).status).toBe(200);
    const t2 = (await rotate()).json["token"];
    expect((await enrol(t1)).json["code"]).toBe("token_invalid");
    expect((await hello(a["token"])).status).toBe(200); // the wrapper the old token enrolled keeps working
    const b = (await enrol(t2, "b")).json;
    expect(b["host_id"]).toBeTruthy();
    expect((await revoke(false)).json).toMatchObject({ revoked: true, wrappers_pruned: 0 });
    expect((await enrol(t2)).status).toBe(401);
    expect((await hello(a["token"])).status).toBe(200);
    expect((await revoke(true)).json).toMatchObject({ revoked: false, wrappers_pruned: 2 });
    expect((await hello(a["token"])).status).toBe(401);
    expect((await hello(b["token"])).status).toBe(401);
    // History stays: the rows are kept, marked pruned.
    expect((await hostRow(a["host_id"]))?.pruned_at).toBeInstanceOf(Date);
    expect((await qaMember()).wrappers).toEqual([]);
  });

  test("fleet.max holds when containers boot at the same time", async () => {
    await reset();
    const t = (await rotate()).json["token"];
    const all = await Promise.all([1, 2, 3, 4, 5].map((i) => enrol(t, `boot${i}`)));
    expect(all.filter((r) => r.status === 200).length).toBe(2);
    expect(all.filter((r) => r.status === 409).map((r) => r.json["code"])).toEqual(["fleet_full", "fleet_full", "fleet_full"]);
    // A pruned wrapper frees its place.
    await call("POST", `/v1/wrappers/${all.find((r) => r.status === 200)!.json["host_id"]}/kick`, {});
    expect((await enrol(t, "again")).status).toBe(200);
  });

  test("failed class-token enrolments are rate-limited per client", async () => {
    await reset();
    for (let i = 0; i < 10; i++) expect((await enrol("not-a-token", undefined, "attacker")).status).toBe(401);
    expect((await enrol("not-a-token", undefined, "attacker")).json["code"]).toBe("rate_limited");
    const t = (await rotate()).json["token"];
    expect((await enrol(t, undefined, "attacker")).status).toBe(429);
    expect((await enrol(t, undefined, "someone-else")).status).toBe(200);
  });

  test("the limit keys on the peer, never on what the client writes in X-Forwarded-For, and stays bounded", async () => {
    await reset();
    const bad = (peer: string, xff: string) => call("POST", "/v1/host/enrol", { class_token: "not-a-token" }, "", { "x-forwarded-for": xff }, peer);
    // A client reached directly: a new X-Forwarded-For on each try changes nothing.
    for (let i = 0; i < 10; i++) expect((await bad("203.0.113.7", `198.51.100.${i}`)).status).toBe(401);
    expect((await bad("203.0.113.7", "198.51.100.99")).json["code"]).toBe("rate_limited");
    expect((await bad("203.0.113.8", "198.51.100.0")).status).toBe(401);
    // Behind the local proxy (Caddy): the hop it appended last is the client; what the client prepended is not.
    for (let i = 0; i < 10; i++) expect((await bad("127.0.0.1", `10.9.9.${i}, 192.0.2.5`)).status).toBe(401);
    expect((await bad("127.0.0.1", "10.9.9.99, 192.0.2.5")).json["code"]).toBe("rate_limited");
    expect((await bad("::1", "192.0.2.6")).status).toBe(401);
    // However many keys it sees, the map keeps at most its bound: the 50 recorded last, the older ones dropped.
    const lim = slidingWindow(60_000, 50);
    for (let i = 0; i < 1000; i++) lim.record(`k${i}`);
    expect([lim.count("k999"), lim.count("k950"), lim.count("k949"), lim.count("k0")]).toEqual([1, 1, 0, 0]);
  });

  test("an enrolment queued behind revoke --live is refused: no wrapper, no session", async () => {
    await reset();
    const { classToken } = await fleetOf(1);
    const before = await machines();
    const [revoked, enrolled] = await queuedBehind(() => revoke(true), () => enrol(classToken, "late"));
    expect(revoked.json).toMatchObject({ revoked: true, wrappers_pruned: 1 });
    expect([enrolled.status, enrolled.json["code"]]).toEqual([401, "token_invalid"]);
    expect(await machines()).toEqual(before);
    expect((await qaMember()).wrappers).toEqual([]);
  });

  test("an enrolment queued behind a rotation is refused with the old token; the new token, and a live one queued, enrol", async () => {
    await reset();
    const old = (await rotate()).json["token"] as string;
    const before = await machines();
    const [rotated, enrolled] = await queuedBehind(() => rotate(), () => enrol(old, "late"));
    expect([enrolled.status, enrolled.json["code"]]).toEqual([401, "token_invalid"]);
    expect(await machines()).toEqual(before);
    const fresh = rotated.json["token"] as string;
    expect((await enrol(fresh, "new")).status).toBe(200);
    // A token still live when the queued enrolment runs enrols: the recheck refuses only what was revoked.
    const [first, second] = await queuedBehind(() => enrol(fresh, "q1"), () => enrol(fresh, "q2"));
    expect([first.status, second.status]).toEqual([200, 409]); // fleet.max is 2: "new" and "q1"
    expect(second.json["code"]).toBe("fleet_full");
  });

  test("a suspended class enrols nothing; suspending it ends every wrapper's session and claims", async () => {
    await reset();
    const { classToken, wrappers: [a] } = await fleetOf(1);
    const th = await post("in flight");
    const o = (await offer(a!.token)).json;
    expect(o["thread"]["id"]).toBe(th.id);
    await people.suspend(env.ctx, ada, "qa-worker", true);
    try {
      expect((await hello(a!.token)).status).toBe(401);
      expect(await claimRow(o["claim_id"])).toMatchObject({ status: "ended", end_reason: "suspended" });
      expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
      expect((await hostRow(a!.id))?.pruned_at).toBeInstanceOf(Date);
      expect((await enrol(classToken)).status).toBe(403);
    } finally {
      await people.suspend(env.ctx, ada, "qa-worker", false);
    }
  });
});

describe("each wrapper is its own machine", () => {
  test("hello and bye never clobber another wrapper's row; capacity is per wrapper; claims name their wrapper", async () => {
    await reset();
    const { wrappers: [a, b] } = await fleetOf(2);
    const said = (await hello(a!.token)).json;
    expect(said).toMatchObject({ member: "qa-worker", lead_lane: false, ephemeral: true, wrapper: { id: a!.id, name: "w0" } });
    // What is left of its bounded week, so it can step aside before its session ends.
    expect(said["session_expires_in_s"]).toBeGreaterThan(7 * 86400 - 120);
    expect(said["session_expires_in_s"]).toBeLessThanOrEqual(7 * 86400);
    for (const n of [1, 2, 3]) await post(`t${n}`);
    const oa = (await offer(a!.token)).json;
    expect((await claimRow(oa["claim_id"])).host_id).toBe(a!.id);
    expect((await offer(a!.token)).json).toEqual({ offer: null }); // a is full (capacity 1); b is not
    const ob = (await offer(b!.token)).json;
    expect((await claimRow(ob["claim_id"])).host_id).toBe(b!.id);
    // b drains; a keeps serving.
    expect((await call("POST", "/v1/host/bye", { reason: "drain" }, b!.token)).status).toBe(200);
    expect((await hostRow(b!.id))?.draining_at).toBeInstanceOf(Date);
    expect((await hostRow(a!.id))?.draining_at).toBeNull();
    // b cannot touch a's claim: not its heartbeat, activation or report.
    expect((await call("POST", "/v1/host/heartbeat", { claims: [{ claim_id: oa["claim_id"] }] }, b!.token)).json["claims"]).toEqual([]);
    expect((await call("POST", `/v1/claims/${oa["claim_id"]}/activate`, {}, b!.token)).status).toBe(404);
    expect((await call("POST", `/v1/claims/${oa["claim_id"]}/report`, { outcome: "run_failed" }, b!.token)).status).toBe(404);
    expect((await call("POST", `/v1/claims/${oa["claim_id"]}/activate`, {}, a!.token)).status).toBe(200);
    // The People view lists both, and keeps one `wrapper` summary for older readers.
    const qa = await qaMember();
    expect(qa.wrappers.map((x: any) => [x.name, x.ephemeral, x.claims, x.draining])).toEqual([["w0", true, 1, false], ["w1", true, 1, true]]);
    expect(qa.wrapper).toMatchObject({ advert: expect.any(Object) });
  });

  test("a drain ends the wrapper's offer poll at its next wake: a restart's hello cannot hand that poll work", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    await hello(a!.token);
    const started = Date.now();
    const poll = call("POST", "/v1/host/offer", { wait_ms: 5_000 }, a!.token);
    await Bun.sleep(50); // waiting for work
    expect((await call("POST", "/v1/host/bye", { reason: "drain" }, a!.token)).status).toBe(200);
    // A thread back in the queue while it drains (a script its stop put back) wakes the poll, which ends empty.
    const th = await post("back while it drains");
    expect((await poll).json).toEqual({ offer: null });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
    // The restarted wrapper's own poll takes it.
    await hello(a!.token);
    expect((await offer(a!.token)).json["thread"]["id"]).toBe(th.id);
  });

  test("resume affinity pins a thread to the wrapper that ran it, not to another of its class", async () => {
    await reset();
    const { wrappers: [a, b] } = await fleetOf(2);
    const th = await post("resume here");
    await env.sql`update threads set resume_host_id = ${a!.id}, affinity_until = now() + interval '1 hour' where id = ${th.id}`;
    expect((await offer(b!.token)).json).toEqual({ offer: null });
    expect((await offer(a!.token)).json["thread"]["id"]).toBe(th.id);
  });

  test("an ephemeral wrapper never takes leads' wakes or the agent's lead session, and cannot revoke one", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    const held = await createSession(env.ctx, id("qa-worker"), "cli", LEAD_DEVICE);
    expect((await offer(a!.token, { lane: "lead" })).json["code"]).toBe("ephemeral_wrapper");
    expect((await call("POST", "/v1/host/agent-session", {}, a!.token)).json["code"]).toBe("ephemeral_wrapper");
    // The lead session a permanent wrapper holds is untouched.
    expect((await call("GET", "/v1/me", undefined, held)).status).toBe(200);
  });

  test("an ephemeral wrapper's claim acts as its class: capped to a member's rights (ADR 0013)", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    await post("capped");
    const o = (await offer(a!.token)).json;
    expect((await call("GET", "/v1/me", undefined, o["claim_token"])).json["member"]["handle"]).toBe("qa-worker");
    expect((await call("GET", "/v1/ops/remotes", undefined, o["claim_token"])).status).toBe(403);
  });
});

describe("clearing holds", () => {
  test("a sign-in notice names its wrapper when the agent has several; a misnamed filter clears nothing, over HTTP and in the CLI", async () => {
    await reset();
    const { wrappers: [a, b] } = await fleetOf(2);
    const signInFails = async (wr: { id: string; token: string }) => {
      const th = await post(`cannot sign in on ${wr.id}`);
      const o = (await offer(wr.token)).json;
      expect(o["thread"]["id"]).toBe(th.id);
      await w.report(env.ctx, wr.id, o["claim_id"], { outcome: "auth_hold" });
      await w.threadVerb(env.ctx, ada, th.id, "cancel");
      return (await env.sql<{ body: string }[]>`select q.body from provider_holds p join questions q on q.id = p.notice_id where p.host_id = ${wr.id}`)[0]!.body;
    };
    expect(await signInFails(a!)).toContain(`\`mue hold-clear qa-worker claudeAgent --wrapper ${a!.id}\``);
    // Its only live wrapper needs no naming.
    expect((await call("POST", `/v1/wrappers/${a!.id}/kick`, {})).status).toBe(200);
    expect(await signInFails(b!)).toContain("`mue hold-clear qa-worker claudeAgent`");

    const held = async () => (await env.sql`select 1 from provider_holds where host_id = ${b!.id}`).length;
    const refused = await call("POST", "/v1/people/qa-worker/holds/clear", { providr: "codex" });
    expect(refused.status).toBe(422);
    expect(refused.json["invalid"]).toEqual([{ path: "providr", message: "is not a field here" }]);
    expect(await held()).toBe(1);
    // Nor does a body that is not a JSON object.
    for (const body of ['{"provider":"codex"', "provider=codex", '["x"]', "null", "7"]) {
      const res = await app.fetch(new Request("http://test/v1/people/qa-worker/holds/clear", { method: "POST", headers: { authorization: `Bearer ${tokens["ada"]!}` }, body }));
      expect({ body, status: res.status, held: await held() }).toEqual({ body, status: 422, held: 1 });
    }

    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = mkdtempSync(`${tmpdir()}/mue-holds-cli-`);
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, "hold-clear", ...args], {
        env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: tokens["ada"]! },
        stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try {
      for (const [args, says] of [
        [["qa-worker", "--provider", "claudeAgent"], "unknown flag --provider"],
        [["qa-worker", "--wraper", b!.id], "unknown flag --wraper"],
        [["qa-worker", "claudeAgent", "codex"], "unexpected argument 'codex'"],
      ] as const) {
        const r = await mue(...args);
        expect(r.exit).toBe(2);
        expect(r.err).toContain(says);
        expect(await held()).toBe(1);
      }
      expect(await mue("@qa-worker", "claudeAgent", "--wrapper", b!.id)).toMatchObject({ err: "", exit: 0, out: expect.stringContaining("cleared @qa-worker's claudeAgent hold") });
      expect(await held()).toBe(0);
      // No body and {} name no filter: every hold.
      for (const body of [undefined, {}]) {
        await env.sql`insert into provider_holds (host_id, provider, until) values (${b!.id}, 'claudeAgent', now() + interval '1 hour'), (${b!.id}, 'codex', now() + interval '1 hour')`;
        expect((await call("POST", "/v1/people/qa-worker/holds/clear", body)).status).toBe(200);
        expect(await held()).toBe(0);
      }
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pruning", () => {
  test("the sweeper prunes a wrapper unheard for offline_after: session ended, claims requeued, affinity and holds cleared, row kept", async () => {
    await reset();
    const { wrappers: [a, quiet] } = await fleetOf(2);
    const th = await post("lost with its machine");
    const o = (await offer(a!.token)).json;
    const waiting = await post("would resume there");
    await env.sql`update threads set resume_host_id = ${a!.id}, affinity_until = now() + interval '1 hour' where id = ${waiting.id}`;
    // A sign-in hold with its open notice: the prune closes the notice too.
    const notice = `qn_pruned_${a!.id}`;
    await env.sql`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern) values (${notice}, null, false, 'role', 'admin', 'could not sign in', 'fyi')`;
    await env.sql`insert into provider_holds (host_id, provider, until, reason, notice_id) values (${a!.id}, 'claudeAgent', now() + interval '1 hour', 'auth', ${notice})`;
    await env.sql`update hosts set last_seen_at = now() - interval '61 minutes' where id = ${a!.id}`;
    // One never heard from since it enrolled goes the same way, by when it enrolled.
    await env.sql`update hosts set last_seen_at = null, created_at = now() - interval '2 hours' where id = ${quiet!.id}`;
    await w.sweep(env.ctx);
    expect((await hello(a!.token)).status).toBe(401);
    expect((await hello(quiet!.token)).status).toBe(401);
    expect(await claimRow(o["claim_id"])).toMatchObject({ status: "ended", end_reason: "wrapper_pruned" });
    expect((await w.getThread(env.sql, th.id))).toMatchObject({ state: "ready", resume: { outcome: "wrapper_pruned" } });
    expect((await env.sql`select resume_host_id from threads where id = ${waiting.id}`)[0]!["resume_host_id"]).toBeNull();
    expect((await env.sql`select 1 from provider_holds where host_id = ${a!.id}`).length).toBe(0);
    expect((await env.sql`select answered_via, answered_by from questions where id = ${notice}`)[0]).toEqual({ answered_via: "closed", answered_by: null });
    expect(await hostRow(a!.id)).toMatchObject({ member_id: id("qa-worker"), ephemeral: true, pruned_at: expect.any(Date) });
    const [ev] = await env.sql<{ payload: Record<string, unknown> }[]>`select payload from events where kind = 'wrapper.pruned' and payload->>'host_id' = ${a!.id}`;
    expect(ev!.payload).toMatchObject({ reason: "wrapper_pruned", ended_claims: 1 });
  });

  test("a wrapper heard from within offline_after is kept", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    await env.sql`update hosts set last_seen_at = now() - interval '59 minutes' where id = ${a!.id}`;
    await w.sweep(env.ctx);
    expect((await hostRow(a!.id))?.pruned_at).toBeNull();
  });

  test("a pruned wrapper's claim fails its thread where the channel's on_lost is fail", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    const th = await post("fails with its machine", "qa-fail");
    expect((await offer(a!.token)).json["thread"]["id"]).toBe(th.id);
    await call("POST", `/v1/wrappers/${a!.id}/kick`, {});
    expect(await w.getThread(env.sql, th.id)).toMatchObject({ state: "failed", fail_reason: "wrapper_revoked" });
  });

  test("on SIGTERM an ephemeral wrapper is pruned at once (ECS scale-in); a permanent one only drains", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    const th = await post("scaled in");
    await offer(a!.token);
    expect((await call("POST", "/v1/host/bye", { reason: "terminate" }, a!.token)).json).toEqual({ pruned: true });
    expect((await hostRow(a!.id))?.pruned_at).toBeInstanceOf(Date);
    expect(await w.getThread(env.sql, th.id)).toMatchObject({ state: "ready", resume: { outcome: "host_terminating" } });
    const h = await issueTicket(env.ctx, "host", id("claude"), null);
    const perm = (await call("POST", "/v1/host/enrol", { ticket: h }, "")).json["token"];
    const said = (await hello(perm)).json;
    expect(said).toMatchObject({ lead_lane: true, adapters: ["t3code"], ephemeral: false, wrapper: { id: id("claude") } });
    expect(said).not.toHaveProperty("session_expires_in_s");
    expect((await call("POST", "/v1/host/bye", { reason: "terminate" }, perm)).json).toEqual({});
    expect(await hostRow(id("claude"))).toMatchObject({ ephemeral: false, leads: true, pruned_at: null, draining_at: expect.any(Date) });
  });

  test("an automatic prune follows on_lost: hold keeps a started run's claim stale for a person, requeue and fail as named", async () => {
    // Each of the two automatic prunes, in each of the three on_lost channels.
    const prunes: [string, (h: { token: string; id: string }) => Promise<unknown>][] = [
      ["wrapper_pruned", (h) => sweepGone(h.id)],
      ["host_terminating", (h) => terminate(h.token)],
    ];
    for (const [reason, prune] of prunes) {
      await reset();
      const { wrappers: [a] } = await fleetOf(1);
      const th = await post(`held: ${reason}`, "qa-hold");
      const o = (await offer(a!.token)).json;
      await activate(o["claim_id"], a!.token);
      await prune(a!);
      expect((await hostRow(a!.id))?.pruned_at).toBeInstanceOf(Date);
      expect(await claimRow(o["claim_id"])).toMatchObject({ status: "stale", end_reason: null });
      expect(await w.getThread(env.sql, th.id)).toMatchObject({ state: "claimed", claim_id: o["claim_id"] });
      expect((await env.sql`select 1 from events where kind = 'claim.held' and claim_id = ${o["claim_id"]}`).length).toBe(1);
      // Ops lists it as a stale claim, on the wrapper's own name.
      const listed = (await call("GET", "/v1/ops/claims?stale=true")).json as unknown as any[];
      expect(listed.find((c) => c.id === o["claim_id"])).toMatchObject({ status: "stale", host: { id: a!.id, name: "w0", kind: "wrapper" } });
      // A later sweep leaves it held; a person releases it.
      await w.sweep(env.ctx);
      expect((await claimRow(o["claim_id"])).status).toBe("stale");
      await w.release(env.ctx, ada, th.id);
      expect((await w.getThread(env.sql, th.id)).state).toBe("ready");

      for (const [ch, state] of [["qa", "ready"], ["qa-fail", "failed"]] as const) {
        await reset();
        const { wrappers: [b] } = await fleetOf(1);
        const t2 = await post(`${ch}: ${reason}`, ch);
        const o2 = (await offer(b!.token)).json;
        await activate(o2["claim_id"], b!.token);
        await prune(b!);
        expect(await claimRow(o2["claim_id"])).toMatchObject({ status: "ended", end_reason: reason });
        expect(await w.getThread(env.sql, t2.id)).toMatchObject({ state, resume: { outcome: reason }, fail_reason: state === "failed" ? reason : null });
      }
    }
  });

  test("an offer that never started goes back to the queue on an automatic prune, even where on_lost is hold", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    const th = await post("offered only", "qa-hold");
    const o = (await offer(a!.token)).json;
    await terminate(a!.token);
    expect(await claimRow(o["claim_id"])).toMatchObject({ status: "ended", end_reason: "host_terminating" });
    expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
  });

  test("a person's prune is their decision: a kick requeues a started run even where on_lost is hold", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    const th = await post("kicked", "qa-hold");
    const o = (await offer(a!.token)).json;
    await activate(o["claim_id"], a!.token);
    await call("POST", `/v1/wrappers/${a!.id}/kick`, {});
    expect(await claimRow(o["claim_id"])).toMatchObject({ status: "ended", end_reason: "wrapper_revoked" });
    expect(await w.getThread(env.sql, th.id)).toMatchObject({ state: "ready", resume: { outcome: "wrapper_revoked" } });
  });

  test("a run that keeps taking its wrapper down is held for a person after three automatic prunes in a row", async () => {
    await reset();
    const th = await post("kills its own container");
    const t = (await rotate()).json["token"] as string;
    const prunes = [(h: { token: string; id: string }) => terminate(h.token), (h: { id: string }) => sweepGone(h.id), (h: { token: string }) => terminate(h.token)];
    for (const [i, prune] of prunes.entries()) {
      const r = (await enrol(t, `crash${i}`)).json;
      await hello(r["token"]);
      const o = (await offer(r["token"])).json;
      expect(o["thread"]["id"]).toBe(th.id);
      await activate(o["claim_id"], r["token"]);
      await prune({ token: r["token"], id: r["host_id"] });
      expect((await w.getThread(env.sql, th.id)).state).toBe(i < 2 ? "ready" : "waiting");
    }
    const [q] = await env.sql<{ body: string }[]>`select body from questions where thread_id = ${th.id} and blocking and answered_at is null`;
    expect(q!.body).toContain("3 runs in a row ended without an exit");
  });

  test("kick: an admin or the class's manager ends one wrapper; never an outsider, never a permanent wrapper", async () => {
    await reset();
    const { wrappers: [a, b] } = await fleetOf(2);
    expect((await call("POST", `/v1/wrappers/${a!.id}/kick`, {}, tokens["bob"])).status).toBe(403);
    expect((await call("POST", `/v1/wrappers/${a!.id}/kick`, {}, tokens["lena"])).json).toMatchObject({ pruned: true, handle: "qa-worker" });
    expect((await call("POST", `/v1/wrappers/${a!.id}/kick`, {}, tokens["lena"])).json).toMatchObject({ pruned: false });
    expect((await hello(b!.token)).status).toBe(200);
    expect((await call("POST", `/v1/wrappers/${id("claude")}/kick`, {})).status).toBe(422);
    expect((await call("POST", "/v1/wrappers/hs_nope/kick", {})).status).toBe(404);
  });
});

describe("a pruned wrapper revives nothing (ADR 0014)", () => {
  const beat = (host: string, claimId: string) => call("POST", "/v1/host/heartbeat", { claims: [{ claim_id: claimId }] }, host);
  const revived = async (claimId: string) => (await env.sql`select 1 from events where kind = 'claim.revived' and claim_id = ${claimId}`).length;
  const slotOf = async (claimId: string) => (await env.sql`select slot from channel_slots where claim_id = ${claimId}`).length;

  for (const reason of ["wrapper_pruned", "host_terminating"]) {
    test(`a heartbeat queued behind a ${reason} prune leaves its held claim stale, with no slot; a live sibling is offered work`, async () => {
      await reset();
      const { wrappers: [a, b] } = await fleetOf(2);
      const th = await post(`held across a queued beat: ${reason}`, "qa-one");
      const o = (await offer(a!.token)).json;
      expect(o["thread"]["id"]).toBe(th.id);
      await activate(o["claim_id"], a!.token);
      const [seen] = await env.sql<{ last_seen_at: Date }[]>`select last_seen_at from hosts where id = ${a!.id}`;
      // The automatic prune, uncommitted; a real beat (authenticated before it commits) queues on the wrapper's row.
      let commit!: () => void;
      let pruning!: () => void;
      const started = new Promise<void>((r) => (pruning = r));
      const prune = env.sql.begin(async (t) => {
        expect(await w.pruneWrapper(env.ctx, t, await active(env.ctx, t), a!.id, reason, null)).toBe(true);
        pruning();
        await new Promise<void>((r) => (commit = r));
      });
      await started;
      const beating = beat(a!.token, o["claim_id"]);
      await until(async () => (await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query ilike '%update hosts set last_seen_at%'`)[0]!.n === 1);
      commit();
      await prune;
      const r = await beating;
      expect(r.status).toBe(200);
      expect(r.json["claims"]).toMatchObject([{ claim_id: o["claim_id"], claim_status: "stale", cancel: false }]);
      expect(await claimRow(o["claim_id"])).toMatchObject({ status: "stale", end_reason: null });
      expect(await slotOf(o["claim_id"])).toBe(0);
      expect(await revived(o["claim_id"])).toBe(0);
      // The pruned row is left as the prune wrote it.
      expect((await env.sql<{ last_seen_at: Date }[]>`select last_seen_at from hosts where id = ${a!.id}`)[0]!.last_seen_at).toEqual(seen!.last_seen_at);
      // max_concurrent 1: the slot is free, so a live wrapper of the class is offered other work at once.
      const next = await post(`sibling work: ${reason}`, "qa-one");
      expect((await offer(b!.token, { thread: next.id })).json["thread"]?.["id"]).toBe(next.id);
      // The held run can still finish with its claim token (ADR 0001).
      expect((await call("POST", `/v1/threads/${th.id}/exit`, { exit: "done" }, o["claim_token"])).status).toBe(200);
      expect((await w.getThread(env.sql, th.id)).state).toBe("settled");
    });
  }

  test("control: a permanent wrapper's stale claim still revives on its heartbeat, and takes a slot", async () => {
    await reset();
    const ticket = await issueTicket(env.ctx, "host", id("claude"), null);
    const perm = (await call("POST", "/v1/host/enrol", { ticket }, "")).json["token"];
    expect((await hello(perm, 5)).status).toBe(200);
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "lost, then heard again", body: "" });
    const o = (await offer(perm, { thread: th.id })).json;
    expect(o["thread"]?.["id"]).toBe(th.id);
    await activate(o["claim_id"], perm);
    await env.sql`update claims set lease_until = now() - interval '1 second' where id = ${o["claim_id"]}`;
    await w.sweep(env.ctx);
    expect((await claimRow(o["claim_id"])).status).toBe("stale");
    expect(await slotOf(o["claim_id"])).toBe(0);
    expect((await beat(perm, o["claim_id"])).json["claims"]).toMatchObject([{ claim_status: "active" }]);
    expect(await slotOf(o["claim_id"])).toBe(1);
    expect(await revived(o["claim_id"])).toBe(1);
    await w.release(env.ctx, ada, th.id);
  });
});

describe("a start and a prune at once (ADR 0014)", () => {
  const lockWaits = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'`)[0]!.n;
  /** Hold `threadId`'s row from a third transaction until the returned function lets go (and its transaction ends). */
  async function holdThread(threadId: string) {
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const side = env.sql.begin(async (t) => {
      await t`select 1 from threads where id = ${threadId} for update`;
      locked();
      await new Promise<void>((r) => (release = r));
    });
    await held;
    return async () => {
      release();
      await side;
    };
  }
  const activating = (claimId: string, host: string) => call("POST", `/v1/claims/${claimId}/activate`, {}, host);
  // Each automatic prune by its real path; the sweeper's wrapper is made unheard first, so nothing else touches its row.
  const prunes: [string, (h: { token: string; id: string }) => Promise<unknown>][] = [
    ["wrapper_pruned", () => w.sweep(env.ctx)],
    ["host_terminating", (h) => terminate(h.token)],
  ];
  const unheard = (hostId: string) => env.sql`update hosts set last_seen_at = now() - interval '61 minutes' where id = ${hostId}`;

  for (const [reason, prune] of prunes) {
    test(`an activation that commits before a ${reason} prune keeps its run: held for a person, no sibling takes the thread`, async () => {
      await reset();
      const { wrappers: [a, b] } = await fleetOf(2);
      const th = await post(`started as it was pruned: ${reason}`, "qa-one");
      const o = (await offer(a!.token)).json;
      expect(o["thread"]["id"]).toBe(th.id);
      if (reason === "wrapper_pruned") await unheard(a!.id);
      const letGo = await holdThread(th.id);
      // The activation queues first, then the prune: whichever row each waits on, the activation goes first.
      const act = activating(o["claim_id"], a!.token);
      await until(async () => (await lockWaits()) === 1);
      const pr = prune(a!);
      await until(async () => (await lockWaits()) === 2);
      await letGo();
      expect((await act).status).toBe(200);
      await pr;
      expect((await hostRow(a!.id))?.pruned_at).toBeInstanceOf(Date);
      // on_lost hold: the run that started is the thread's claim, stale for a person; never ended, never requeued.
      expect(await claimRow(o["claim_id"])).toMatchObject({ status: "stale", end_reason: null });
      expect(await w.getThread(env.sql, th.id)).toMatchObject({ state: "claimed", claim_id: o["claim_id"] });
      expect((await env.sql`select 1 from claims where thread_id = ${th.id} and status <> 'ended'`).length).toBe(1);
      expect((await offer(b!.token, { thread: th.id })).json["thread"]).toBeUndefined();
      const [ev] = await env.sql<{ payload: Record<string, unknown> }[]>`select payload from events where kind = 'wrapper.pruned' and payload->>'host_id' = ${a!.id}`;
      expect(ev!.payload).toMatchObject({ reason, ended_claims: 0, held_claims: 1 });
      // The held run can still finish with its claim token (ADR 0001).
      expect((await call("POST", `/v1/threads/${th.id}/exit`, { exit: "done" }, o["claim_token"])).status).toBe(200);
      expect((await w.getThread(env.sql, th.id)).state).toBe("settled");
    });

    test(`an activation queued behind a ${reason} prune is refused: its run never starts and the offer goes back to the queue`, async () => {
      await reset();
      const { wrappers: [a, b] } = await fleetOf(2);
      const th = await post(`pruned as it started: ${reason}`, "qa-one");
      const o = (await offer(a!.token)).json;
      expect(o["thread"]["id"]).toBe(th.id);
      if (reason === "wrapper_pruned") await unheard(a!.id);
      const letGo = await holdThread(th.id);
      const pr = prune(a!);
      await until(async () => (await lockWaits()) === 1);
      const act = activating(o["claim_id"], a!.token);
      await until(async () => (await lockWaits()) === 2);
      await letGo();
      await pr;
      const r = await act;
      expect(r.status).toBe(401);
      expect(r.json["code"]).toBe("unauthenticated");
      expect((await env.sql<{ started_at: Date | null }[]>`select started_at from claims where id = ${o["claim_id"]}`)[0]!.started_at).toBeNull();
      expect(await claimRow(o["claim_id"])).toMatchObject({ status: "ended", end_reason: reason });
      expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
      expect((await offer(b!.token, { thread: th.id })).json["thread"]?.["id"]).toBe(th.id);
    });
  }
});

describe("a pruned wrapper never gets affinity back (ADR 0014)", () => {
  const prunes: [string, (h: { token: string; id: string }) => Promise<unknown>][] = [
    ["kick", (h) => call("POST", `/v1/wrappers/${h.id}/kick`, {})],
    ["terminate bye", (h) => terminate(h.token)],
    ["sweep", (h) => sweepGone(h.id)],
  ];
  const affinity = async (threadId: string) => (await env.sql<{ resume_host_id: string | null; affinity_until: Date | null; hours: number | null }[]>`
    select resume_host_id, affinity_until, extract(epoch from affinity_until - now()) / 3600 as hours from threads where id = ${threadId}`)[0]!;
  /** `host`'s run of a new thread asks a question and the thread waits; `wait` makes it a resumable wait instead. */
  async function waitsOn(host: { token: string }, title: string, wait = false) {
    const th = await post(title);
    const o = (await offer(host.token)).json;
    expect(o["thread"]["id"]).toBe(th.id);
    await activate(o["claim_id"], host.token);
    const actor: Actor = { memberId: id("qa-worker"), sessionKind: "claim", claimId: o["claim_id"] };
    expect((await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "?", options: [] } })).state).toBe("waiting");
    // As an `until` exit opens it: a wait that a reply resumes, or that elapses (deadline set by `elapse`).
    if (wait) await env.sql`update questions set pattern = 'wait', to_kind = 'system', to_id = null, default_exit = null, default_hold = false, action = ${env.sql.json({ resume: true })}, deadline = now() + interval '1 hour' where thread_id = ${th.id}`;
    return th;
  }
  const answer = async (threadId: string) => {
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${threadId} and blocking and answered_at is null`;
    return w.answerAsk(env.ctx, ada, q!.id, "go");
  };
  const returns: [string, boolean, (threadId: string) => Promise<unknown>][] = [
    ["an answer", false, answer],
    ["a resuming reply", true, async (threadId) => expect((await w.reply(env.ctx, ada, threadId, "go on", true)).resumed).toBe(true)],
    ["an elapsed timed wait", true, async (threadId) => {
      await env.sql`update questions set deadline = now() - interval '1 minute' where thread_id = ${threadId} and answered_at is null`;
      await w.sweep(env.ctx);
    }],
  ];

  for (const [how, wait, comeBack] of returns) {
    for (const [pruned, prune] of prunes) {
      test(`${how} after a ${pruned}: ready with no affinity, and a live wrapper of the class is offered it`, async () => {
        await reset();
        const { wrappers: [a, b] } = await fleetOf(2);
        const th = await waitsOn(a!, `${how} after ${pruned}`, wait);
        await prune(a!);
        expect((await hostRow(a!.id))?.pruned_at).toBeInstanceOf(Date);
        await comeBack(th.id);
        expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
        expect(await affinity(th.id)).toMatchObject({ resume_host_id: null, affinity_until: null });
        expect((await offer(b!.token)).json["thread"]?.["id"]).toBe(th.id);
      });
    }
  }

  test("an answer queued behind a prune in flight sees it: no affinity to the wrapper it pruned", async () => {
    await reset();
    const { wrappers: [a, b] } = await fleetOf(2);
    const th = await waitsOn(a!, "answered during a prune");
    let commit!: () => void;
    let pruning!: () => void;
    const started = new Promise<void>((r) => (pruning = r));
    const prune = env.sql.begin(async (t) => {
      await w.pruneWrapper(env.ctx, t, await active(env.ctx, t), a!.id, "wrapper_revoked", ada.memberId);
      pruning();
      await new Promise<void>((r) => (commit = r));
    });
    await started;
    const answered = answer(th.id);
    await until(async () => (await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and query ilike '%from hosts where id = $1 for share%'`)[0]!.n === 1);
    commit();
    await prune;
    await answered;
    expect(await affinity(th.id)).toMatchObject({ resume_host_id: null, affinity_until: null });
    expect((await offer(b!.token)).json["thread"]?.["id"]).toBe(th.id);
  });

  test("a second answer queued behind a prune, with the thread's affinity already on that wrapper: none is left", async () => {
    await reset();
    const { wrappers: [a, b] } = await fleetOf(2);
    const th = await waitsOn(a!, "answered twice, the second time during a prune");
    await answer(th.id);
    // The first answer pinned the thread to its wrapper, which takes it back and asks again.
    const o = (await offer(a!.token)).json;
    expect(o["thread"]["id"]).toBe(th.id);
    await activate(o["claim_id"], a!.token);
    const actor: Actor = { memberId: id("qa-worker"), sessionKind: "claim", claimId: o["claim_id"] };
    expect((await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "again?", options: [] } })).state).toBe("waiting");
    expect((await affinity(th.id)).resume_host_id).toBe(a!.id);
    let commit!: () => void;
    let pruning!: () => void;
    const started = new Promise<void>((r) => (pruning = r));
    const prune = env.sql.begin(async (t) => {
      await w.pruneWrapper(env.ctx, t, await active(env.ctx, t), a!.id, "wrapper_revoked", ada.memberId);
      pruning();
      await new Promise<void>((r) => (commit = r));
    });
    await started;
    const answered = answer(th.id);
    // It waits on a row the prune holds (the thread it cleared, or the wrapper's), whichever it reaches first.
    await until(async () => (await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`)[0]!.n === 1);
    commit();
    await prune;
    await answered;
    expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
    expect(await affinity(th.id)).toMatchObject({ resume_host_id: null, affinity_until: null });
    expect((await offer(b!.token)).json["thread"]?.["id"]).toBe(th.id);
  });

  test("an answer that locks the thread before a prune reaches it: the deadlock retries, and no affinity is left", async () => {
    await reset();
    const { wrappers: [a, b] } = await fleetOf(2);
    const th = await waitsOn(a!, "answered first, pruned during the answer");
    await answer(th.id);
    const o = (await offer(a!.token)).json;
    expect(o["thread"]["id"]).toBe(th.id);
    await activate(o["claim_id"], a!.token);
    const actor: Actor = { memberId: id("qa-worker"), sessionKind: "claim", claimId: o["claim_id"] };
    expect((await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "again?", options: [] } })).state).toBe("waiting");
    expect((await affinity(th.id)).resume_host_id).toBe(a!.id);
    // A third transaction holds the question: the answer takes the thread's lock, then waits on it.
    const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${th.id} and blocking and answered_at is null`;
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const side = env.sql.begin(async (t) => {
      await t`select 1 from questions where id = ${q!.id} for update`;
      locked();
      await new Promise<void>((r) => (release = r));
    });
    await held;
    const lockWaits = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`)[0]!.n;
    const answered = w.answerAsk(env.ctx, ada, q!.id, "go");
    await until(async () => (await lockWaits()) === 1);
    // The kick locks the wrapper, then waits on the thread the answer holds (to clear its affinity); let go, and the
    // answer then waits on the wrapper's row (preferLastHost): opposite orders, a deadlock, and one is retried.
    const kicked = call("POST", `/v1/wrappers/${a!.id}/kick`, {});
    await until(async () => (await lockWaits()) === 2);
    release();
    await side;
    expect((await kicked).json).toMatchObject({ pruned: true });
    await answered;
    expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
    expect(await affinity(th.id)).toMatchObject({ resume_host_id: null, affinity_until: null });
    expect((await offer(b!.token)).json["thread"]?.["id"]).toBe(th.id);
  });

  test("a late limit_hold from a pruned wrapper's held claim records no hold and no affinity", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    const th = await post("limited, then lost", "qa-hold");
    const o = (await offer(a!.token)).json;
    await activate(o["claim_id"], a!.token);
    await sweepGone(a!.id);
    expect((await claimRow(o["claim_id"])).status).toBe("stale");
    await w.report(env.ctx, a!.id, o["claim_id"], { outcome: "limit_hold" });
    expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
    expect(await affinity(th.id)).toMatchObject({ resume_host_id: null, affinity_until: null });
    expect((await env.sql`select 1 from provider_holds where host_id = ${a!.id}`).length).toBe(0);
  });

  test("control: a live wrapper, ephemeral or permanent, still gets its 24h affinity back", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    const eph = await waitsOn(a!, "live ephemeral");
    await answer(eph.id);
    expect(await affinity(eph.id)).toMatchObject({ resume_host_id: a!.id });
    expect(Number((await affinity(eph.id)).hours)).toBeGreaterThan(23.9);

    await env.sql`insert into hosts (member_id, adverts, last_seen_at) values (${id("claude")}, ${env.sql.json({ ...ADVERT, capacity: 5 } as never)}, now())
                  on conflict (id) do update set adverts = excluded.adverts, last_seen_at = now(), draining_at = null`;
    const th = await w.postRoot(env.ctx, ada, "dev/implement", { title: "live permanent", body: "" });
    const o = (await w.offer(env.ctx, id("claude"), th.id))!;
    const actor: Actor = { memberId: id("claude"), sessionKind: "claim", claimId: o.claim_id };
    await w.claim(env.ctx, actor, th.id);
    await w.exitThread(env.ctx, actor, th.id, { exit: "question", ask: { body: "?", options: [] } });
    await answer(th.id);
    expect(await affinity(th.id)).toMatchObject({ resume_host_id: id("claude") });
    expect(Number((await affinity(th.id)).hours)).toBeGreaterThan(23.9);
  });
});

describe("removing a worker class (ADR 0014)", () => {
  const classFiles = (key: string, handle: string) => ({
    [`people/members/${handle}.yaml`]: member(key, "agent", "manager: boss\nfleet: { max: 2, offline_after: 1h }\n"),
    [`channels/${handle}/channel.yaml`]: channel(key, "hold").replace("work: [member:qa-worker]", `work: [member:${handle}]`),
  });
  /** A class with two live wrappers, one running a started claim in its channel (on_lost: hold). */
  async function liveClass(key: string, handle: string) {
    const d = await createDraft(env.ctx, ada.memberId, classFiles(key, handle), `class ${handle}`);
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    env.snap = await active(env.ctx);
    const classToken = (await rotate("ada", handle)).json["token"] as string;
    const ws: { token: string; id: string }[] = [];
    for (const n of ["r0", "r1"]) {
      const r = (await enrol(classToken, `${handle}-${n}`)).json;
      expect((await hello(r["token"])).status).toBe(200);
      ws.push({ token: r["token"], id: r["host_id"] });
    }
    const th = await post(`run by ${handle}`, handle);
    const o = (await offer(ws[0]!.token)).json;
    expect(o["thread"]["id"]).toBe(th.id);
    await activate(o["claim_id"], ws[0]!.token);
    return { wrappers: ws, thread: th.id, claim: o["claim_id"] as string, memberId: id(handle) };
  }
  /** Where a removal leaves the class, worded so two routes can be compared. */
  async function after(c: Awaited<ReturnType<typeof liveClass>>) {
    const hosts = await env.sql<{ pruned: boolean }[]>`select pruned_at is not null pruned from hosts where id = any(${c.wrappers.map((x) => x.id)}) order by id`;
    const th = await w.getThread(env.sql, c.thread);
    const [m] = await env.sql<{ disabled: boolean }[]>`select disabled_at is not null disabled from members where id = ${c.memberId}`;
    return {
      hosts: hosts.map((h) => h.pruned),
      hello: await Promise.all(c.wrappers.map(async (x) => (await hello(x.token)).status)),
      claim: await claimRow(c.claim),
      thread: { state: th.state as string, claim_id: th.claim_id, resume: th.resume },
      disabled: m!.disabled,
      liveSessions: (await env.sql`select 1 from sessions where member_id = ${c.memberId} and revoked_at is null`).length,
      audited: (await env.sql`select 1 from events where kind = 'member.suspended' and payload->>'member_id' = ${c.memberId}`).length,
    };
  }

  test("deleting its member file in an ordinary draft prunes its wrappers and requeues its claims, as People remove does", async () => {
    await reset();
    const byDraft = await liveClass("gone1", "gone-by-draft");
    const d = await createDraft(env.ctx, ada.memberId, {
      "people/members/gone-by-draft.yaml": null as unknown as string,
      "channels/gone-by-draft/channel.yaml": channel("gone1", "hold"),
    }, "drop the class");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    env.snap = await active(env.ctx);
    const viaDraft = await after(byDraft);

    const byPeople = await liveClass("gone2", "gone-by-people");
    await people.remove(env.ctx, ada, "gone-by-people");
    env.snap = await active(env.ctx);
    const viaPeople = await after(byPeople);

    const expected = {
      hosts: [true, true],
      hello: [401, 401],
      claim: { status: "ended", end_reason: "removed", host_id: byDraft.wrappers[0]!.id },
      thread: { state: "ready", claim_id: null, resume: { previous_claim: byDraft.claim, outcome: "removed" } },
      disabled: true,
      liveSessions: 0,
      audited: 1,
    };
    expect(viaDraft).toEqual(expected);
    expect(viaPeople).toEqual({ ...expected, claim: { ...expected.claim, host_id: byPeople.wrappers[0]!.id }, thread: { ...expected.thread, resume: { previous_claim: byPeople.claim, outcome: "removed" } } });
    // History stays: the rows, marked pruned, and one wrapper.pruned event each.
    for (const c of [byDraft, byPeople]) {
      expect((await env.sql`select 1 from events where kind = 'wrapper.pruned' and payload->>'member_id' = ${c.memberId}`).length).toBe(2);
    }
    for (const t of [byDraft.thread, byPeople.thread]) await w.threadVerb(env.ctx, ada, t, "cancel");
  });
});

describe("the People view's action facts", () => {
  test("after fleet: is taken off, the class's manager may still kick its live wrappers, an outsider may not", async () => {
    await reset();
    const { wrappers: [a] } = await fleetOf(1);
    const file = env.snap.files["people/members/qa-worker.yaml"]!;
    const d = await createDraft(env.ctx, ada.memberId, { "people/members/qa-worker.yaml": file.replace(/fleet: .*\n/, "") }, "no longer a class");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    try {
      for (const [who, may] of [["lena", true], ["ada", true], ["bob", false]] as const) {
        const m = await qaMember(who);
        expect(m.fleet).toBeUndefined(); // no token to manage any more
        expect(m.wrappers.map((x: any) => [x.id, x.ephemeral, x.kick])).toEqual([[a!.id, true, may]]);
      }
      // `mue members` lists it under its agent too, as the People page does.
      const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
      const dir = mkdtempSync(`${tmpdir()}/mue-fleet-cli-`);
      try {
        const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, "members"], {
          env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: tokens["ada"]! },
          stdout: "pipe", stderr: "pipe",
        });
        const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        expect([err, exit]).toEqual(["", 0]);
        const lines = out.split("\n");
        const at = lines.findIndex((l) => l.startsWith("@qa-worker "));
        expect(lines[at + 1]).toContain(`${a!.id}  w0 (ephemeral)`);
      } finally {
        server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
      // The verb agrees with the fact, both ways.
      expect((await call("POST", `/v1/wrappers/${a!.id}/kick`, {}, tokens["bob"])).status).toBe(403);
      expect((await call("POST", `/v1/wrappers/${a!.id}/kick`, {}, tokens["lena"])).json).toMatchObject({ pruned: true });
      expect((await qaMember("lena")).wrappers).toEqual([]);
    } finally {
      const back = await createDraft(env.ctx, ada.memberId, { "people/members/qa-worker.yaml": file }, "a class again");
      await mergeDraft(env.ctx, ada, back.id, back.version, back.diff_hash);
    }
  });

  test("a permanent wrapper is never kickable, by anyone", async () => {
    const claude = (await call("GET", "/v1/members")).json["members"].find((m: any) => m.handle === "claude");
    expect((claude.wrappers ?? []).every((x: any) => x.kick === false)).toBe(true);
  });
});

describe("migration 0034", () => {
  test("every existing wrapper becomes its agent's permanent one: claims, affinity, holds and host sessions still resolve", async () => {
    const m = await testEnv();
    try {
      const a = m.actor("ada");
      const claude = m.snap.byHandle.get("claude")!;
      const codex = m.snap.byHandle.get("codex")!;
      await m.sql`insert into hosts (member_id, adverts) values (${claude}, ${m.sql.json({ ...ADVERT, capacity: 5 } as never)})`;
      const th = await w.postRoot(m.ctx, a, "dev/implement", { title: "before", body: "" });
      const o = (await w.offer(m.ctx, claude))!;
      const host = await createSession(m.ctx, claude, "host");
      const orphan = await createSession(m.ctx, codex, "host");
      await m.sql`insert into provider_holds (host_id, provider, until) values (${claude}, 'codex', now() + interval '1 hour')`;
      const next = await w.postRoot(m.ctx, a, "dev/implement", { title: "pinned", body: "" });
      await m.sql`update threads set resume_host_id = ${claude}, affinity_until = now() + interval '1 hour' where id = ${next.id}`;
      // Back to just before 0033.
      await m.sql.unsafe(`
        drop table preview_viewers;
        drop table previews;
        drop table fleet_tokens;
        drop index sessions_host; alter table sessions drop column host_id;
        alter table claims drop constraint claims_host_id_fkey;
        drop trigger hosts_default_id on hosts; drop function hosts_default_id();
        drop index hosts_one_permanent; drop index hosts_member;
        alter table hosts drop constraint hosts_pkey;
        alter table hosts drop column id, drop column name, drop column instance_id, drop column ephemeral, drop column leads,
          drop column offline_after, drop column pruned_at, drop column created_at;
        alter table hosts add primary key (member_id);
        alter table claims add constraint claims_host_id_fkey foreign key (host_id) references members(id);
        delete from schema_migrations where name in ('0033_fleet_wrappers.sql', '0051_previews.sql', '0055_preview_viewers.sql');`);
      await migrate(m.sql);
      expect((await m.sql`select id, member_id, ephemeral, leads, pruned_at from hosts order by id`).map((r) => ({ ...r }))).toEqual([
        // codex held only a host session: it gets its permanent row too.
        ...[{ id: claude, member_id: claude }, { id: codex, member_id: codex }].sort((x, y) => x.id.localeCompare(y.id)).map((r) => ({ ...r, ephemeral: false, leads: true, pruned_at: null })),
      ]);
      expect((await m.sql`select host_id from claims where id = ${o.claim_id}`)[0]!["host_id"]).toBe(claude);
      expect((await m.sql`select host_id from sessions where kind = 'host' order by member_id`).map((r) => r["host_id"]).sort()).toEqual([claude, codex].sort());
      // The backfilled wrapper serves as before: its session, its affinity and its holds.
      const hi = await buildApp(m.ctx).fetch(new Request("http://test/v1/host/hello", { method: "POST", headers: { authorization: `Bearer ${host}`, "content-type": "application/json" }, body: JSON.stringify({ ...ADVERT, capacity: 5 }) }));
      expect(hi.status).toBe(200);
      expect((await tx(m.sql, (t) => w.heldProviders(t, claude))).map((h) => h.provider)).toEqual(["codex"]);
      expect((await w.offer(m.ctx, { memberId: claude, hostId: claude }))!.thread.id).toBe(next.id);
      expect(th.id).toBeTruthy();
      expect(orphan).toBeTruthy();
    } finally {
      await m.close();
    }
  });
});
