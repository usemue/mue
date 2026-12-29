// A lead's rights (ADR 0009): a lead acts with exactly its agent's rights, and a project tag
// only tracks a thread into its feed, granting nothing. An admin lead does what an admin does, merges included. A lead
// acts with its agent's own session, not a claim token. `mue post --project` makes a thread already tagged.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { leadActor, type Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { agentSession, authenticate, createSession, issueTicketAs } from "../src/server/auth.ts";
import { active, closeDraft, createDraft, mergeDraft, proposeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { actInWake } from "../src/server/leadlane.ts";
import * as people from "../src/server/people.ts";
import { tagThread, threadProjects } from "../src/server/tags.ts";
import { threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let app: ReturnType<typeof buildApp>;

const TEMPLATE = "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n";
const id = (handle: string) => env.snap.byHandle.get(handle)!;
const code = (e: unknown) => (e as Problem).code;
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const stateOf = async (th: string) => (await w.getThread(env.sql, th)).state;
const count = async (table: "threads" | "config_revisions" | "thread_projects") => (await env.sql<{ n: number }[]>`select count(*)::int n from ${env.sql(table)}`)[0]!.n;

/** A request through the real app, as the CLI makes it. */
async function call(method: string, path: string, body: unknown, token: string, wake?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(wake ? { "mue-lead-wake": wake } : {}) }, body: JSON.stringify(body),
  }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function apply(files: Record<string, string>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "lead rights test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

/**
 * A project led by `lead`, woken as its wrapper wakes it (the wake activated), and the session its lead acts with: its
 * agent's own (`host.agent_session`), with no claim.
 */
async function led(slug: string, lead = "claude", lead_channel?: string): Promise<{ actor: Actor; token: string; leadThread: string; wake: string; prompt: string }> {
  const p = await content.createProject(env.ctx, ada, { slug, title: `Project ${slug}`, goal: `Make ${slug} better.`, lead, ...(lead_channel ? { lead_channel } : {}) });
  const offer = await w.offer(env.ctx, id(lead), null, false, "lead");
  if (!offer || offer.thread.id !== p.lead_thread) throw new Error("no lead offer");
  expect(offer.claim_token).toBeNull();
  await w.claim(env.ctx, { memberId: id(lead), sessionKind: "claim", claimId: offer.claim_id }, offer.thread.id);
  const token = (await agentSession(env.ctx, id(lead)))!;
  return { actor: (await authenticate(env.ctx, token)).actor, token, leadThread: p.lead_thread!, wake: offer.claim_id, prompt: offer.prompt };
}

/** The session's actor in a request naming this wake (`Mue-Lead-Wake`), as the server builds it. */
async function inWake(token: string, wake: string): Promise<Actor> {
  const { actor } = await authenticate(env.ctx, token);
  await actInWake(env.ctx, actor, wake);
  return actor;
}

const post = (channel: string, projects: string[] = [], actor = ada) => w.postRoot(env.ctx, actor, channel, { title: "Some work", body: "Do it.", projects });

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  await apply({
    "channels/leads/channel.yaml": "schema: 1\nid: ch_leads\ntitle: Leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n",
    "channels/vault/channel.yaml": "schema: 1\nid: ch_vault\ntitle: Vault\naccess:\n  restricted: true\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n",
    "channels/hidden/channel.yaml": "schema: 1\nid: ch_hidden\ntitle: Hidden\naccess:\n  grants:\n    read: [member:ada]\n    post: [member:ada]\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    "policies/leads/default.md": TEMPLATE,
    "taxonomy/tags.yaml": `${snap0.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/secret/": { grants: { read: [member:ada] } }\n`,
    "people/members/bob.yaml": "id: mb_lrbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/boss.yaml": "id: mb_lrboss\nname: Boss\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
    "people/members/milo.yaml": "id: mb_lrmilo\nname: Milo\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
  });
  for (const m of ["claude", "codex", "boss", "milo"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 1, scripts: false,
      runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
});
afterAll(() => env.close());

describe("a lead's rights are its agent's", () => {
  test("a tag grants nothing: a lead without its agent's rights cannot steer a tagged thread", async () => {
    const { actor: lead } = await led("alpha");
    const th = await post("dev/implement", ["alpha"]);
    expect(code(await fails(w.threadVerb(env.ctx, lead, th.id, "priority", { priority: 3 })))).toBe("forbidden");
    expect(code(await fails(w.runThread(env.ctx, lead, th.id, { for: "codex", mode: "now" })))).toBe("forbidden");
    expect(code(await fails(w.threadVerb(env.ctx, lead, th.id, "fail", { reason: "stop" })))).toBe("forbidden");
    expect(code(await fails(w.threadVerb(env.ctx, lead, th.id, "cancel")))).toBe("forbidden");
    const d = await threadDetail(env.ctx, lead, th.id);
    expect(d.can).toMatchObject({ priority: false, cancel: false, fail: false });
    // Its agent may run a thread for itself, as any agent may; for no one else.
    expect(d.run_targets).toEqual(["claude"]);
    // Its agent's own grants stand: it replies where its agent may reply.
    await w.reply(env.ctx, lead, th.id, "Tracking this for alpha.");
  });

  test("a lead whose agent may operate steers any thread there, tagged or not", async () => {
    // Codex is an operator (seed): its lead has exactly that.
    const { actor: lead } = await led("beta", "codex");
    for (const th of [await post("dev/implement", ["beta"]), await post("dev/implement")]) {
      expect((await threadDetail(env.ctx, lead, th.id)).can).toMatchObject({ priority: true, cancel: true, fail: true });
      await w.runThread(env.ctx, lead, th.id, { for: "milo", mode: "next" });
      await w.unstageRun(env.ctx, lead, th.id);
      await w.threadVerb(env.ctx, lead, th.id, "priority", { priority: 7 });
      await w.threadVerb(env.ctx, lead, th.id, "fail", { reason: "wrong approach" });
      await w.threadVerb(env.ctx, lead, th.id, "retry");
      await w.threadVerb(env.ctx, lead, th.id, "cancel");
      expect(await stateOf(th.id)).toBe("cancelled");
    }
  });

  test("a lead acts with its agent's own session: one per wrapper, its agent's rights, whether or not a wake runs", async () => {
    // Leads use their own agent session without a claim token.
    const { actor: lead, token } = await led("epsilon", "codex");
    expect(lead).toEqual({ memberId: id("codex"), sessionKind: "cli", leadSession: true });
    const th = await post("dev/implement", ["epsilon"]);
    expect((await authenticate(env.ctx, token)).actor).toEqual({ memberId: id("codex"), sessionKind: "cli", leadSession: true });
    // The wake ending, or the project changing its lead, does not touch the agent's session: it is the agent's.
    for (const c of await env.sql<{ id: string }[]>`select id from claims where member_id = ${id("codex")} and status <> 'ended'`) {
      await w.report(env.ctx, id("codex"), c.id, { outcome: "idle" });
    }
    await env.sql`update projects set lead_id = ${id("milo")} where slug = 'epsilon'`;
    await w.threadVerb(env.ctx, lead, th.id, "priority", { priority: 4 });
    // A wrapper holds one: a new one (a restart) revokes the last.
    const next = (await agentSession(env.ctx, id("codex")))!;
    expect(code(await fails(authenticate(env.ctx, token)))).toBe("unauthenticated");
    expect((await authenticate(env.ctx, next)).actor.memberId).toBe(id("codex"));
    // Suspending the agent stops it, as any of its sessions.
    await people.suspend(env.ctx, ada, "codex", true);
    expect(code(await fails(authenticate(env.ctx, next)))).toBe("unauthenticated");
    await people.suspend(env.ctx, ada, "codex", false);
    await env.sql`update projects set lead_id = ${id("codex")} where slug = 'epsilon'`;
  });

  test("an admin agent's lead does what an admin does in its admitted wake in a restricted channel, merges included, with its agent's session", async () => {
    const { token, wake } = await led("kappa", "boss", "vault");
    const boss = await inWake(token, wake);
    const th = await post("dev/implement");
    await w.threadVerb(env.ctx, boss, th.id, "priority", { priority: 9 });
    // It merges its own draft through a request with its session and its wake, as its CLI does in a lead run.
    const d = await createDraft(env.ctx, boss.memberId, { "policies/leads/admin.md": "---\ntitle: Admin lead\ndescription: Keeps the factory.\n---\nYou keep the configuration.\n" }, "An admin lead's own draft");
    const merged = await call("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: d.version, diff_hash: d.diff_hash }, token, wake);
    expect(merged.status).toBe(200);
    env.snap = await active(env.ctx);
    expect(env.snap.leadTemplates.has("admin")).toBe(true);
  });
});

describe("threads made tagged", () => {
  test("mue post --project tags the new thread with mue tag's checks; a lead creates its project's threads and runs them", async () => {
    const { actor: lead } = await led("eta");
    await content.createProject(env.ctx, ada, { slug: "theta", title: "Theta", goal: "T.", lead: "milo" });
    // A cross-project request: tagged with both projects, so both leads see it.
    const th = await post("dev/implement", ["eta", "theta"], lead);
    expect((await threadProjects(env.sql, env.snap, ada, th.id)).map((p) => p.slug)).toEqual(["eta", "theta"]);
    const [tags] = await env.sql<{ n: number }[]>`select count(*)::int n from events where kind = 'thread.tagged' and thread_id = ${th.id}`;
    expect(tags!.n).toBe(2);
    // Where its agent may not post, it creates nothing.
    expect(code(await fails(post("ops", ["eta"], lead)))).toBe("forbidden");
    // A project the poster cannot read is missing; a retired one cannot be added; nothing is created either way.
    await content.createProject(env.ctx, ada, { slug: "secret", title: "Secret", goal: "S.", lead: "milo" });
    const bob: Actor = { memberId: id("bob"), sessionKind: "cli" };
    const before = (await env.sql<{ n: number }[]>`select count(*)::int n from threads`)[0]!.n;
    expect(code(await fails(post("dev/implement", ["secret"], bob)))).toBe("not_found");
    expect(code(await fails(post("dev/implement", ["nope"])))).toBe("not_found");
    await env.sql`update projects set retired = true where slug = 'theta'`;
    expect(code(await fails(post("dev/implement", ["theta"])))).toBe("project_retired");
    expect(code(await fails(post("dev/implement", ["eta"], { ...ada, untrusted: true })))).toBe("forbidden");
    expect((await env.sql<{ n: number }[]>`select count(*)::int n from threads`)[0]!.n).toBe(before);
  });

  test("POST /v1/channels/:id/threads takes projects as a list of slugs, and refuses any other shape before creating anything", async () => {
    await content.createProject(env.ctx, ada, { slug: "iota", title: "Iota", goal: "I.", lead: "milo" });
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const ch = env.snap.byPath.get("dev/implement")!;
    const path = `/v1/channels/${ch}/threads`;
    const before = { threads: await count("threads"), tags: await count("thread_projects") };
    for (const projects of ["iota", { slug: "iota" }, ["iota", 3]]) {
      const r = await call("POST", path, { title: "Some work", body: "Do it.", projects }, token);
      expect([r.status, r.json["code"]]).toEqual([422, "bad_projects"]);
    }
    expect({ threads: await count("threads"), tags: await count("thread_projects") }).toEqual(before);
    // Omitted or null: no explicit tags.
    for (const extra of [{}, { projects: null }]) {
      const r = await call("POST", path, { title: "Some work", body: "Do it.", ...extra }, token);
      expect(r.status).toBe(200);
      expect(await threadProjects(env.sql, env.snap, ada, r.json["id"] as string)).toEqual([]);
    }
    const r = await call("POST", path, { title: "Some work", body: "Do it.", projects: ["iota"] }, token);
    expect(r.status).toBe(200);
    expect((await threadProjects(env.sql, env.snap, ada, r.json["id"] as string)).map((p) => p.slug)).toEqual(["iota"]);
  });
});

describe("the session a wrapper holds for its agent's leads", () => {
  const live = async (agent: string) => (await env.sql<{ n: number }[]>`
    select count(*)::int n from sessions where member_id = ${id(agent)} and kind = 'cli' and device = 'wrapper:leads' and revoked_at is null`)[0]!.n;
  /** `host.agent_session` through the app, as a wrapper calls it: its host token, and an Idempotency-Key on the POST. */
  const fromWrapper = async (agent: string, body: Record<string, unknown> = {}, key = crypto.randomUUID()) => {
    const res = await app.fetch(new Request("http://test/v1/host/agent-session", {
      method: "POST", headers: { authorization: `Bearer ${await createSession(env.ctx, id(agent), "host")}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
    }));
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };

  test("only an agent that leads a project gets one; a refusal revokes what it held", async () => {
    await content.createProject(env.ctx, ada, { slug: "lambda", goal: "Make lambda better.", lead: "milo" });
    const r = await fromWrapper("milo");
    expect(r.status).toBe(200);
    expect(typeof r.json["token"]).toBe("string");
    // Milo stops leading: its wrapper is refused, and the session it held no longer authenticates.
    const leads = await env.sql<{ slug: string }[]>`update projects set lead_id = null where lead_id = ${id("milo")} returning slug`;
    const refused = await fromWrapper("milo");
    expect(refused).toMatchObject({ status: 403, json: { code: "not_a_lead" } });
    expect(code(await fails(authenticate(env.ctx, r.json["token"])))).toBe("unauthenticated");
    expect(await live("milo")).toBe(0);
    await env.sql`update projects set lead_id = ${id("milo")} where slug = any(${leads.map((l) => l.slug)})`;
  });

  test("its token is never kept in the request cache, whatever the Idempotency-Key", async () => {
    const key = crypto.randomUUID();
    const r = await fromWrapper("milo", {}, key);
    expect(r.status).toBe(200);
    const token = r.json["token"] as string;
    const rows = await env.sql<{ response: unknown }[]>`select response from requests where route = 'host.agent_session' or key = ${key}`;
    expect(rows.length).toBe(0);
    const [any] = await env.sql`select 1 from requests where response::text like ${`%${token}%`}`;
    expect(any).toBeUndefined();
    // The same key again makes a new session (nothing was replayed), and the first one is revoked.
    const again = await fromWrapper("milo", {}, key);
    expect(again.json["token"]).not.toBe(token);
    expect(code(await fails(authenticate(env.ctx, token)))).toBe("unauthenticated");
  });

  test("concurrent requests leave one live session: the one that committed last", async () => {
    for (let i = 0; i < 5; i++) {
      const tokens = (await Promise.all([agentSession(env.ctx, id("milo")), agentSession(env.ctx, id("milo")), agentSession(env.ctx, id("milo"))])) as string[];
      expect(await live("milo")).toBe(1);
      const ok = await Promise.all(tokens.map((t) => authenticate(env.ctx, t).then(() => true, () => false)));
      expect(ok.filter(Boolean).length).toBe(1);
    }
  });

  test("keep: a live session is kept (no new token); a revoked one is replaced", async () => {
    const token = (await agentSession(env.ctx, id("milo")))!;
    const hash = new Bun.CryptoHasher("sha256").update(token).digest("hex");
    expect(await fromWrapper("milo", { keep: hash })).toMatchObject({ status: 200, json: { token: null } });
    expect((await authenticate(env.ctx, token)).actor.memberId).toBe(id("milo"));
    await env.sql`update sessions set revoked_at = now() where member_id = ${id("milo")} and device = 'wrapper:leads'`;
    const fresh = await fromWrapper("milo", { keep: hash });
    expect(typeof fresh.json["token"]).toBe("string");
    expect((await authenticate(env.ctx, fresh.json["token"])).actor.memberId).toBe(id("milo"));
  });
});

// The session a lead acts with is capped (ADR 0013): it acts with its agent's owner or admin role only in a
// request whose `Mue-Lead-Wake` names a live wake current policy admits, in a restricted channel; otherwise as a member.
describe("the lead session is capped unless its wake is admitted in a restricted channel", () => {
  const ADMIN_MD = (n: string) => ({ [`policies/leads/${n}.md`]: `---\ntitle: ${n}\ndescription: A test template.\n---\nYou lead.\n` });
  const merge = (d: { id: string; version: number; diff_hash: string }, token: string, wake?: string) =>
    call("POST", `/v1/config/drafts/${d.id}/merge`, { expected_version: d.version, diff_hash: d.diff_hash }, token, wake);

  test("no Mue-Lead-Wake: the session is refused config.drafts.merge and admin verbs; its admitted restricted wake may merge", async () => {
    const { token, wake, actor } = await led("mu", "boss", "vault");
    expect(actor).toEqual({ memberId: id("boss"), sessionKind: "cli", leadSession: true });
    const d = await createDraft(env.ctx, id("boss"), ADMIN_MD("mu"), "mu");
    const bare = await merge(d, token);
    expect(bare.status).toBe(403);
    expect(bare.json["title"]).toMatch(/only in a wake admitted in a restricted channel; this request names no wake/);
    const th = await post("dev/implement");
    expect(code(await fails(w.threadVerb(env.ctx, actor, th.id, "priority", { priority: 2 })))).toBe("forbidden");
    // The same request in its wake merges.
    expect((await merge(d, token, wake)).status).toBe(200);
    await w.threadVerb(env.ctx, await inWake(token, wake), th.id, "priority", { priority: 2 });
    env.snap = await active(env.ctx);
  });

  test("a lead session never mints a login for its own agent: that session would not be capped", async () => {
    const { token, wake, actor } = await led("sigma", "boss", "vault");
    for (const extra of [undefined, wake]) {
      const r = await call("POST", "/v1/auth/tickets", { purpose: "cli-login", handle: "boss" }, token, extra);
      expect([r.status, r.json["title"]]).toEqual([403, "tickets are issued from a member's own session, never from a claim or a lead session"]);
    }
    expect(actor.leadSession).toBe(true);
  });

  test("an admin agent's lead session or claim never mints a lasting login or host ticket for another member", async () => {
    const { token, wake } = await led("tau", "boss", "vault");
    const NOT_OWN = "tickets are issued from a member's own session, never from a claim or a lead session";
    for (const extra of [undefined, wake]) {
      for (const [purpose, handle] of [["login", "bob"], ["cli-login", "ada"], ["host", "claude"], ["login", "ada"]] as const) {
        const r = await call("POST", "/v1/auth/tickets", { purpose, handle }, token, extra);
        expect([purpose, handle, r.status, r.json["title"]]).toEqual([purpose, handle, 403, NOT_OWN]);
      }
    }
    // A claim of the same admin agent, in the restricted channel where it acts as an admin.
    const claim: Actor = { memberId: id("boss"), sessionKind: "claim", claimId: "cl_tickets", claimChannel: "ch_vault" };
    for (const [purpose, handle] of [["login", "bob"], ["cli-login", "ada"], ["host", "claude"]] as const) {
      const e = await fails(issueTicketAs(env.ctx, claim, purpose, handle));
      expect([purpose, code(e), (e as Problem).message]).toEqual([purpose, "forbidden", NOT_OWN]);
    }
    // The admin agent's own CLI session still issues them, and a person's too.
    expect((await issueTicketAs(env.ctx, { memberId: id("boss"), sessionKind: "cli" }, "cli-login", "bob")).ticket).toBeString();
    expect((await issueTicketAs(env.ctx, ada, "host", "claude")).ticket).toBeString();
  });

  test("an admin agent's claim or lead wake invites a member, and is given no login link or setup tickets", async () => {
    const th = await w.postRoot(env.ctx, ada, "vault", { title: "Invite from a claim", body: "" });
    const [c] = await env.sql<{ id: string }[]>`insert into claims (id, thread_id, channel_id, member_id, kind, status, started_at)
      values ('cl_01invitefromclaim00000000', ${th.id}, 'ch_vault', ${id("boss")}, 'agent', 'active', now()) returning id`;
    const claim: Actor = { memberId: id("boss"), sessionKind: "claim", claimId: c!.id, claimChannel: "ch_vault" };
    const none = (handle: string, kind: "agent" | "human") => ({ handle, kind, url: null, cli: null, host: null });
    // Decided before the member is added: it is added, with no ticket, and never refused afterwards.
    const agent = await people.invite(env.ctx, claim, { handle: "inv-agent", name: "A", kind: "agent" });
    const person = await people.invite(env.ctx, claim, { handle: "inv-person", name: "P" });
    expect([agent, person]).toMatchObject([none("inv-agent", "agent"), none("inv-person", "human")]);
    expect((await active(env.ctx)).byHandle.get("inv-agent")).toBe(agent.member_id);
    expect((await env.sql`select 1 from enrolment_tickets where member_id in ${env.sql([agent.member_id, person.member_id])}`).length).toBe(0);
    // A lead session in its admitted wake: the same.
    const { token, wake } = await led("upsilon", "boss", "vault");
    const r = await call("POST", "/v1/people/invite", { handle: "inv-lead", name: "L" }, token, wake);
    expect([r.status, r.json["url"], r.json["cli"]]).toEqual([200, null, null]);
    // An admin's own session still gets the 7-day link.
    const own = await people.invite(env.ctx, ada, { handle: "inv-own", name: "O" });
    expect(own.url).toContain("/login?t=");
    env.snap = await active(env.ctx);
  });

  test("a wake whose channel loses restricted caps the next request, and one in flight writes nothing", async () => {
    const { token, wake } = await led("nu", "boss", "vault");
    const before = await inWake(token, wake);
    const vault = (await active(env.ctx)).files["channels/vault/channel.yaml"]!;
    const d = await createDraft(env.ctx, id("boss"), ADMIN_MD("nu"), "nu");
    await apply({ "channels/vault/channel.yaml": vault.replace("access:\n  restricted: true\n", "") });
    try {
      // The next request: the wake no longer holds its trust record (built for a restricted channel), so it is not
      // admitted, and the session acts as a member.
      const next = await merge(d, token, wake);
      expect(next.status).toBe(403);
      expect(next.json["title"]).toMatch(/this request's wake is not admitted/);
      // A request authenticated before the change is judged by the snapshot it reads: its channel is not restricted.
      expect(code(await fails(mergeDraft(env.ctx, before, d.id, d.version, d.diff_hash)))).toBe("forbidden");
      expect((await active(env.ctx)).leadTemplates.has("nu")).toBe(false);
    } finally {
      await apply({ "channels/vault/channel.yaml": vault });
    }
  });

  test("a wake that loses admission while a request is in flight: the write rechecks it under the lock and writes nothing", async () => {
    const { token, wake } = await led("rho", "boss", "vault");
    const before = await inWake(token, wake);
    const d = await createDraft(env.ctx, id("boss"), ADMIN_MD("rho"), "rho");
    // The project gets another lead: the wake is no longer admitted, though the channel is still restricted.
    await env.sql`update projects set lead_id = ${id("milo")} where slug = 'rho'`;
    try {
      expect(code(await fails(mergeDraft(env.ctx, before, d.id, d.version, d.diff_hash)))).toBe("claim_superseded");
      expect(code(await fails(w.threadVerb(env.ctx, before, (await post("dev/implement")).id, "priority", { priority: 5 })))).toBe("claim_superseded");
      expect((await active(env.ctx)).leadTemplates.has("rho")).toBe(false);
      // The next request names a wake no longer admitted: the session acts as a member.
      expect(await merge(d, token, wake)).toMatchObject({ status: 403 });
    } finally {
      await env.sql`update projects set lead_id = ${id("boss")} where slug = 'rho'`;
    }
  });

  test("an admin agent leading from an unrestricted lead channel wakes, and acts there as a member: its merges are refused", async () => {
    // lead_unrestricted is gone: an admin names it the lead in the default (unrestricted) leads channel.
    const { token, wake, leadThread } = await led("xi", "boss");
    const boss = await inWake(token, wake);
    expect(boss.claimChannel).toBe((await w.getThread(env.sql, leadThread)).channel_id);
    const d = await createDraft(env.ctx, id("boss"), ADMIN_MD("xi"), "xi");
    const refused = await merge(d, token, wake);
    expect(refused.status).toBe(403);
    expect(refused.json["title"]).toMatch(/admin rights apply only in restricted channels; #leads is not restricted/);
    expect(refused.json["hint"]).toMatch(/^This lead wake acts as a member here/);
    // A file that vouches for a lead's input says the same of a lead, not of a claim.
    const notes = await fails(content.writeDoc(env.ctx, boss, { path: "projects/xi/lead.md", text: "# Mine\n" }));
    expect([notes.message, notes.extra.hint]).toEqual([
      "projects/xi/lead.md vouches for a lead's input: an owner's or admin's lead writes it only in a wake admitted in a restricted channel; #leads is not restricted",
      "This lead session acts as a member here. Post the text you want in the thread, and ask an admin to write the file.",
    ]);
    expect(code(await fails(mergeDraft(env.ctx, boss, d.id, d.version, d.diff_hash)))).toBe("forbidden");
    const th = await post("dev/implement");
    expect(code(await fails(w.threadVerb(env.ctx, boss, th.id, "priority", { priority: 3 })))).toBe("forbidden");
    // It still does what a member agent does there: it answers in its own lead thread.
    await w.reply(env.ctx, boss, leadThread, "Woken; acting as a member here.");
    await closeDraft(env.ctx, ada, d.id);
  });

  test("a member agent's lead is unaffected: the same rights with its wake, without it, and as its agent's other sessions", async () => {
    for (const [slug, agent] of [["omicron", "codex"], ["pi", "claude"]] as const) {
      const { token, wake, actor: bare } = await led(slug, agent);
      const woken = await inWake(token, wake);
      const own: Actor = { memberId: id(agent), sessionKind: "cli" };
      for (const [th, tagged] of [[await post("dev/implement"), false], [await post("dev/implement", [slug]), true]] as const) {
        const views = await Promise.all([own, bare, woken].map((a) => threadDetail(env.ctx, a, th.id)));
        expect({ can: views[1]!.can, run_targets: views[1]!.run_targets }).toEqual({ can: views[0]!.can, run_targets: views[0]!.run_targets });
        // Its wake leads its own project's threads (`leadsThread`): those verbs, and nothing else, are added there.
        const added = tagged ? { cancel: true, override: true, priority: true, rename: true, waive: true } : {};
        expect({ can: views[2]!.can, run_targets: views[2]!.run_targets }).toEqual({ can: { ...views[0]!.can, ...added }, run_targets: views[0]!.run_targets });
      }
      const snap = await active(env.ctx);
      const { adminActor, capped, can } = await import("../src/domain/access.ts");
      for (const a of [bare, woken]) {
        expect(adminActor(snap, a)).toBe(false);
        for (const ch of snap.channels.values()) {
          for (const verb of ["read", "post", "reply", "work", "admin"] as const) expect(can(snap, a, verb, ch)).toBe(can(snap, own, verb, ch));
        }
      }
      expect(capped(snap, bare)).toBe(true);
    }
  });

  test("a promotion that leaves an agent working in no restricted channel says its claims act as a member", async () => {
    const snap0 = await active(env.ctx);
    const vault = snap0.files["channels/vault/channel.yaml"]!;
    const said = /@milo is now an admin, but none of the channels it works in is restricted: its claims act there as a member\./;
    // No work grant: nothing to say about its work.
    const idle = await people.setRole(env.ctx, ada, "milo", "admin");
    await people.setRole(env.ctx, ada, "milo", "member");
    expect((idle.warnings ?? []).some((x) => said.test(x))).toBe(false);
    await apply({ "channels/miloworks/channel.yaml": "schema: 1\nid: ch_miloworks\ntitle: Milo works\naccess:\n  grants:\n    work: [member:milo]\n" });
    const promoted = await people.setRole(env.ctx, ada, "milo", "admin");
    try {
      expect(promoted.warnings?.some((x) => said.test(x))).toBe(true);
    } finally {
      await people.setRole(env.ctx, ada, "milo", "member");
    }
    // Given work in a restricted channel, the same promotion has nothing to say about its work.
    await apply({ "channels/vault/channel.yaml": vault.replace("access:\n  restricted: true\n", "access:\n  restricted: true\n  grants:\n    work: [member:milo]\n") });
    try {
      const again = await people.setRole(env.ctx, ada, "milo", "admin");
      expect((again.warnings ?? []).some((x) => said.test(x))).toBe(false);
    } finally {
      await people.setRole(env.ctx, ada, "milo", "member");
      await apply({ "channels/vault/channel.yaml": vault });
    }
  });
});

// What a wake is given, its feed, its admission and its assignment judge an agent
// lead as its wake acts (`leadActor`): capped in an unrestricted lead channel. A person lead is judged as before.
describe("a lead is judged as its wake acts: its input, feed, admission and assignment", () => {
  const MARKER = "ADMIN-ONLY-NOTES-4b1e";
  const RUN = "process:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n";
  const chiefOffer = () => w.offer(env.ctx, id("chief"), null, false, "lead");
  /** Take `agent`'s (chief's) pending wake (it must be on `thread`), and let it go idle; its prompt. */
  const park = async (thread: string, agent = "chief") => {
    const o = await w.offer(env.ctx, id(agent), null, false, "lead");
    if (!o) throw new Error("no lead offer");
    expect(o.thread.id).toBe(thread);
    await w.claim(env.ctx, { memberId: id(agent), sessionKind: "claim", claimId: o.claim_id }, thread);
    await w.report(env.ctx, id(agent), o.claim_id, { outcome: "idle" });
    return o.prompt;
  };
  /** Let every wake `agent` has pending go idle (one an earlier test left), so the next offer is the one asked for. */
  const settle = async (agent = "chief") => {
    for (let o; (o = await w.offer(env.ctx, id(agent), null, false, "lead"));) {
      await w.claim(env.ctx, { memberId: id(agent), sessionKind: "claim", claimId: o.claim_id }, o.thread.id);
      await w.report(env.ctx, id(agent), o.claim_id, { outcome: "idle" });
    }
  };
  const project = async (slug: string, lead: string, lead_channel?: string) =>
    (await content.createProject(env.ctx, ada, { slug, goal: `Make ${slug} better.`, lead, ...(lead_channel ? { lead_channel } : {}) })).lead_thread!;

  beforeAll(async () => {
    const tags = (await active(env.ctx)).files["taxonomy/tags.yaml"]!;
    await apply({
      "people/members/chief.yaml": "id: mb_lrchief\nname: Chief\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
      // Unrestricted, and read and post only by role: an admin agent's lead acts here as a member, so it holds neither.
      "channels/adminonly/channel.yaml": `schema: 1\nid: ch_adminonly\ntitle: Admin only\naccess:\n  grants:\n    read: [role:admin]\n    post: [role:admin]\n${RUN}`,
      "taxonomy/tags.yaml": `${tags.trimEnd()}\n`
        + `  "workspace:projects/nt-open/lead.md": { grants: { read: [role:admin] } }\n`
        + `  "workspace:projects/nt-vault/lead.md": { grants: { read: [role:admin] } }\n`
        + `  "workspace:projects/nt-granted/lead.md": { grants: { read: [role:admin, member:chief] } }\n`,
    });
    // A wrapper heard from now, so the project page's lead problem is the admission's, not a missing wrapper.
    await env.sql`insert into hosts (member_id, adverts, last_seen_at) values (${id("chief")}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 1, scripts: false,
      runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}, now()) on conflict (id) do update set adverts = excluded.adverts, last_seen_at = now()`;
  });

  test("an unrestricted admin agent's wake is not given notes only admins may read; a restricted one's, or one granted them, is", async () => {
    for (const [slug, channel, given] of [["nt-open", undefined, false], ["nt-vault", "vault", true], ["nt-granted", undefined, true]] as const) {
      const lt = await project(slug, "chief", channel);
      await content.writeDoc(env.ctx, ada, { path: `projects/${slug}/lead.md`, text: `# Notes\n${MARKER}\n` });
      // An ordinary member's request in the lead thread, where one may post.
      if (!channel) await w.reply(env.ctx, { memberId: id("bob"), sessionKind: "cli" }, lt, "Please look at the notes.");
      const prompt = await park(lt);
      if (given) {
        expect(prompt).toContain(MARKER);
      } else {
        expect(prompt).not.toContain(MARKER);
        expect(prompt).toContain(`\`projects/${slug}/lead.md\`: you may not read it under this workspace's path rules`);
      }
    }
  });

  test("an unrestricted admin agent's feed leaves out a thread it may not read as a member; a restricted one's and a person's keep it", async () => {
    const { leadFeeds } = await import("../src/server/leadfeed.ts");
    const digests = async (lt: string) => (await env.sql<{ body: string }[]>`select body from messages where thread_id = ${lt} and kind = 'digest'`).map((d) => d.body);
    const open = await project("fd-open", "chief");
    await park(open);
    const vault = await project("fd-vault", "chief", "vault");
    await park(vault);
    const person = await project("fd-person", "ada");
    await leadFeeds(env.ctx); // the cursors start here
    const th = (await post("vault")).id;
    for (const slug of ["fd-open", "fd-vault", "fd-person"]) await tagThread(env.ctx, ada, th, slug);
    await leadFeeds(env.ctx);
    expect((await digests(open)).some((b) => b.includes(th))).toBe(false);
    expect((await digests(vault)).some((b) => b.includes(th))).toBe(true);
    expect((await digests(person)).some((b) => b.includes(th))).toBe(true);
    // The digest wakes the restricted lead; nothing wakes the unrestricted one.
    expect(await park(vault)).toContain(th);
    expect(await chiefOffer()).toBeNull();
  });

  test("an unrestricted channel that grants read and post only by role: refused at assignment, a problem at admission, accepted with a member's grant", async () => {
    const before = await count("threads");
    const refused = await fails(project("ad-only", "chief", "adminonly"));
    expect(JSON.parse(JSON.stringify(refused))).toMatchObject({ code: "plan_invalid", reason: "lead_cannot_post" });
    expect(refused.message).toContain("its lead acts there as a member (the channel is not restricted), so a `role:` grant to admins does not count");
    const opts = await content.leadOptions(env.ctx, ada, { lead_channel: "adminonly" });
    expect(opts.excluded.find((x) => x.handle === "chief")?.code).toBe("lead_cannot_post");
    expect(opts.members.some((x) => x.handle === "ada")).toBe(true); // a person lead keeps its member's rights
    expect(await count("threads")).toBe(before);
    const ch = (await active(env.ctx)).files["channels/adminonly/channel.yaml"]!;
    const granted = ch.replace("read: [role:admin]", "read: [role:admin, member:chief]").replace("post: [role:admin]", "post: [role:admin, member:chief]");
    await apply({ "channels/adminonly/channel.yaml": granted });
    const lt = await project("ad-only", "chief", "adminonly");
    await park(lt);
    expect((await content.getProject(env.ctx, ada, "ad-only")).lead_problem).toBeNull();
    // An existing lead there that loses the member's grant: its wake is not admitted, and the project says why.
    await apply({ "channels/adminonly/channel.yaml": ch });
    try {
      expect((await content.getProject(env.ctx, ada, "ad-only")).lead_problem).toMatchObject({ code: "lead_no_post" });
      await w.reply(env.ctx, ada, lt, "Anyone?");
      expect(await chiefOffer()).toBeNull();
    } finally {
      await apply({ "channels/adminonly/channel.yaml": granted });
    }
  });

  // A lead is offered a write only where its wake may make it (`canWriteDoc`, as every write checks).
  test("an unrestricted admin agent's wake is not told to keep notes it may not write; a restricted one's and a member agent's are", async () => {
    await settle();
    await settle("milo");
    const maintain = [/bring `projects\/[a-z-]+\/lead\.md` up to date/, /write them by replacing the whole file/, /update your notes first/];
    for (const [slug, agent, channel, keeps] of [["ed-open", "chief", undefined, false], ["ed-vault", "chief", "vault", true], ["ed-member", "milo", undefined, true]] as const) {
      const lt = await project(slug, agent, channel);
      const prompt = await park(lt, agent);
      for (const line of maintain) expect([slug, line.test(prompt)]).toEqual([slug, keeps]);
      // Why it keeps none is its unrestricted channel, not the path rules.
      expect(prompt.includes("Your lead acts as a member in #leads, which is not restricted, and an admin's lead acting as a member may not write a lead's notes")).toBe(!keeps);
      expect(prompt).not.toContain(`You may not edit \`projects/${slug}/lead.md\``);
      // What its wake acts as is offered the same: the project page's edit, and the path's own.
      const self = leadActor(await active(env.ctx), id(agent), (await w.getThread(env.sql, lt)).channel_id);
      expect((await content.getProject(env.ctx, self, slug)).can.edit).toBe(keeps);
      const wrote = await content.writeDoc(env.ctx, self, { path: `projects/${slug}/lead.md`, text: "# Notes\n" }).then(() => "written", code);
      expect([slug, wrote]).toEqual([slug, keeps ? "written" : "forbidden"]);
    }
  });

  test("an unrestricted lead channel says an admin agent's lead acts there as a member, or, where a member may not post, gets no wakes", async () => {
    const restricted = (grant: string, id_: string) => `schema: 1\nid: ${id_}\ntitle: ${id_}\naccess:\n  restricted: true\n  grants:\n    read: [${grant}]\n    post: [${grant}]\n${RUN}`;
    const files = { "channels/roleleads/channel.yaml": restricted("role:admin", "ch_roleleads"), "channels/chiefleads/channel.yaml": restricted("role:admin, member:chief", "ch_chiefleads") };
    await apply(files);
    await settle();
    await park(await project("cw-role", "chief", "roleleads"));
    await park(await project("cw-granted", "chief", "chiefleads"));
    const open = Object.fromEntries(Object.entries(files).map(([p, t]) => [p, t.replace("  restricted: true\n", "")]));
    const d = await createDraft(env.ctx, ada.memberId, open, "unrestrict the lead channels");
    try {
      const { warnings } = await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
      expect(warnings).toEqual(expect.arrayContaining([
        "@chief leads cw-granted in #chiefleads, which is not restricted; its lead acts there as a member, not as an admin.",
        "@chief leads cw-role in #roleleads, which is not restricted; it will get no lead wakes there: its lead acts there as a member, and as a member it may not read and post in #roleleads.",
      ]));
      expect(warnings!.some((x) => /cw-role.*acts there as a member, not as/.test(x))).toBe(false);
    } finally {
      await apply(files);
    }
  });
});

// Whatever offers a write answers as the write does for the same input: a path with a leading slash is
// normalized as the write normalizes it, and a new project is offered only where its project.yaml may be written.
describe("an offer of a write is the write's own answer for the same input", () => {
  const get = async (path: string, token: string, wake?: string) => {
    const res = await app.fetch(new Request(`http://test${path}`, { headers: { authorization: `Bearer ${token}`, ...(wake ? { "mue-lead-wake": wake } : {}) } }));
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const access = (path: string, token: string, wake?: string) => get(`/v1/access/path?path=${encodeURIComponent(path)}`, token, wake);

  beforeAll(async () => {
    await apply({
      "people/members/r3boss.yaml": "id: mb_lrr3boss\nname: R3 Boss\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
      "people/members/r3milo.yaml": "id: mb_lrr3milo\nname: R3 Milo\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    });
    for (const m of ["r3boss", "r3milo"]) {
      await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
        workspaces: ["monorepo"], capacity: 1, scripts: false,
        runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
      } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
    }
  });

  test("access.path: a leading slash gives the same you.edit as the relative path, and the write agrees", async () => {
    for (const [agent, slug, edits] of [["r3boss", "r3-capped", false], ["r3milo", "r3-member", true]] as const) {
      const { token, wake } = await led(slug, agent);
      for (const path of [`projects/${slug}/lead.md`, `/projects/${slug}/lead.md`]) {
        const r = await access(path, token, wake);
        expect([agent, path, r.status, r.json["path"], r.json["you"]]).toEqual([agent, path, 200, `projects/${slug}/lead.md`, { read: true, edit: edits }]);
        const wrote = await call("PUT", "/v1/docs/file", { path, text: "# Notes\n", base_rev: "HEAD" }, token, wake);
        expect([agent, path, wrote.status]).toEqual([agent, path, edits ? 200 : 403]);
      }
    }
    // A path a write refuses is refused here too, as the write refuses it.
    const admin = await createSession(env.ctx, ada.memberId, "cli");
    for (const path of ["projects/../ops/installation.yaml", ""]) {
      const [asked, wrote] = await Promise.all([access(path, admin), call("PUT", "/v1/docs/file", { path, text: "x\n", base_rev: "HEAD" }, admin)]);
      expect([path, asked.status, asked.json["code"]]).toEqual([path, 422, "bad_path"]);
      expect([path, wrote.status]).toEqual([path, 422]);
    }
  });

  test("access.path: a narrowing read rule hides the path with or without a leading slash, and the admin listing names the same rule", async () => {
    const bob = await createSession(env.ctx, id("bob"), "cli");
    for (const path of ["projects/secret/x.md", "/projects/secret/x.md"]) expect([path, (await access(path, bob)).status]).toEqual([path, 404]);
    const admin = await createSession(env.ctx, ada.memberId, "cli");
    const [rel, abs] = await Promise.all([access("projects/secret/x.md", admin), access("/projects/secret/x.md", admin)]);
    expect(abs.json).toEqual(rel.json);
    expect(rel.json["read"]).toContain("ada");
    expect(rel.json["read"]).not.toContain("bob");
    expect(rel.json["rules"]).toHaveLength(1);
  });

  test("access.path: a folder query keeps its trailing slash, with or without a leading one", async () => {
    const bob = await createSession(env.ctx, id("bob"), "cli");
    const admin = await createSession(env.ctx, ada.memberId, "cli");
    for (const path of ["projects/secret/", "/projects/secret/"]) {
      expect([path, (await access(path, bob)).status]).toEqual([path, 404]);
      const r = await access(path, admin);
      expect([path, r.status, r.json["path"]]).toEqual([path, 200, "projects/secret/"]);
      expect(r.json["read"]).toContain("ada");
      expect(r.json["read"]).not.toContain("bob");
      expect(r.json["rules"]).toEqual([expect.objectContaining({ path: "projects/secret/" })]);
    }
    // Only one slash is a folder's: an empty segment or a bare root is still a bad path.
    for (const path of ["projects/secret//", "/", "projects/../secret/"]) expect([path, (await access(path, admin)).json["code"]]).toEqual([path, "bad_path"]);
  });

  test("lead-options with no project offers edit only where creating a project is accepted", async () => {
    let n = 0;
    for (const [agent, channel, edits] of [["r3boss", undefined, false], ["r3boss", "vault", true], ["r3milo", undefined, true]] as const) {
      const { token, wake } = await led(`r3-own-${++n}`, agent, channel);
      const opts = await get("/v1/lead-options", token, wake);
      expect([agent, channel, opts.status, opts.json["edit"]]).toEqual([agent, channel, 200, edits]);
      if (edits) expect(opts.json["problem"]?.code).not.toBe("no_edit");
      else {
        expect(opts.json["problem"]).toMatchObject({ code: "no_edit" });
        expect(opts.json["problem"].text).toMatch(/^you may not create a project: admin rights apply only in restricted channels; #leads is not restricted/);
        expect(opts.json["channels"]).toEqual([]);
      }
      const made = await call("POST", "/v1/projects", { slug: `r3-new-${n}`, goal: "Make it." }, token, wake);
      expect([agent, channel, made.status]).toEqual([agent, channel, edits ? 200 : 403]);
    }
  });
});

// Sensitive-tree confinement is not built, so a claim there writes no workspace content. A lead acts with
// its agent's own session, shared by all its leads, and `Mue-Lead-Wake` is the client's to send: while that agent leads
// a live project whose lead thread is in a sensitive channel, wake or no wake, the session is
// refused as such a claim, whatever wake it names. Every offer of a write (access.path, lead options, the project page,
// a document's delete) answers as the write does.
describe("an agent that leads a project in a sensitive channel writes no workspace content", () => {
  const confined = (agent: string, slug: string) => `@${agent} leads ${slug} in sensitive #sleads, and all its leads act with this session: it writes no workspace content while @${agent} leads there`;
  const write = (path: string, token: string, wake?: string) => call("PUT", "/v1/docs/file", { path, text: "# Notes\n", base_rev: "HEAD" }, token, wake);
  const get = async (path: string, token: string, wake?: string) => {
    const res = await app.fetch(new Request(`http://test${path}`, { headers: { authorization: `Bearer ${token}`, ...(wake ? { "mue-lead-wake": wake } : {}) } }));
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  /** Every offer of a write this session gets for `slug`'s files, with this wake named or none. */
  const offers = async (slug: string, token: string, wake?: string) => {
    const q = (path: string) => get(path, token, wake);
    const [acc, opts, proj, doc] = await Promise.all([
      q(`/v1/access/path?path=${encodeURIComponent(`notes/${slug}.md`)}`), q(`/v1/lead-options?project=${slug}`), q(`/v1/projects/${slug}`), q(`/v1/docs/file?path=${encodeURIComponent(`notes/${slug}.md`)}`),
    ]);
    return { path: acc.json["you"]?.edit, options: opts.json["edit"], project: proj.json["can"]?.edit, delete: doc.json["can"]?.delete, refusal: opts.json["problem"]?.text };
  };
  const refused = (slug: string, agent: string, sens: string) => ({ path: false, options: false, project: false, delete: false, refusal: `you may not edit projects/${slug}/project.yaml: ${confined(agent, sens)}` });
  const free = { path: true, options: true, project: true, delete: true, refusal: undefined };
  const end = (wake: string, reason: "lead_idle" | "lead_fresh" = "lead_idle") => env.sql`update claims set status = 'ended', end_reason = ${reason}, ended_at = now() where id = ${wake}`;
  /** A write and every offer, with each of these wakes named and with none: refused as confined by `sens`, or free. */
  async function judged(slug: string, token: string, wakes: (string | undefined)[], agent: string, sens: string | null) {
    for (const named of [...wakes, undefined]) {
      const r = await write(`notes/${slug}.md`, token, named);
      expect([named, r.status, r.json["title"]]).toEqual([named, sens ? 403 : 200, sens ? confined(agent, sens) : undefined]);
      expect([named, await offers(slug, token, named)]).toEqual([named, sens ? refused(slug, agent, sens) : free]);
    }
  }
  /** A project `lead` leads with no wake yet, with its notes file written (so its delete is offered when writes are). */
  async function plain(slug: string, lead: string) {
    await content.createProject(env.ctx, ada, { slug, title: `Project ${slug}`, goal: `Make ${slug} better.`, lead });
    await content.writeDoc(env.ctx, ada, { path: `notes/${slug}.md`, text: "# Notes\n" });
  }

  beforeAll(async () => {
    const agents = ["s4milo", "s4two", "s4ok", "s4l1", "s4l2", "s4l3", "s4new", "s4hid"];
    await apply({
      "channels/sleads/channel.yaml": `schema: 1\nid: ch_sleads\ntitle: Sensitive leads\nops:\n  agents: [${agents.join(", ")}]\naccess:\n  sensitive: true\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n`,
      ...Object.fromEntries(agents.map((m, i) => [`people/members/${m}.yaml`, `id: mb_lrs4${String.fromCharCode(97 + i)}${m.replace(/\d/g, "")}\nname: ${m}\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n`])),
    });
    for (const m of agents) {
      await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
        workspaces: ["monorepo"], capacity: 1, scripts: false,
        runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
      } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
    }
  });

  test("refused with its wake named and with none, offered no write, and told to keep no notes; still so once the wake is over", async () => {
    const { token, wake, prompt } = await led("s4-sens", "s4milo", "sleads");
    // Its real wake prompt keeps no notes: none to read, write or update before `too_long`.
    expect(prompt).toContain("#sleads is sensitive: its leads write no workspace content yet, so you keep no notes there.");
    for (const line of [/bring `projects\/s4-sens\/lead\.md` up to date/, /write them by replacing the whole file/, /update your notes first/]) expect([String(line), line.test(prompt)]).toEqual([String(line), false]);
    for (const named of [wake, undefined]) {
      const r = await write("notes/s4-sens.md", token, named);
      expect([named, r.status, r.json["title"]]).toEqual([named, 403, confined("s4milo", "s4-sens")]);
      expect([named, await offers("s4-sens", token, named)]).toEqual([named, { ...refused("s4-sens", "s4milo", "s4-sens"), delete: undefined }]);
    }
    // The thread view offers no learning, as the write refuses one.
    const th = await post("dev/implement");
    expect((await threadDetail(env.ctx, await inWake(token, wake), th.id)).can).toMatchObject({ learn: false });
    // The wake ends: it still leads there, so nothing returns: confined between wakes too.
    await end(wake);
    await content.writeDoc(env.ctx, ada, { path: "notes/s4-sens.md", text: "# Notes\n" });
    await judged("s4-sens", token, [], "s4milo", "s4-sens");
    expect((await threadDetail(env.ctx, (await authenticate(env.ctx, token)).actor, th.id)).can).toMatchObject({ learn: false });
  });

  test("its other leads share the session: refused and offered nothing, and told why they keep no notes, wake or no wake", async () => {
    const open = await led("s4-plain", "s4two");
    expect(open.prompt).toContain("write them by replacing the whole file");
    await content.writeDoc(env.ctx, ada, { path: "notes/s4-plain.md", text: "# Notes\n" });
    await judged("s4-plain", open.token, [open.wake], "s4two", null);
    const sens = await led("s4-sens2", "s4two", "sleads");
    expect(sens.token).not.toBe(open.token);
    // A wrapper restart issues a new session: the ordinary lead now acts with the same one as the sensitive lead.
    await judged("s4-plain", sens.token, [open.wake, sens.wake], "s4two", "s4-sens2");
    // The sensitive wake takes `too_long`: the ordinary wake is still refused, and so is the session once no wake is live.
    await end(sens.wake, "lead_fresh");
    await judged("s4-plain", sens.token, [open.wake], "s4two", "s4-sens2");
    await end(open.wake);
    expect((await env.sql`select 1 from claims where member_id = ${id("s4two")} and status <> 'ended'`).length).toBe(0);
    await judged("s4-plain", sens.token, [], "s4two", "s4-sens2");
    // The ordinary lead's next real wake is told it keeps no notes, and why; its fingerprint changed, so it is sent in full.
    const lt = (await env.sql<{ id: string }[]>`select lead_thread_id id from projects where slug = 's4-plain'`)[0]!.id;
    await w.reply(env.ctx, ada, lt, "Next step, please.");
    const next = await w.offer(env.ctx, id("s4two"), null, false, "lead");
    expect(next?.thread.id).toBe(lt);
    expect(next!.prompt).toContain("You also lead `s4-sens2` in sensitive #sleads, and all your leads act with one session, which writes no workspace content while you lead there, so you keep no notes here either.");
    for (const line of [/bring `projects\/s4-plain\/lead\.md` up to date/, /write them by replacing the whole file/, /update your notes first/]) expect([String(line), line.test(next!.prompt)]).toEqual([String(line), false]);
    for (const line of [/up to date/, /update your notes first/]) expect([String(line), line.test(next!.continuation?.prompt ?? "")]).toEqual([String(line), false]);
    await w.claim(env.ctx, { memberId: id("s4two"), sessionKind: "claim", claimId: next!.claim_id }, lt);
    await judged("s4-plain", sens.token, [next!.claim_id], "s4two", "s4-sens2");
  });

  test("it lifts when the project is removed, gets another lead, or its lead thread moves out of the sensitive channel", async () => {
    const lifts = [
      { agent: "s4l1", how: (slug: string) => content.deleteDoc(env.ctx, ada, `projects/${slug}/project.yaml`) },
      { agent: "s4l2", how: (slug: string) => content.editProject(env.ctx, ada, slug, { set: { lead: "s4new" } }) },
      { agent: "s4l3", how: (slug: string) => content.editProject(env.ctx, ada, slug, { set: { lead_channel: "leads" } }) },
    ];
    for (const { agent, how } of lifts) {
      const sens = await led(`${agent}-sens`, agent, "sleads");
      await plain(`${agent}-plain`, agent);
      await end(sens.wake, "lead_fresh");
      await judged(`${agent}-plain`, sens.token, [], agent, `${agent}-sens`);
      await how(`${agent}-sens`);
      await judged(`${agent}-plain`, sens.token, [], agent, null);
    }
    // The new lead of a project in a sensitive channel is confined in turn, with no wake ever live.
    await plain("s4new-plain", "s4new");
    const token = (await agentSession(env.ctx, id("s4new")))!;
    await judged("s4new-plain", token, [], "s4new", "s4l2-sens");
    // The moved thread is seen in its new channel.
    expect((await env.sql<{ channel_id: string }[]>`select t.channel_id from projects p join threads t on t.id = p.lead_thread_id where p.slug = 's4l3-sens'`)[0]!.channel_id).toBe("ch_leads");
  });

  test("an agent that leads no project there is unaffected, and so are people and other sessions", async () => {
    const { token, wake } = await led("s4-open", "s4ok");
    await content.writeDoc(env.ctx, ada, { path: "notes/s4-open.md", text: "# Notes\n" });
    await judged("s4-open", token, [wake], "s4ok", null);
    // A person and an agent's ordinary session write while s4milo is still confined.
    for (const who of ["bob", "s4milo"]) {
      const s = await createSession(env.ctx, id(who), "cli");
      expect([who, (await write("notes/s4-other.md", s)).status]).toEqual([who, 200]);
    }
    expect((await write("notes/s4-sens.md", (await agentSession(env.ctx, id("s4milo")))!)).status).toBe(403);
  });

  test("a work claim in a sensitive tree keeps its own refusal", async () => {
    const th = await w.postRoot(env.ctx, ada, "sleads", { title: "Sensitive work", body: "Do it." });
    const [c] = await env.sql<{ id: string }[]>`insert into claims (id, thread_id, channel_id, member_id, kind, status, started_at)
      values ('cl_01s4worksensitive00000000', ${th.id}, 'ch_sleads', ${id("s4ok")}, 'agent', 'active', now()) returning id`;
    const actor: Actor = { memberId: id("s4ok"), sessionKind: "claim", claimId: c!.id };
    const e = await fails(content.writeDoc(env.ctx, actor, { path: "notes/s4-work.md", text: "# x\n" }));
    expect([e.code, e.message]).toEqual(["forbidden", "claims in sensitive trees cannot write workspace content yet"]);
  });

  test("the refusal and the prompt name the sensitive project and channel only while the agent may read them", async () => {
    const shush = (grantees: string) => `schema: 1\nid: ch_shush\ntitle: Shush\naccess:\n  sensitive: true\n  grants:\n    read: [${grantees}]\n    post: [${grantees}]\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n`;
    await apply({ "channels/shush/channel.yaml": shush("member:ada, member:s4hid") });
    const open = await led("s4h-plain", "s4hid");
    await content.writeDoc(env.ctx, ada, { path: "notes/s4h-plain.md", text: "# Notes\n" });
    await content.createProject(env.ctx, ada, { slug: "s4h-secret", title: "Secret", goal: "Hush.", lead: "s4hid", lead_channel: "shush" });
    // Readable: the reason names them.
    const named = await write("notes/s4h-plain.md", open.token, open.wake);
    expect([named.status, named.json["title"]]).toEqual([403, "@s4hid leads s4h-secret in sensitive #shush, and all its leads act with this session: it writes no workspace content while @s4hid leads there"]);
    // Its read and post there are revoked and the channel renamed (the same ID): still confined, but nothing names them.
    await apply({ "channels/shush/channel.yaml": null as never, "channels/vanish9q/channel.yaml": shush("member:ada") });
    const generic = "@s4hid leads a project in a sensitive channel, and all its leads act with this session: it writes no workspace content while @s4hid leads there";
    for (const wake of [open.wake, undefined]) {
      const r = await write("notes/s4h-plain.md", open.token, wake);
      expect([wake, r.status, r.json["title"]]).toEqual([wake, 403, generic]);
      expect([wake, await offers("s4h-plain", open.token, wake)]).toEqual([wake, { ...refused("s4h-plain", "s4hid", "x"), refusal: `you may not edit projects/s4h-plain/project.yaml: ${generic}` }]);
    }
    // The ordinary lead's next real wake is told why it keeps no notes, without naming them either.
    await end(open.wake);
    await w.reply(env.ctx, ada, open.leadThread, "Next step, please.");
    const next = await w.offer(env.ctx, id("s4hid"), null, false, "lead");
    expect(next?.thread.id).toBe(open.leadThread);
    expect(next!.prompt).toContain("You also lead a project in a sensitive channel, and all your leads act with one session, which writes no workspace content while you lead there, so you keep no notes here either.");
    for (const text of [next!.prompt, next!.continuation?.prompt ?? ""]) for (const name of ["vanish9q", "s4h-secret", "shush"]) expect([name, text.includes(name)]).toEqual([name, false]);
  });

  test("it lifts when the lead channel is no longer sensitive", async () => {
    const token = (await agentSession(env.ctx, id("s4milo")))!;
    await judged("s4-sens", token, [], "s4milo", "s4-sens");
    await apply({ "channels/sleads/channel.yaml": "schema: 1\nid: ch_sleads\ntitle: Sensitive leads\nprocess:\n  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n" });
    await judged("s4-sens", token, [], "s4milo", null);
  });
});
