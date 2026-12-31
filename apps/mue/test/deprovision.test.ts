// Suspension and removal cut a member off at once (`cutOff`): what they issued, what they hold by hand, what is in flight
// while it happens, and the sockets they have open. Each was a gap once: something of theirs outlived it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { createBunWebSocket } from "hono/bun";
import type { Actor } from "../src/domain/access.ts";
import type { Problem } from "../src/domain/problem.ts";
import { answerConnect, askToConnect, collectConnect } from "../src/server/agent-connect.ts";
import { agentSession, authenticate, createSession, issueTicketAs, redeem } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft, stillEnabled } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { tx, type Tx } from "../src/server/db.ts";
import { confirmLink, linkCode, linkVerified } from "../src/server/connector-links.ts";
import { Tailer } from "../src/server/events.ts";
import { enrolWrapper, rotateToken } from "../src/server/fleet.ts";
import { buildApp } from "../src/server/http.ts";
import { setUpMyAgent } from "../src/server/own-agents.ts";
import { loginOptions, loginVerify, registerOptions, registerVerify } from "../src/server/passkeys.ts";
import * as people from "../src/server/people.ts";
import { Tunnels } from "../src/server/preview-gateway.ts";
import { unlinkIdentity } from "../src/server/sso.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
const id = (h: string) => env.snap.byHandle.get(h)!;
const as = (h: string, sessionKind: Actor["sessionKind"] = "browser"): Actor => ({ memberId: id(h), sessionKind });
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e as Problem).code ?? String(e));
const suspend = (h: string) => people.suspend(env.ctx, ada, h, true);
const restore = (h: string) => people.suspend(env.ctx, ada, h, false);
const disabled = async (h: string) => (await env.sql`select 1 from members where id = ${id(h)} and disabled_at is not null`).length > 0;
const liveSessions = async (h: string) => (await env.sql`select 1 from sessions where member_id = ${id(h)} and revoked_at is null and expires_at > now()`).length;
async function merge(changes: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, changes, "deprovision test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}
const person = (h: string, role = "member") => ({ [`people/members/${h}.yaml`]: `id: mb_dp${h}\nname: ${h}\nkind: human\nrole: ${role}\nteams: [people]\n` });

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 5_000) {
  for (const end = Date.now() + ms; !(await cond());) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/**
 * `other` runs while `first`'s transaction has done its part and not committed: it is let go on once `other` finished or
 * waits for a lock, does `last` and commits. Answers how `other` ended.
 */
async function during(first: (t: Tx) => Promise<unknown>, other: () => Promise<unknown>, last?: (t: Tx) => Promise<unknown>): Promise<string> {
  let release!: () => void, reached!: () => void;
  const go = new Promise<void>((r) => (release = r));
  const there = new Promise<void>((r) => (reached = r));
  const side = tx(env.sql, async (t) => {
    await first(t);
    reached();
    await go;
    await last?.(t);
  });
  await Promise.race([there, side]);
  let over = false;
  const p = code(other()).finally(() => (over = true));
  await until(async () => over || (await env.sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length > 0, "the other to finish or wait");
  release();
  await side;
  return p;
}
/** Fails at a lock it would wait for, well before Postgres looks for a deadlock and picks a side: for a `last` that must not wait. */
const noWaiting = (t: Tx) => t`set local lock_timeout = '200ms'`;
/** `other` while `h` is being suspended. */
const whileSuspending = (h: string, other: () => Promise<unknown>) =>
  during(async (t) => people.deprovision(env.ctx, t, await active(env.ctx, t, true), ada.memberId, id(h)), other);

const RUNS = [{ provider: "codex", model: "gpt-6", efforts: ["high"] }];
const YES = { approve: true, run: "codex:gpt-6:high", workspace: "notes" };
const askMachine = async () => {
  const r = await askToConnect(env.ctx, { name: "laptop", os: "linux", arch: "x64", runtime_mode: "full-access", runs: RUNS, workspaces: ["notes"] }, "203.0.113.7");
  return { ...r, code: new URL(r.url).searchParams.get("code")! };
};

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  await merge({
    ...person("bea"), ...person("cal"), ...person("boss", "admin"), ...person("gone", "admin"), ...person("olga", "owner"),
    "people/members/pool.yaml": "id: mb_dppool\nname: pool\nkind: agent\nrole: member\nteams: [agents]\nfleet: { max: 9 }\n",
    "ops/installation.yaml": `${env.snap.files["ops/installation.yaml"]!.replace(/^own_agents:[\s\S]*$/m, "").trimEnd()}\nleads: leads\nown_agents:\n  kinds: [assistant]\n`,
    "channels/leads/channel.yaml": "schema: 1\nid: ch_dpleads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n",
    "channels/busywork/channel.yaml": "schema: 1\nid: ch_dpbusy\ntitle: Busy work\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\naccess:\n  grants:\n    work: [member:claude]\n",
    "channels/desk/channel.yaml": "schema: 1\nid: ch_dpdesk\ntitle: Desk\naccess:\n  grants:\n    post: [role:member]\n    claim: [role:member]\n",
  });
  await setUpMyAgent(env.ctx, as("bea"));
  env.snap = await active(env.ctx);
  await setUpMyAgent(env.ctx, as("olga"));
  env.snap = await active(env.ctx);
});
// Everyone is back, but for whoever a test removed.
beforeEach(async () => { await env.sql`update members set disabled_at = null where id = any(${[...env.snap.members.keys()]})`; });
afterAll(() => env.close());

