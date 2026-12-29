import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active } from "../src/server/config.ts";
import { listPasskeys, loginOptions, MAX_FLOWS, pendingFlows, registerOptions, revokePasskey, rpFrom, SIGN_INS_PER_MINUTE } from "../src/server/passkeys.ts";
import { invite, suspend } from "../src/server/people.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
beforeAll(async () => {
  env = await testEnv();
});
afterAll(() => env.close());

test("the relying party is the HTTPS address the browser used; plain HTTP is refused", () => {
  const rp = rpFrom({ url: "http://127.0.0.1:7420/v1/x", host: "127.0.0.1:7420", forwardedHost: "host1.example.test:10000", forwardedProto: "https" });
  expect(rp).toEqual({ id: "host1.example.test", origin: "https://host1.example.test:10000" });
  expect(() => rpFrom({ url: "http://192.0.2.1:7420/v1/x", host: "192.0.2.1:7420" })).toThrow(Problem);
  expect(rpFrom({ url: "http://localhost:7420/v1/x", host: "localhost:7420" }).origin).toBe("http://localhost:7420");
});

test("only a person's own browser session starts a registration; sign-in options need no session", async () => {
  const rp = { id: "host1.example.test", origin: "https://host1.example.test:10000" };
  const ada = env.actor("ada");
  const asCli = await registerOptions(env.ctx, ada, rp).catch((e) => e);
  expect((asCli as Problem).code).toBe("forbidden");
  const r = await registerOptions(env.ctx, { ...ada, sessionKind: "browser" }, rp);
  expect(r.options.rp.id).toBe("host1.example.test");
  expect(r.options.authenticatorSelection?.residentKey).toBe("required");
  const agent = await registerOptions(env.ctx, { ...env.actor("claude"), sessionKind: "browser" }, rp).catch((e) => e);
  expect((agent as Problem).code).toBe("forbidden");
  const l = await loginOptions(rp, "client-a");
  expect(l.options.rpId).toBe("host1.example.test");
  expect(l.flow).toBeString();
});

const rp = { id: "host1.example.test", origin: "https://host1.example.test:10000" };

test("sign-in options are rate limited per client: a flood from one client is refused, others go on", async () => {
  for (let i = 0; i < SIGN_INS_PER_MINUTE; i++) await loginOptions(rp, "flooder");
  const refused = (await loginOptions(rp, "flooder").catch((e) => e)) as Problem;
  expect([refused.status, refused.code]).toEqual([429, "rate_limited"]);
  expect((await loginOptions(rp, "someone-else")).flow).toBeString();
});

test("refused sign-in requests are not recorded: a flood still gets 429, and the client is let in once its allowed ones age out", async () => {
  const t0 = Date.now();
  try {
    setSystemTime(t0);
    for (let i = 0; i < SIGN_INS_PER_MINUTE; i++) await loginOptions(rp, "hammer");
    setSystemTime(t0 + 30_000);
    for (let i = 0; i < 500; i++) expect(((await loginOptions(rp, "hammer").catch((e) => e)) as Problem).status).toBe(429);
    setSystemTime(t0 + 61_000); // the allowed ones are out of the window; the 500 refused ones were never in it
    for (let i = 0; i < SIGN_INS_PER_MINUTE; i++) expect((await loginOptions(rp, "hammer")).flow).toBeString();
    expect(((await loginOptions(rp, "hammer").catch((e) => e)) as Problem).status).toBe(429);
  } finally {
    setSystemTime();
  }
});

test("pending sign-in flows are capped: many clients cannot grow them without bound", async () => {
  for (let i = 0; i < MAX_FLOWS + 50; i++) await loginOptions(rp, `client-${i}`);
  expect(pendingFlows()).toBe(MAX_FLOWS);
});

describe("another member's passkeys", () => {
  const as = (handle: string, extra: Partial<Actor> = {}): Actor => ({ memberId: env.snap.byHandle.get(handle)!, sessionKind: "browser", ...extra });
  const code = (p: Promise<unknown>) => p.then(() => "ok", (e: Problem) => e.code);
  const plant = async (handle: string, id: string) => {
    await env.sql`insert into passkeys (id, member_id, public_key, name, rp_id) values (${id}, ${env.snap.byHandle.get(handle)!}, ${Buffer.from("k")}, ${id}, ${rp.id})`;
  };
  const ids = async (actor: Actor, member?: string) => ((await listPasskeys(env.ctx, actor, member)) as unknown as { id: string }[]).map((p) => p.id);

  beforeAll(async () => {
    const ada = env.actor("ada");
    await invite(env.ctx, ada, { handle: "bea", name: "Bea" });
    await invite(env.ctx, ada, { handle: "boss", name: "Boss", role: "admin" });
    env.snap = await active(env.ctx);
    for (const [h, id] of [["bea", "pk-bea-1"], ["bea", "pk-bea-2"], ["bea", "pk-bea-3"], ["ada", "pk-ada"], ["boss", "pk-boss"]] as const) await plant(h, id);
  });

  test("an admin lists and removes a member's; an owner's only an owner; a member only their own", async () => {
    expect(await ids(as("bea"))).toEqual(["pk-bea-1", "pk-bea-2", "pk-bea-3"]);
    expect(await code(listPasskeys(env.ctx, as("bea"), "ada"))).toBe("forbidden");
    expect(await code(revokePasskey(env.ctx, as("bea"), "pk-ada"))).toBe("not_found");
    expect(await ids(as("boss", { sessionKind: "cli" }), "@bea")).toEqual(["pk-bea-1", "pk-bea-2", "pk-bea-3"]);
    expect(await code(revokePasskey(env.ctx, as("boss"), "pk-bea-1"))).toBe("ok");
    expect(await code(listPasskeys(env.ctx, as("boss"), "ada"))).toBe("forbidden");
    expect(await code(revokePasskey(env.ctx, as("boss"), "pk-ada"))).toBe("not_found");
    expect(await ids(env.actor("ada"), "boss")).toEqual(["pk-boss"]);
    expect(await code(listPasskeys(env.ctx, as("boss"), "nobody"))).toBe("not_found");
    // Never from a claim or a lead session, even an admin's.
    expect(await code(listPasskeys(env.ctx, as("boss", { sessionKind: "claim", claimId: "cl_x" }), "bea"))).toBe("forbidden");
    expect(await code(revokePasskey(env.ctx, as("boss", { sessionKind: "cli", leadSession: true }), "pk-bea-2"))).toBe("not_found");
    expect(await ids(as("bea"))).toEqual(["pk-bea-2", "pk-bea-3"]);
    const [ev] = await env.sql`select actor_id, payload from events where kind = 'credential.revoked' order by id desc limit 1`;
    expect(ev).toEqual({ actor_id: env.snap.byHandle.get("boss")!, payload: { kind: "passkey", member_id: env.snap.byHandle.get("bea")! } });
  });

  test("suspending a member revokes their passkeys, and restoring them brings none back", async () => {
    await suspend(env.ctx, env.actor("ada"), "bea", true);
    await suspend(env.ctx, env.actor("ada"), "bea", false);
    expect(await ids(as("bea"))).toEqual([]);
    expect(await ids(env.actor("ada"), "boss")).toEqual(["pk-boss"]);
  });
});
