// The Operations page shows a section or action only when `me.can` says so (web parity 4/5): each flag must answer
// exactly as its route does, for an owner, an `operator` agent and a plain member.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createSession } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;

async function call(token: string, method: string, path: string) {
  const res = await app.fetch(new Request(`http://test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
});
afterAll(() => env.close());

test("me.can matches what ops.doctor, ops.lift, ops.remotes and people.audit allow", async () => {
  const seen: Record<string, unknown> = {};
  for (const [handle, other] of [["ada", "claude"], ["codex", "ada"], ["claude", "ada"]] as const) {
    const token = await createSession(env.ctx, env.snap.byHandle.get(handle)!, "cli");
    const can = (await call(token, "GET", "/v1/me")).json["can"];
    seen[handle] = can;
    expect(can.doctor).toBe((await call(token, "GET", "/v1/ops/doctor")).status === 200);
    // An unknown kill switch: an admin gets 404, anyone else the 403 that comes first.
    const lift = (await call(token, "POST", "/v1/ops/kill/ks_none/lift")).status;
    expect([403, 404]).toContain(lift);
    expect(can.lift).toBe(lift === 404);
    expect(can.remotes).toBe((await call(token, "GET", "/v1/ops/remotes")).status === 200);
    expect(can.audit_others).toBe((await call(token, "GET", `/v1/people/${other}/audit`)).status === 200);
    expect((await call(token, "GET", `/v1/people/${handle}/audit`)).status).toBe(200);
    expect(can.runners).toBe((await call(token, "GET", "/v1/runners")).status === 200);
    expect(can.connectors).toBe((await call(token, "GET", "/v1/connectors")).status === 200);
  }
  expect(seen).toEqual({
    ada: { doctor: true, lift: true, remotes: true, audit_others: true, connectors: true, runners: true, previews: false },
    codex: { doctor: true, lift: false, remotes: false, audit_others: false, connectors: false, runners: false, previews: false },
    claude: { doctor: false, lift: false, remotes: false, audit_others: false, connectors: false, runners: false, previews: false },
  });
});