describe("tickets", () => {
  test("those a suspended admin issued for others are void, now and after a restore; another admin's still work", async () => {
    const login = await issueTicketAs(env.ctx, as("boss"), "login", "cal", "7 days");
    const host = await issueTicketAs(env.ctx, as("boss"), "host", "claude");
    const hers = await issueTicketAs(env.ctx, ada, "login", "cal");
    await suspend("boss");
    expect(await code(redeem(env.ctx, login.ticket, ["login"], "browser", null))).toBe("ticket_invalid");
    expect(await code(redeem(env.ctx, host.ticket, ["host"], "host", null))).toBe("ticket_invalid");
    await restore("boss");
    expect(await code(redeem(env.ctx, login.ticket, ["login"], "browser", null))).toBe("ticket_invalid");
    expect(await code(redeem(env.ctx, hers.ticket, ["login"], "browser", null))).toBe("ok");
  });

  test("an old login link stays dead after a restore, and a new one signs in", async () => {
    const old = await issueTicketAs(env.ctx, ada, "login", "cal");
    await suspend("cal");
    expect(await code(redeem(env.ctx, old.ticket, ["login"], "browser", null))).toBe("forbidden");
    await restore("cal");
    expect(await code(redeem(env.ctx, old.ticket, ["login"], "browser", null))).toBe("ticket_invalid");
    const fresh = await issueTicketAs(env.ctx, ada, "login", "cal");
    expect(await code(redeem(env.ctx, fresh.ticket, ["login"], "browser", null))).toBe("ok");
  });

  test("removing an admin voids what they issued too, and gives back what they held", async () => {
    const t = await issueTicketAs(env.ctx, as("gone"), "login", "cal", "7 days");
    const th = await w.postRoot(env.ctx, ada, "desk", { title: "held", body: "" });
    await w.claim(env.ctx, as("gone"), th.id);
    await people.remove(env.ctx, ada, "gone");
    expect(await code(redeem(env.ctx, t.ticket, ["login"], "browser", null))).toBe("ticket_invalid");
    expect(await w.getThread(env.sql, th.id)).toMatchObject({ state: "ready", claim_id: null });
    env.snap = await active(env.ctx);
  });

  test("a machine approved for their agent and not connected yet is not after a restore", async () => {
    const m = await askMachine();
    await answerConnect(env.ctx, as("bea"), { code: m.code, ...YES });
    await suspend("bea");
    await restore("bea");
    expect(await code(collectConnect(env.ctx, m.secret, null))).toBe("connect_gone");
  });
});

describe("one way to suspend", () => {
  test("whoever decides it, a person's own agent goes with them and the last enabled owner stays", async () => {
    const host = await createSession(env.ctx, id("bea-agent"), "host");
    const run = (h: string) => tx(env.sql, async (t) => people.deprovision(env.ctx, t, await active(env.ctx, t, true), null, id(h)));
    await run("bea");
    expect([await disabled("bea"), await disabled("bea-agent")]).toEqual([true, true]);
    expect(await code(authenticate(env.ctx, host))).toBe("unauthenticated");
    await run("olga");
    expect(await code(run("ada"))).toBe("last_owner");
    expect(await disabled("ada")).toBe(false);
  });
});

