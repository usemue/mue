// The request cache (`requests`) answers a retried write by its Idempotency-Key. It never keeps a credential in
// plaintext (a webhook's URL and signing secret included), and it is pruned by age so it cannot grow without bound.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { buildApp } from "../src/server/http.ts";
import { opsTick, REQUEST_CACHE_DAYS } from "../src/server/schedule.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let token: string;
const call = (method: string, path: string, key: string, body: unknown = {}) => app.fetch(new Request(`http://test${path}`, {
  method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
}));

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  const ada = env.actor("ada");
  const path = "channels/general/channel.yaml";
  const d = await createDraft(env.ctx, ada.memberId, { [path]: `${(await active(env.ctx)).files[path]!}ops:\n  hooks: {}\n` }, "an intake channel");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  app = buildApp(env.ctx);
  token = await createSession(env.ctx, ada.memberId, "browser");
});
afterAll(() => env.close());

test("a new webhook's URL and signing secret never reach the request cache, even with an Idempotency-Key", async () => {
  const first = await call("POST", "/v1/channels/general/hooks", "hook-1");
  expect(first.status).toBe(200);
  const hook = (await first.json()) as Record<string, string>;
  const secrets = Object.values(hook).filter((v) => typeof v === "string" && v.length >= 24);
  expect(secrets.length).toBeGreaterThan(0);
  const cached = await env.sql`select route, response::text r from requests`;
  expect(cached.filter((c) => c["route"] === "hooks.create")).toEqual([]);
  for (const s of secrets) for (const c of cached) expect(String(c["r"])).not.toContain(s);
  // A retry with the same key is not replayed from the cache: it makes a second webhook.
  const again = (await (await call("POST", "/v1/channels/general/hooks", "hook-1")).json()) as Record<string, string>;
  expect(again["id"]).not.toBe(hook["id"]);
});

test("the ops tick prunes request cache entries older than the cache window, and keeps newer ones", async () => {
  expect((await call("POST", "/v1/channels/general/threads", "thread-1", { title: "Cached", body: "" })).status).toBe(200);
  const [member] = await env.sql`select member_id from requests where key = 'thread-1'`;
  await env.sql`insert into requests (member_id, key, request_id, route, body_hash, status, response, created_at)
                values (${member!["member_id"]}, 'old', 'rq_old', 'threads.create', 'h', 200, '{}', now() - make_interval(days => ${REQUEST_CACHE_DAYS + 1}))`;
  await opsTick(env.ctx);
  expect((await env.sql`select key from requests order by key`).map((r) => r["key"])).toEqual(["thread-1"]);
});
