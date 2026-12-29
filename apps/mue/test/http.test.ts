import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createSession, issueTicket } from "../src/server/auth.ts";
import { buildApp, waitOf } from "../src/server/http.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { offer, postRoot, report, runThread, threadVerb } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let app: ReturnType<typeof buildApp>;
let token: string;
let hostToken: string;

async function call(method: string, path: string, body?: unknown, auth = token, key?: string) {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method,
    headers: { authorization: `Bearer ${auth}`, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  const t = await issueTicket(env.ctx, "cli-login", env.snap.byHandle.get("ada")!, null);
  token = (await call("POST", "/v1/auth/exchange", { ticket: t }, "")).json["token"];
  const h = await issueTicket(env.ctx, "host", env.snap.byHandle.get("claude")!, null);
  hostToken = (await call("POST", "/v1/host/enrol", { ticket: h }, "")).json["token"];
});
afterAll(() => env.close());

describe("http", () => {
  test("installation guide and agent skill are public without exposing or redeeming a ticket", async () => {
    for (const path of ["/install", "/install/SKILL.md"]) {
      const response = await app.fetch(new Request(`http://test${path}?ticket=private-ticket`));
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toBeNull();
      const text = await response.text();
      expect(text).toContain("mue login");
      expect(text).toContain("/cli/install.sh");
      expect(text).toContain("15 minutes");
      expect(text).toContain("mue host enrol");
      expect(text).toContain("24 hours");
      expect(text).not.toContain("private-ticket");
    }
    const page = await app.fetch(new Request("http://test/install"));
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain('href="/install/SKILL.md"');
    const skill = await app.fetch(new Request("http://test/install/SKILL.md"));
    expect(skill.headers.get("content-type")).toContain("text/plain");
    expect(await skill.text()).toContain("name: mue-install");
  });

  test("the operating skill is public as plain text and the installation skill points at it", async () => {
    for (const path of ["/skill", "/skill/SKILL.md"]) {
      const response = await app.fetch(new Request(`http://test${path}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("content-type")).toContain("text/plain");
      const text = await response.text();
      expect(text).toStartWith("---\nname: mue\n");
      expect(text).toContain("mue exits <thread>");
    }
    expect(await (await app.fetch(new Request("http://test/install/SKILL.md"))).text()).toContain("http://test/skill/SKILL.md");
  });

  test("CLI tickets carry public installation links and remain private and single-use", async () => {
    expect((await call("POST", "/v1/auth/tickets", { purpose: "cli-login", handle: "ada" }, "")).status).toBe(401);
    const response = await app.fetch(new Request("http://test/v1/auth/tickets", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "cli-login", handle: "ada" }),
    }));
    expect(response.headers.get("cache-control")).toBe("no-store");
    const ticket = await response.json();
    expect(ticket.install_url).toBe("http://test/install");
    expect(ticket.skill_url).toBe("http://test/install/SKILL.md");
    expect(ticket.command).toBe(`mue login --server 'http://test' --ticket '${ticket.ticket}'`);
    expect(ticket.expires_in).toBe("15 minutes");
    expect((await call("POST", "/v1/auth/exchange", { ticket: ticket.ticket }, "")).status).toBe(200);
    expect((await call("POST", "/v1/auth/exchange", { ticket: ticket.ticket }, "")).status).toBe(401);
    const agentToken = await createSession(env.ctx, env.snap.byHandle.get("claude")!, "cli");
    expect((await call("POST", "/v1/auth/tickets", { purpose: "cli-login", handle: "ada" }, agentToken)).status).toBe(403);
    expect((await call("POST", "/v1/auth/tickets", { purpose: "cli-login", handle: "claude" }, agentToken)).json["skill_url"]).toBe(ticket.skill_url);
  });

  test("creating an agent returns CLI setup, while invalid kinds and unauthorized invitations are refused", async () => {
    const result = await call("POST", "/v1/people/invite", { handle: "helper", name: "Helper", kind: "agent" });
    expect(result.status).toBe(200);
    expect(result.json["kind"]).toBe("agent");
    expect(result.json["cli"].skill_url).toBe("http://test/install/SKILL.md");
    // An agent is a member plus its wrapper: the host ticket comes with it and enrols that agent.
    expect(result.json["host"].command).toBe(`MUE_HOST_HOME=~/.mue/host-helper mue host enrol --server 'http://test' --ticket '${result.json["host"].ticket}'`);
    expect(result.json["host"].run).toBe("MUE_HOST_HOME=~/.mue/host-helper mue host run");
    expect(result.json["host"].expires_in).toBe("24 hours");
    const enrolled = await call("POST", "/v1/host/enrol", { ticket: result.json["host"].ticket }, "");
    expect(enrolled.json["handle"]).toBe("helper");
    const issued = await call("POST", "/v1/auth/tickets", { purpose: "host", handle: "helper" });
    expect(issued.json["command"]).toContain(`--ticket '${issued.json["ticket"]}'`);
    const members = await call("GET", "/v1/members");
    expect(members.json["members"].find((m: { handle: string }) => m.handle === "helper").kind).toBe("agent");
    const exchanged = await call("POST", "/v1/auth/exchange", { ticket: result.json["cli"].ticket }, "");
    expect(exchanged.status).toBe(200);
    expect((await call("GET", "/v1/me", undefined, exchanged.json["token"])).json["member"].handle).toBe("helper");
    expect((await call("POST", "/v1/people/invite", { handle: "bad-kind", kind: "robot" })).status).toBe(422);
    expect((await call("POST", "/v1/people/invite", { handle: "no-access", kind: "agent" }, exchanged.json["token"])).status).toBe(403);
  });

  test("GET /v1/failed: limit is 1 to 100 (else 422), and total counts every failed thread whatever the limit", async () => {
    const ada = env.actor("ada");
    for (const title of ["Failed one", "Failed two"]) {
      const th = await postRoot(env.ctx, ada, "general", { title, body: "" });
      await threadVerb(env.ctx, ada, th.id, "fail", { reason: "test" });
    }
    const all = await call("GET", "/v1/failed");
    expect(all.status).toBe(200);
    expect(all.json["total"]).toBeGreaterThanOrEqual(2);
    expect(all.json["total"]).toBe(all.json["threads"].length);
    const one = await call("GET", "/v1/failed?limit=1");
    expect(one.status).toBe(200);
    expect(one.json["threads"].length).toBe(1);
    expect(one.json["total"]).toBe(all.json["total"]);
    for (const bad of ["-1", "abc", "0", "101", "1.5"]) {
      const r = await call("GET", `/v1/failed?limit=${bad}`);
      expect([bad, r.status, r.json["code"]]).toEqual([bad, 422, "bad_limit"]);
    }
    expect((await call("GET", "/v1/channels/general/threads?limit=abc")).status).toBe(422);
  });

  test("GET /v1/failed for a fallback claim leaves out its failed source once the source channel is retired", async () => {
    const ada = env.actor("ada");
    const chan = `schema: 1\nid: ch_failretired000000000000000\ntitle: Retired source\nprocess:\n  script: run.ts\n  on_error: { channel: /ops/script-fix }\n  exits:\n    ok: { kind: settle }\naccess:\n  grants:\n    work: [member:codex]\n`;
    const files = { "channels/ops/failsrc/channel.yaml": chan, "channels/ops/failsrc/run.ts": "console.log('hi')\n" };
    let d = await createDraft(env.ctx, ada.memberId, files, "script source");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const codex = (await active(env.ctx)).byHandle.get("codex")!;
    await env.sql`insert into hosts (member_id, adverts) values (${codex}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 4, scripts: true, runs: [{ provider: "codex", model: "gpt-6.1-sol", efforts: ["medium"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
    // The script fails; the server opens the fallback with a grant scoped to the source thread, and its claim is activated.
    const src = await postRoot(env.ctx, ada, "ops/failsrc", { title: "Retired source", body: "{}" });
    await runThread(env.ctx, ada, src.id, { for: "codex" });
    const run = (await offer(env.ctx, codex, src.id))!;
    await report(env.ctx, codex, run.claim_id, { outcome: "script_error", exit_code: 1, stderr_tail: "boom" });
    const [fb] = await env.sql<{ id: string }[]>`select id from threads where parent_id = ${src.id} and system_grant is not null`;
    const fix = (await offer(env.ctx, codex, fb!.id))!;
    expect((await call("POST", `/v1/threads/${fb!.id}/claim`, {}, fix.claim_token!)).status).toBe(200);
    const other = await postRoot(env.ctx, ada, "general", { title: "Unrelated failure", body: "" });
    await threadVerb(env.ctx, ada, other.id, "fail", { reason: "test" });
    expect((await call("GET", "/v1/failed", undefined, fix.claim_token!)).json["threads"].map((t: { id: string }) => t.id)).toContain(src.id);

    d = await createDraft(env.ctx, ada.memberId, { "channels/ops/failsrc/channel.yaml": null, "channels/ops/failsrc/run.ts": null }, "retire the source");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const listed = await call("GET", "/v1/failed", undefined, fix.claim_token!);
    expect(listed.status).toBe(200);
    const ids = listed.json["threads"].map((t: { id: string }) => t.id);
    expect(ids).not.toContain(src.id);
    expect(ids).toContain(other.id);
    expect(listed.json["total"]).toBe(ids.length);
  });

  test("auth: tickets are single-use; no token is 401", async () => {
    expect((await call("GET", "/v1/me", undefined, "")).status).toBe(401);
    const t = await issueTicket(env.ctx, "cli-login", env.snap.byHandle.get("ada")!, null);
    expect((await call("POST", "/v1/auth/exchange", { ticket: t }, "")).status).toBe(200);
    expect((await call("POST", "/v1/auth/exchange", { ticket: t }, "")).json["code"]).toBe("ticket_invalid");
    const me = await call("GET", "/v1/me");
    expect(me.json["member"].handle).toBe("ada");
    expect(me.json["role"]).toBe("owner");
  });

  test("people's sessions slide: using one moves its expiry to a full lifetime from now", async () => {
    await env.sql`update sessions set expires_at = now() + interval '2 days' where kind = 'cli'`;
    expect((await call("GET", "/v1/me")).status).toBe(200);
    const hash = new Bun.CryptoHasher("sha256").update(token).digest("hex");
    const [r] = await env.sql`select expires_at > now() + interval '89 days' ok from sessions where token_hash = ${hash}`;
    expect(r!["ok"]).toBe(true);
  });

  test("sessions identify the authenticated session even when two browsers have the same device name", async () => {
    const signIn = async () => {
      const ticket = await issueTicket(env.ctx, "login", env.snap.byHandle.get("ada")!, null);
      const response = await app.fetch(new Request(`http://test/login?t=${encodeURIComponent(ticket)}`, { headers: { "user-agent": "Same browser on the same device" } }));
      expect(response.status).toBe(302);
      const cookie = response.headers.get("set-cookie");
      if (!cookie) throw new Error("Login did not set a session cookie");
      return cookie.split(";")[0]!;
    };
    const list = async (cookie: string): Promise<{ id: string; current: boolean; device: string }[]> => {
      const response = await app.fetch(new Request("http://test/v1/sessions", { headers: { cookie } }));
      expect(response.status).toBe(200);
      return response.json();
    };
    const firstCookie = await signIn();
    const secondCookie = await signIn();
    const first = await list(firstCookie);
    const second = await list(secondCookie);
    const currentFirst = first.filter((s) => s.current);
    const currentSecond = second.filter((s) => s.current);
    expect(currentFirst).toHaveLength(1);
    expect(currentSecond).toHaveLength(1);
    expect(currentFirst[0]!.id).not.toBe(currentSecond[0]!.id);
    expect(first.some((s) => s.id === currentSecond[0]!.id && !s.current)).toBe(true);
    expect(second.some((s) => s.id === currentFirst[0]!.id && !s.current)).toBe(true);
    expect(currentFirst[0]!.device).toBe(currentSecond[0]!.device);
  });

  test("post, read, idempotent replay, problem+json", async () => {
    const r1 = await call("POST", "/v1/channels/dev%2Fimplement/threads", { title: "Via HTTP", body: "hello" }, token, "k1");
    expect(r1.status).toBe(200);
    const r2 = await call("POST", "/v1/channels/dev%2Fimplement/threads", { title: "Via HTTP", body: "hello" }, token, "k1");
    expect(r2.json["id"]).toBe(r1.json["id"]);
    const r3 = await call("POST", "/v1/channels/dev%2Fimplement/threads", { title: "Other", body: "" }, token, "k1");
    expect(r3.json["code"]).toBe("idempotency_mismatch");
    const th = await call("GET", `/v1/threads/${r1.json["id"]}`);
    expect(th.json["thread"].title).toBe("Via HTTP");
    expect(th.json["messages"][0].body).toBe("hello");
    const bad = await call("POST", `/v1/threads/${r1.json["id"]}/exit`, { exit: "done" });
    expect(bad.status).toBe(422);
    expect(bad.json["missing"]).toContain("fields.pr");
    expect((await call("GET", "/v1/threads/th_00000000000000000000000000")).status).toBe(404);
    const chans = await call("GET", "/v1/channels");
    expect((chans.json as unknown as { path: string }[]).map((c) => c.path)).toContain("dev/implement");
  });

  test("host protocol: hello, offer, activate, heartbeat; member tokens cannot call it", async () => {
    expect((await call("POST", "/v1/host/hello", {})).status).toBe(403);
    const hello = await call("POST", "/v1/host/hello", { version: "test", workspaces: ["monorepo"], capacity: 1, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] }, hostToken);
    expect(hello.json["member"]).toBe("claude");
    expect(Object.keys(hello.json["skill"])).toContain("skills/mue/SKILL.md");
    const offer = await call("POST", "/v1/host/offer", { wait_ms: 0 }, hostToken);
    expect(offer.json["claim_token"]).toBeString();
    expect((await call("POST", `/v1/claims/${offer.json["claim_id"]}/activate`, {}, hostToken)).json["status"]).toBe("active");
    const claimTok = offer.json["claim_token"] as string;
    const tid = offer.json["thread"].id as string;
    expect((await call("POST", `/v1/threads/${tid}/claim`, {}, claimTok)).json["status"]).toBe("active");
    const ex = await call("POST", `/v1/threads/${tid}/exit`, { exit: "give_up", reason: "test" }, claimTok);
    expect(ex.json["state"]).toBe("failed");
    // The claim token is revoked with the claim and answers "stop", not "log in".
    const after = await call("GET", "/v1/me", undefined, claimTok);
    expect(after.status).toBe(409);
    expect(after.json["code"]).toBe("claim_superseded");
    const hb = await call("POST", "/v1/host/heartbeat", { claims: [{ claim_id: offer.json["claim_id"] }] }, hostToken);
    expect(hb.json["claims"][0].end_reason).toBe("exited");
    // The host uploads the run; members who can read the thread read it.
    expect((await call("PUT", `/v1/claims/${offer.json["claim_id"]}/transcript`, { summary: "Did the thing.", transcript: "## agent\n\nDid the thing." }, hostToken)).status).toBe(200);
    expect((await call("PUT", `/v1/claims/${offer.json["claim_id"]}/transcript`, { summary: "x" })).status).toBe(403);
    const tr = await call("GET", `/v1/claims/${offer.json["claim_id"]}/transcript`);
    expect(tr.json["summary"]).toBe("Did the thing.");
    const detail = await call("GET", `/v1/threads/${tid}`);
    expect(detail.json["claims"][0].run_summary).toBe("Did the thing.");
  });

  test("host protocol refuses or bounds malformed wait_ms, capacity and heartbeat claims", async () => {
    // A wait_ms that is not a finite number waits the default, never forever (a NaN deadline once spun offer transactions).
    expect(waitOf({ wait_ms: "abc" })).toBe(25_000);
    expect(waitOf({ wait_ms: Number.NaN })).toBe(25_000);
    expect(waitOf({ wait_ms: Number.POSITIVE_INFINITY })).toBe(25_000);
    expect(waitOf({})).toBe(25_000);
    expect(waitOf({ wait_ms: -1 })).toBe(0);
    expect(waitOf({ wait_ms: 1e9 })).toBe(25_000);
    expect(waitOf({ wait_ms: 500 })).toBe(500);
    const started = Date.now();
    const none = await call("POST", "/v1/host/offer", { wait_ms: -1, thread: "th_00000000000000000000000000" }, hostToken);
    expect(none.json["offer"]).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);

    const runs = [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }];
    for (const capacity of ["abc", -1, 0, 1.5, "2"]) {
      const r = await call("POST", "/v1/host/hello", { version: "test", workspaces: ["monorepo"], capacity, runs }, hostToken);
      expect([r.status, r.json["code"]]).toEqual([422, "bad_field"]);
    }
    // JSON's 1e999 parses to Infinity: the 422 names it, not `null`.
    const inf = await app.fetch(new Request("http://test/v1/host/hello", {
      method: "POST", headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json" },
      body: `{"version":"test","workspaces":["monorepo"],"capacity":1e999,"runs":${JSON.stringify(runs)}}`,
    }));
    expect(inf.status).toBe(422);
    expect(JSON.stringify(await inf.json())).toContain("got Infinity");
    expect((await call("POST", "/v1/host/hello", { version: "test", workspaces: ["monorepo"], capacity: 1e9, runs }, hostToken)).status).toBe(200);
    const claude = env.snap.byHandle.get("claude")!;
    const [row] = await env.sql<{ adverts: { capacity: number } }[]>`select adverts from hosts where member_id = ${claude} order by last_seen_at desc limit 1`;
    expect(row!.adverts.capacity).toBe(100);
    expect((await call("POST", "/v1/host/hello", { version: "test", workspaces: ["monorepo"], capacity: 1, runs }, hostToken)).status).toBe(200);

    const tooMany = Array.from({ length: 501 }, (_, i) => ({ claim_id: `cl_${i}` }));
    for (const claims of ["x", { claim_id: "cl_x" }, tooMany, [null], [{}], [{ claim_id: 5 }], [{ claim_id: " " }], [{ claim_id: "cl_x", usage_delta: "1" }], [{ claim_id: "cl_x", ack_message_id: 3 }]]) {
      const r = await call("POST", "/v1/host/heartbeat", { claims }, hostToken);
      expect([r.status, r.json["code"]]).toEqual([422, "bad_field"]);
    }
    const ok = await call("POST", "/v1/host/heartbeat", { claims: [{ claim_id: "cl_unknown", usage_delta: 1, usage_seq: 1, ack_message_id: null }] }, hostToken);
    expect(ok.status).toBe(200);
    expect((await call("POST", "/v1/host/heartbeat", {}, hostToken)).status).toBe(200);

    // `tracked` on the offer poll (what the wrapper still runs, for hard_concurrency): a list of claim IDs or nothing.
    for (const tracked of ["cl_x", { claim_id: "cl_x" }, [5], Array.from({ length: 501 }, (_, i) => `cl_${i}`)]) {
      const r = await call("POST", "/v1/host/offer", { wait_ms: 0, tracked }, hostToken);
      expect([r.status, r.json["code"]]).toEqual([422, "bad_field"]);
    }
    for (const tracked of [null, [], ["cl_unknown"]]) expect((await call("POST", "/v1/host/offer", { wait_ms: 0, thread: "th_00000000000000000000000000", tracked }, hostToken)).status).toBe(200);
  });

  test("kill switch stops offers; only admins lift", async () => {
    await call("POST", "/v1/channels/dev%2Fimplement/threads", { title: "after kill", body: "" });
    const k = await call("POST", "/v1/ops/kill", { scope: "installation", reason: "test" });
    expect(k.status).toBe(200);
    const offer = await call("POST", "/v1/host/offer", { wait_ms: 0 }, hostToken);
    expect(offer.json["offer"]).toBeNull();
    expect((await call("POST", `/v1/ops/kill/${k.json["id"]}/lift`, {})).status).toBe(200);
    const after = await call("POST", "/v1/host/offer", { wait_ms: 0 }, hostToken);
    expect(after.json["claim_id"]).toBeString();
  });
});