describe("threads held by hand", () => {
  test("go back to the queue, with the hand-off of the last run as it was", async () => {
    const th = await w.postRoot(env.ctx, ada, "desk", { title: "held", body: "" });
    await env.sql`update threads set resume = ${env.sql.json({ previous_claim: "cl_before", outcome: "exited" })} where id = ${th.id}`;
    const c = await w.claim(env.ctx, as("cal"), th.id);
    await suspend("cal");
    expect(await w.getThread(env.sql, th.id)).toMatchObject({ state: "ready", claim_id: null, resume: { previous_claim: "cl_before" } });
    expect(await w.getClaim(env.sql, c.claim_id)).toMatchObject({ status: "ended", end_reason: "suspended" });
    const [ev] = await env.sql`select from_state, to_state, actor_id, payload from events where thread_id = ${th.id} and kind = 'thread.state' order by id desc limit 1`;
    expect(ev).toEqual({ from_state: "claimed", to_state: "ready", actor_id: ada.memberId, payload: { reason: "suspended" } });
  });
});

describe("while people post on the thread they hold", () => {
  /** A thread `h` holds: by hand, or an agent by the claim of an offer. Answers with who acts for them there. */
  const held = async (h: string): Promise<{ thread: string; holder: Actor }> => {
    if (env.snap.members.get(id(h))!.kind === "human") {
      const th = await w.postRoot(env.ctx, ada, "desk", { title: "busy", body: "" });
      await w.claim(env.ctx, as(h), th.id);
      return { thread: th.id, holder: as(h) };
    }
    const th = await w.postRoot(env.ctx, ada, "busywork", { title: "busy", body: "" });
    await env.sql`insert into hosts (member_id, adverts) values (${id(h)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 5, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
    const offer = await w.offer(env.ctx, id(h), th.id);
    const holder = (await authenticate(env.ctx, offer!.claim_token!)).actor;
    await w.claim(env.ctx, holder, th.id);
    return { thread: th.id, holder };
  };
  // The reply has the thread and the suspension waits for it. What the reply then names, its author, must be free.
  for (const [how, h] of [["by hand", "cal"], ["by an agent's claim", "claude"]] as const) {
    for (const by of ["the member", "an owner"] as const) {
      test(`held ${how}, ${by} posting: both go through`, async () => {
        const { thread, holder } = await held(h);
        const poster = by === "an owner" ? as("olga") : holder;
        const ended = await during((t) => w.getThread(t, thread, true), () => suspend(h), async (t) => {
          await noWaiting(t);
          await w.replyIn(t, env.snap, poster, thread, "still here");
        });
        expect(ended).toBe("ok");
        expect(await disabled(h)).toBe(true);
        expect(await env.sql`select 1 from messages where thread_id = ${thread} and body = 'still here'`).toHaveLength(1);
        expect(await w.getThread(env.sql, thread)).toMatchObject({ state: "ready", claim_id: null });
      });
    }
  }

  test("an owner with an own agent: the rows are locked in ID order, all at once", async () => {
    const agent = id("olga-agent");
    expect(agent < id("olga")).toBe(true);
    const ended = await during((t) => stillEnabled(t, agent), () => suspend("olga"), async (t) => {
      await noWaiting(t);
      await stillEnabled(t, id("olga"));
    });
    expect(ended).toBe("ok");
    expect([await disabled("olga"), await disabled("olga-agent")]).toEqual([true, true]);
  });
});

describe("class tokens", () => {
  const enrol = (token: string) => code(enrolWrapper(env.ctx, { token, name: null, instance_id: null, client: "deprovision" }));

  test("one a suspended admin made enrols nobody, now and after a restore; its wrappers run on, and a new one enrols", async () => {
    const { token } = await rotateToken(env.ctx, as("boss"), "pool");
    const wrapper = await enrolWrapper(env.ctx, { token, name: null, instance_id: null, client: "deprovision" });
    await suspend("boss");
    expect(await enrol(token)).toBe("token_invalid");
    expect(await env.sql`select 1 from fleet_tokens where created_by = ${id("boss")} and revoked_at is not null and revoked_by = ${ada.memberId}`).toHaveLength(1);
    await restore("boss");
    expect(await enrol(token)).toBe("token_invalid");
    expect((await authenticate(env.ctx, wrapper.token)).actor.memberId).toBe(id("pool"));
    expect(await enrol((await rotateToken(env.ctx, ada, "pool")).token)).toBe("ok");
  });

  test("another admin's stays", async () => {
    const { token } = await rotateToken(env.ctx, ada, "pool");
    await suspend("boss");
    expect(await enrol(token)).toBe("ok");
  });

  test("one a removed admin made enrols nobody", async () => {
    await merge(person("left", "admin"));
    const { token } = await rotateToken(env.ctx, as("left"), "pool");
    await people.remove(env.ctx, ada, "left");
    env.snap = await active(env.ctx);
    expect(await enrol(token)).toBe("token_invalid");
  });

  test("a suspended class's own, made by another admin, enrols nobody, now and after a restore, until a new one is made", async () => {
    const { token } = await rotateToken(env.ctx, as("boss"), "pool");
    await suspend("pool");
    expect(await enrol(token)).toBe("token_invalid");
    await restore("pool");
    expect(await enrol(token)).toBe("token_invalid");
    expect(await env.sql`select 1 from fleet_tokens where member_id = ${id("pool")} and created_by = ${id("boss")} and revoked_by = ${ada.memberId} and revoked_at is not null`).not.toHaveLength(0);
    expect(await enrol((await rotateToken(env.ctx, ada, "pool")).token)).toBe("ok");
  });

  test("a removed class's own enrols nobody", async () => {
    await merge({ "people/members/tub.yaml": "id: mb_dptub\nname: tub\nkind: agent\nrole: member\nteams: [agents]\nfleet: { max: 9 }\n" });
    const { token } = await rotateToken(env.ctx, as("boss"), "tub");
    expect(await enrol(token)).toBe("ok");
    await people.remove(env.ctx, ada, "tub");
    env.snap = await active(env.ctx);
    expect(await enrol(token)).toBe("token_invalid");
  });

  test("none is made while its admin is suspended, and the live one stays", async () => {
    const { token } = await rotateToken(env.ctx, ada, "pool");
    expect(await whileSuspending("boss", () => rotateToken(env.ctx, as("boss"), "pool"))).toBe("forbidden");
    expect(await enrol(token)).toBe("ok");
  });
});

describe("linked chat accounts", () => {
  const claimed = async (h: string, user: string) => {
    const url = await linkCode(env.ctx, "fake", { app: "a", workspace: "T1", user });
    return (await confirmLink(env.ctx, as(h), new URL(url!).searchParams.get("code")!)).verify;
  };
  const verified = (verify: string, user: string) => linkVerified(env.ctx, "fake", verify, { workspace: "T1", user });
  const linked = async (h: string) => (await env.sql<{ external_user: string }[]>`select external_user from connector_identities where member_id = ${id(h)}`).map((r) => r.external_user);

  test("a restored member links again; another member's link stays", async () => {
    expect(await verified(await claimed("cal", "UCAL"), "UCAL")).toBe("linked");
    expect(await verified(await claimed("boss", "UBOSS"), "UBOSS")).toBe("linked");
    // Claimed, and not signed in to the platform yet.
    const half = await claimed("cal", "UHALF");
    await suspend("cal");
    await restore("cal");
    expect(await linked("cal")).toEqual([]);
    expect(await linked("boss")).toEqual(["UBOSS"]);
    expect(await verified(half, "UHALF")).toBe("expired");
    expect(await verified(await claimed("cal", "UCAL"), "UCAL")).toBe("linked");
  });

  test("none is made meanwhile", async () => {
    const url = await linkCode(env.ctx, "fake", { app: "a", workspace: "T1", user: "UNEW" });
    expect(await whileSuspending("cal", () => confirmLink(env.ctx, as("cal"), new URL(url!).searchParams.get("code")!))).toBe("forbidden");
    await restore("cal");
    const verify = await claimed("cal", "ULATE");
    let result = "";
    expect(await whileSuspending("cal", async () => { result = await verified(verify, "ULATE"); })).toBe("ok");
    expect(result).toBe("expired");
    await restore("cal");
    expect(await linked("cal")).toEqual([]);
  });
});

describe("in flight while a suspension commits", () => {
  test("a login link signs nobody in, and leaves no session for after a restore", async () => {
    const t = await issueTicketAs(env.ctx, ada, "login", "cal");
    await env.sql`update sessions set revoked_at = now() where member_id = ${id("cal")}`;
    expect(await whileSuspending("cal", () => redeem(env.ctx, t.ticket, ["login"], "browser", null))).toBe("forbidden");
    await restore("cal");
    expect(await liveSessions("cal")).toBe(0);
  });

  test("a link the suspended admin issued, redeemed by someone else", async () => {
    const t = await issueTicketAs(env.ctx, as("boss"), "login", "cal");
    expect(await whileSuspending("boss", () => redeem(env.ctx, t.ticket, ["login"], "browser", null))).toBe("ticket_invalid");
  });

  test("the other way round: a sign-in that came first is revoked with the rest", async () => {
    let token = "";
    const suspended = await during(async (t) => {
      await stillEnabled(t, id("cal"));
      token = await createSession(env.ctx, id("cal"), "browser", null, t);
    }, () => suspend("cal"));
    expect(suspended).toBe("ok");
    await restore("cal");
    expect(await code(authenticate(env.ctx, token))).toBe("unauthenticated");
  });

  test("their own requests make no ticket, claim or approval that outlives it", async () => {
    const th = await w.postRoot(env.ctx, ada, "desk", { title: "taken meanwhile", body: "" });
    const m = await askMachine();
    const tickets = async () => (await env.sql`select 1 from enrolment_tickets where used_at is null and expires_at > now()`).length;
    const before = await tickets();
    const ended: Record<string, string> = {};
    for (const [what, who, run] of [
      ["ticket", "boss", () => issueTicketAs(env.ctx, as("boss"), "login", "cal")],
      ["agent set-up", "bea", () => setUpMyAgent(env.ctx, as("bea"))],
      ["claim", "cal", () => w.claim(env.ctx, as("cal"), th.id)],
      ["approval", "bea", () => answerConnect(env.ctx, as("bea"), { code: m.code, ...YES })],
    ] as const) {
      ended[what] = await whileSuspending(who, run);
      await restore(who);
    }
    expect(ended).toEqual({ ticket: "forbidden", "agent set-up": "forbidden", claim: "forbidden", approval: "forbidden" });
    expect(await tickets()).toBeLessThanOrEqual(before);
    expect((await w.getThread(env.sql, th.id)).state).toBe("ready");
    expect(await env.sql`select 1 from agent_connects where approved_by is not null and collected_at is null and expires_at > now()`).toHaveLength(0);
  });

  test("an approved machine gets no session", async () => {
    const m = await askMachine();
    await answerConnect(env.ctx, as("bea"), { code: m.code, ...YES });
    expect(await whileSuspending("bea", () => collectConnect(env.ctx, m.secret, null))).toBe("forbidden");
    await restore("bea");
    expect(await liveSessions("bea-agent")).toBe(0);
  });

  test("an agent gets no session for its leads", async () => {
    await content.createProject(env.ctx, ada, { goal: "Led while suspended", lead: "claude", lead_channel: "leads" });
    expect(await whileSuspending("claude", () => agentSession(env.ctx, id("claude")))).toBe("forbidden");
    await restore("claude");
    expect(await liveSessions("claude")).toBe(0);
  });
});

describe("passkeys in flight", () => {
  const rp = { id: "mue.example.test", origin: "https://mue.example.test" };
  /** The few CBOR shapes a passkey is written in: integers, bytes, text and maps. */
  const cbor = (v: unknown): Buffer => {
    const headed = (major: number, n: number) => Buffer.from(n < 24 ? [major << 5 | n] : n < 256 ? [major << 5 | 24, n] : [major << 5 | 25, n >> 8, n & 255]);
    if (typeof v === "number") return v < 0 ? headed(1, -1 - v) : headed(0, v);
    if (typeof v === "string") return Buffer.concat([headed(3, Buffer.byteLength(v)), Buffer.from(v)]);
    if (Buffer.isBuffer(v)) return Buffer.concat([headed(2, v.length), v]);
    const m = v as Map<unknown, unknown>;
    return Buffer.concat([headed(5, m.size), ...[...m].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  };
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();
  const clientData = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin: rp.origin, crossOrigin: false }));
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  /** A device's passkey, and its answer to a registration. */
  const device = (challenge: string) => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
    const raw = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
    const authData = Buffer.concat([sha(rp.id), Buffer.from([0x45]), u32(0), Buffer.alloc(16), Buffer.from([0, raw.length]), raw, cose]);
    const credential = raw.toString("base64url");
    return {
      credential, privateKey,
      response: { id: credential, rawId: credential, type: "public-key", clientExtensionResults: {}, response: {
        clientDataJSON: clientData("webauthn.create", challenge).toString("base64url"),
        attestationObject: cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]])).toString("base64url"),
      } } as never,
    };
  };
  const signIn = (d: { credential: string; privateKey: KeyObject }, challenge: string, counter: number) => {
    const authenticatorData = Buffer.concat([sha(rp.id), Buffer.from([0x05]), u32(counter)]);
    const client = clientData("webauthn.get", challenge);
    return { id: d.credential, rawId: d.credential, type: "public-key", clientExtensionResults: {}, response: {
      clientDataJSON: client.toString("base64url"), authenticatorData: authenticatorData.toString("base64url"),
      signature: sign("sha256", Buffer.concat([authenticatorData, sha(client)]), d.privateKey).toString("base64url"),
    } } as never;
  };
  const register = async (h: string) => {
    const o = await registerOptions(env.ctx, as(h), rp);
    const d = device(o.options.challenge);
    return { d, verify: () => registerVerify(env.ctx, as(h), rp, { flow: o.flow, response: d.response }) };
  };
  const login = async (d: { credential: string; privateKey: KeyObject }, counter: number) => {
    const o = await loginOptions(rp, "deprovision");
    return () => loginVerify(env.ctx, rp, { flow: o.flow, response: signIn(d, o.options.challenge, counter) }, null, "deprovision");
  };

  test("a passkey signs in; one used while its owner is suspended does not", async () => {
    const { d, verify } = await register("cal");
    await verify();
    const { token } = await (await login(d, 1))();
    expect((await authenticate(env.ctx, token)).actor.memberId).toBe(id("cal"));
    const again = await login(d, 2);
    expect(await whileSuspending("cal", again)).toBe("forbidden");
    await restore("cal");
    expect(await liveSessions("cal")).toBe(0);
    expect(await code((await login(d, 3))())).toBe("unauthenticated");
  });

  test("none is planted meanwhile", async () => {
    const planted = await register("cal");
    expect(await whileSuspending("cal", planted.verify)).toBe("forbidden");
    await restore("cal");
    expect(await env.sql`select 1 from passkeys where member_id = ${id("cal")} and revoked_at is null`).toHaveLength(0);
  });

  test("a passkey removed while it signs in does not", async () => {
    const { d, verify } = await register("cal");
    await verify();
    const go = await login(d, 1);
    expect(await during((t) => t`update passkeys set revoked_at = now() where id = ${d.credential}`, go)).toBe("unauthenticated");
  });
});

describe("open sockets", () => {
  test("a suspended member's live feed and a wrapper's tunnel close at once, and so does a feed whose sign-in account was unlinked; another one stays", async () => {
    const tailer = new Tailer(env.sql, 20);
    await tailer.start();
    const { upgradeWebSocket, websocket } = createBunWebSocket();
    env.ctx.previewDomain = "preview.localhost";
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: buildApp(env.ctx, { tailer, upgradeWebSocket, tunnels: new Tunnels() }).fetch, websocket });
    const open = async (path: string, headers: Record<string, string> = {}) => {
      const s = { closed: null as number | null, ws: new WebSocket(`ws://127.0.0.1:${server.port}${path}`, { headers } as never) };
      s.ws.onclose = (e) => void (s.closed = e.code);
      await until(() => s.ws.readyState === WebSocket.OPEN, `${path} to open`);
      return s;
    };
    try {
      const feed = async (h: string) => open(`/v1/sync?token=${await createSession(env.ctx, id(h), "cli")}`);
      const [cal, bea, boss] = [await feed("cal"), await feed("bea"), await feed("boss")];
      const tunnel = await open("/v1/host/tunnel", { authorization: `Bearer ${await createSession(env.ctx, id("bea-agent"), "host")}` });
      await suspend("cal");
      await until(() => cal.closed !== null, "the feed to close");
      // Their agent's tunnel goes with them.
      await suspend("bea");
      await until(() => bea.closed !== null && tunnel.closed !== null, "the feed and the tunnel to close");
      const token = await createSession(env.ctx, id("boss"), "browser");
      await env.sql`insert into member_identities (id, provider_id, issuer, subject, member_id, linked_via) values ('mi_feed', 'google', 'https://accounts.google.com', 'feed', ${id("boss")}, 'self')`;
      await env.sql`update sessions set identity_id = 'mi_feed', reauth_at = now() + interval '1 hour' where token_hash = ${createHash("sha256").update(token).digest("hex")}`;
      const linked = await open(`/v1/sync?token=${token}`);
      await unlinkIdentity(env.ctx, { memberId: id("boss"), sessionKind: "browser" }, "mi_feed");
      await until(() => linked.closed !== null, "the feed of the unlinked account to close");
      expect([cal.closed, bea.closed, tunnel.closed, linked.closed, boss.closed]).toEqual([4401, 4401, 4401, 4401, null]);
      boss.ws.close();
    } finally {
      delete env.ctx.previewDomain;
      // Not awaited: in Bun 1.3 it never settles once a WebSocket was closed from the server.
      void server.stop(true);
      tailer.stop();
    }
  });
});
