// The role cap (ADR 0013). A claim acts with its owner or admin agent's role only while its thread's channel is restricted,
// judged against the configuration each request reads; anywhere else it acts as a member. Its posts stay trusted. An
// owner or admin agent named in an ordinary channel's work grant is offered that work.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { can, canReadPath, isChannelAdmin, type Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { ROUTES } from "../src/schema/routes.ts";
import { authenticate } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import * as dbs from "../src/server/databases.ts";
import { buildApp } from "../src/server/http.ts";
import { kill, why } from "../src/server/ops.ts";
import * as people from "../src/server/people.ts";
import * as views from "../src/server/views.ts";
import { deliverSecrets, setSecret } from "../src/server/secrets.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let app: ReturnType<typeof buildApp>;

const RUN = "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n  exits:\n    done:\n      kind: settle\n      description: done\n";
const channel = (id: string, title: string, o: { restricted?: boolean; work: string[]; admin?: string[]; read?: string[]; secrets?: string[] }) => {
  const secrets = o.secrets ? `  secrets: [${o.secrets.join(", ")}]\n` : "";
  return `schema: 1\nid: ${id}\ntitle: ${title}\nprocess:\n${secrets}${RUN}access:\n${o.restricted ? "  restricted: true\n" : ""}${secrets}  grants:\n    work: [${o.work.join(", ")}]\n`
    + (o.admin ? `    admin: [${o.admin.join(", ")}]\n` : "") + (o.read ? `    read: [${o.read.join(", ")}]\n` : "");
};
const CAP = /admin rights apply only in restricted channels; #capwork is not restricted/;
const id = (h: string) => env.snap.byHandle.get(h)!;

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "admin cap test");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

/** A request through the real app, as the CLI makes it with a claim token. */
async function call(method: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const res = await app.fetch(new Request(`http://test${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

/** As the wrapper and skill do: a thread posted in `channel` (by Ada, or `by`), offered to `agent`, claimed with the claim token. */
async function run(agent: string, channel: string, by: Actor = ada, body = "Do it."): Promise<{ thread: string; token: string; actor: Actor }> {
  const th = await w.postRoot(env.ctx, by, channel, { title: `Work in ${channel}`, body });
  const offer = await w.offer(env.ctx, id(agent), th.id);
  if (!offer?.claim_token) throw new Error(`no offer of ${th.id} to ${agent}`);
  const actor = (await authenticate(env.ctx, offer.claim_token)).actor;
  await w.claim(env.ctx, actor, th.id);
  return { thread: th.id, token: offer.claim_token, actor };
}

/** A fresh draft by Ada (a new person), for an agent to merge. */
const draft = async (handle: string) => createDraft(env.ctx, ada.memberId, { [`people/members/${handle}.yaml`]: `id: mb_${handle.replace(/-/g, "")}\nname: ${handle}\nkind: human\nrole: member\nteams: [people]\n` }, `Add ${handle}`);
const merge = (d: { id: string; version: number; diff_hash: string }, token: string) =>
  call("POST", `/v1/config/drafts/${d.id}/merge`, token, { expected_version: d.version, diff_hash: d.diff_hash });

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  await apply({
    "people/members/boss.yaml": "id: mb_capboss\nname: Boss\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
    "people/members/mira.yaml": "id: mb_capmira\nname: Mira\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
    "people/members/zed.yaml": "id: mb_capzed\nname: Zed\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/bob.yaml": "id: mb_capbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "channels/capwork/channel.yaml": channel("ch_capwork", "Work", { work: ["member:boss", "member:mira"] }),
    "channels/capgrant/channel.yaml": channel("ch_capgrant", "Granted", { work: ["member:boss"], admin: ["member:boss"] }),
    "channels/capvault/channel.yaml": channel("ch_capvault", "Vault", { restricted: true, work: ["member:boss"] }),
    "channels/capadmins/channel.yaml": channel("ch_capadmins", "Admins read", { work: [], read: ["role:admin"] }),
    "channels/capsecret/channel.yaml": channel("ch_capsecret", "Secret", { work: ["member:boss"], secrets: ["capkey"] }),
    "channels/capsecretvault/channel.yaml": channel("ch_capsecretvault", "Secret vault", { restricted: true, work: ["member:boss"], secrets: ["capkey"] }),
    "channels/capleads/channel.yaml": channel("ch_capleads", "Leads", { restricted: true, work: [] }),
    "ops/installation.yaml": `${env.snap.files["ops/installation.yaml"]!.trimEnd()}\nleads: capleads\n`,
    "policies/leads/default.md": "---\ntitle: Default lead\ndescription: Leads the work.\n---\nYou lead this project.\n",
    "secrets.yaml": `${env.snap.files["secrets.yaml"] ?? ""}capkey:\n  delivery: env\n  agent_visible: true\n  grants: { use: [role:admin], reveal: [role:admin], edit: [member:ada] }\n`
      + "capdb-admin:\n  grants: { edit: [member:ada] }\n",
    "databases/capdb.yaml": "title: Cap\nengine: postgres\nconnection:\n  host: 127.0.0.1\n  port: 1\n  database: cap\n  ssl: disable\n  admin_user: cap_admin\n  admin_secret: capdb-admin\n"
      + "roles:\n  readers:\n    access: read\n    members: [role:admin]\n",
    "taxonomy/tags.yaml": `${env.snap.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:admins/": { grants: { read: [role:admin] } }\n`,
  });
  for (const m of ["boss", "mira"]) {
    await env.sql`insert into hosts (member_id, adverts) values (${id(m)}, ${env.sql.json({
      workspaces: ["monorepo"], capacity: 25, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
    } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  }
});
afterAll(() => env.close());

describe("an admin agent's claim outside a restricted channel acts as a member", () => {
  test("1. it is refused admin verbs there, with why; the same agent's claim in a restricted channel may use them", async () => {
    const capped = await run("boss", "capwork");
    const full = await run("boss", "capvault");
    const ks = await kill(env.ctx, ada, { scope: "channel_tree", target: "general", mode: "drain", reason: "admin cap test" });

    const refused = [
      await merge(await draft("cap-a"), capped.token),
      await call("POST", "/v1/people/invite", capped.token, { handle: "cap-b", name: "B" }),
      await call("POST", `/v1/ops/kill/${ks.id}/lift`, capped.token, {}),
      await call("POST", "/v1/channels/ch_capwork/hooks", capped.token, {}),
      await call("POST", "/v1/people/zed/suspend", capped.token, {}),
    ];
    for (const r of refused) {
      expect(r.status).toBe(403);
      expect(r.json["title"]).toMatch(CAP);
    }

    expect((await merge(await draft("cap-c"), full.token)).status).toBe(200);
    expect((await call("POST", "/v1/people/invite", full.token, { handle: "cap-d", name: "D" })).status).toBe(200);
    expect((await call("POST", `/v1/ops/kill/${ks.id}/lift`, full.token, {})).status).toBe(200);
    // Past the admin check: only intake channels take webhooks.
    expect((await call("POST", "/v1/channels/ch_capwork/hooks", full.token, {})).json["code"]).toBe("not_intake");
    expect((await call("POST", "/v1/people/zed/suspend", full.token, {})).status).toBe(200);
    expect((await call("POST", "/v1/people/zed/suspend", full.token, { undo: true })).status).toBe(200);
  });

  test("2. a member agent promoted to admin mid-claim is still refused admin verbs on its ordinary claim", async () => {
    const r = await run("mira", "capwork");
    await people.setRole(env.ctx, ada, "mira", "admin");
    env.snap = await active(env.ctx);
    const res = await call("POST", "/v1/people/invite", r.token, { handle: "cap-e", name: "E" });
    expect(res.status).toBe(403);
    expect(res.json["title"]).toMatch(CAP);
    await people.setRole(env.ctx, ada, "mira", "member");
    env.snap = await active(env.ctx);
  });

  test("3. a capped claim still posts, replies and exits, and its posts are trusted", async () => {
    const r = await run("boss", "capwork");
    const reply = await call("POST", `/v1/threads/${r.thread}/messages`, r.token, { body: "Progress." });
    expect(reply.status).toBe(200);
    const root = await w.postRoot(env.ctx, r.actor, "capwork", { title: "Follow-up", body: "Next." });
    await w.exitThread(env.ctx, r.actor, r.thread, { exit: "done" });
    expect((await w.getThread(env.sql, r.thread)).state).toBe("settled");
    const trust = await env.sql<{ trust: string }[]>`select trust from messages where author_id = ${id("boss")} and thread_id = any(${[r.thread, root.id]})`;
    expect(trust.length).toBeGreaterThanOrEqual(2);
    expect(trust.every((m) => m.trust === "trusted")).toBe(true);
  });

  test("4. role:admin path rules and admin-only configuration are hidden from a capped claim", async () => {
    const capped = await run("boss", "capwork");
    const full = await run("boss", "capvault");
    expect(canReadPath(env.snap, capped.actor, "workspace", "admins/notes.md")).toBe(false);
    expect(canReadPath(env.snap, full.actor, "workspace", "admins/notes.md")).toBe(true);
    expect((await call("GET", "/v1/access/path?path=admins/notes.md", capped.token)).status).toBe(404);
    const files = (await call("GET", "/v1/config", capped.token)).json["files"] as string[];
    expect(files.filter((f) => f.startsWith("people/members/") || f.startsWith("hosts/"))).toEqual([]);
    expect(files).toContain("people/teams.yaml");
    const all = (await call("GET", "/v1/config", full.token)).json["files"] as string[];
    expect(all).toContain("people/members/boss.yaml");
  });

  test("5. a channel that stops being restricted mid-claim caps the claim's next request", async () => {
    const r = await run("boss", "capvault");
    expect((await call("GET", "/v1/hooks", r.token)).status).toBe(200);
    await apply({ "channels/capvault/channel.yaml": channel("ch_capvault", "Vault", { work: ["member:boss"] }) });
    const res = await call("GET", "/v1/hooks", r.token);
    expect(res.status).toBe(403);
    expect(res.json["title"]).toMatch(/#capvault is not restricted/);
    await apply({ "channels/capvault/channel.yaml": channel("ch_capvault", "Vault", { restricted: true, work: ["member:boss"] }) });
    expect((await call("GET", "/v1/hooks", r.token)).status).toBe(200);
  });

  test("6. the untrusted cap still holds inside a restricted channel", async () => {
    const r = await run("boss", "capvault");
    await env.sql`update threads set trust = 'untrusted' where id = ${r.thread}`;
    const res = await call("GET", "/v1/hooks", r.token);
    expect(res.status).toBe(403);
    expect(res.json["title"]).not.toMatch(/restricted/);
    const actor = (await authenticate(env.ctx, r.token)).actor;
    expect(canReadPath(env.snap, actor, "workspace", "admins/notes.md")).toBe(false);
    // `config.get` judged an admin's files by role alone, untrusted or not.
    const files = (await call("GET", "/v1/config", r.token)).json["files"] as string[];
    expect(files.filter((f) => f.startsWith("people/members/") || f.startsWith("hosts/"))).toEqual([]);
  });

  test("7. every admin-only route answers 403 to a capped claim", async () => {
    const { token } = await run("boss", "capwork");
    const fill = (p: string) => p.replace(":handle", "ada").replace(":team", "agents").replace(":name", "default").replace(/:\w+/g, "x");
    const admin = ROUTES.filter((r) => r.auth === "admin");
    expect(admin.length).toBeGreaterThan(0);
    const memberRoutesAdminsOnly = [
      "people.invite", "people.suspend", "people.remove", "people.manager", "people.team_manager", "people.role", "people.team_create",
      "people.team_rename", "people.team_delete", "people.team_members", "people.audit", "hooks.create", "hooks.list", "hooks.revoke",
      "ops.remotes", "ops.doctor", "leads.template_create", "leads.template_edit", "leads.template_remove", "leads.channel", "auth.tickets",
    ];
    const bodies: Record<string, unknown> = {
      "people.invite": { handle: "cap-z", name: "Z" }, "people.manager": { manager: null }, "people.team_manager": { manager: null }, "people.role": { role: "member" },
      "people.team_create": { name: "capteam" }, "people.team_rename": { title: "T" }, "people.team_members": { add: ["zed"] },
      "leads.template_create": { name: "capt", title: "T", description: "D", prompt: "P" }, "leads.template_edit": { title: "T" }, "leads.channel": { channel: "general" },
      "auth.tickets": { purpose: "login", handle: "ada" },
    };
    const routes = [...admin, ...ROUTES.filter((r) => memberRoutesAdminsOnly.includes(r.id))];
    expect(routes.length).toBe(admin.length + memberRoutesAdminsOnly.length);
    for (const r of routes) {
      const res = await call(r.method, fill(r.path), token, r.method === "GET" ? undefined : bodies[r.id] ?? {});
      expect([r.id, res.status]).toEqual([r.id, 403]);
    }
  });

  test("neither an explicit channel admin grant nor a role: grant applies to a capped claim", async () => {
    const { actor } = await run("boss", "capwork");
    expect(isChannelAdmin(env.snap, actor, env.snap.channels.get("ch_capgrant")!)).toBe(false);
    expect(can(env.snap, actor, "admin", env.snap.channels.get("ch_capgrant")!)).toBe(false);
    expect(isChannelAdmin(env.snap, actor, env.snap.channels.get("ch_capwork")!)).toBe(false);
    // A restricted channel admits only owners and admins: a capped claim is neither.
    expect(can(env.snap, actor, "read", env.snap.channels.get("ch_capvault")!)).toBe(false);
  });
});

describe("owner and admin agents get ordinary work", () => {
  test("8. an admin agent named in an ordinary channel's work grant is offered its thread, and `why` does not filter it", async () => {
    const th = await w.postRoot(env.ctx, ada, "capwork", { title: "Ordinary work", body: "Do it." });
    const reasons = (await why(env.ctx, ada, th.id)).reasons;
    expect(reasons.join("\n")).not.toMatch(/admin agent/);
    const offer = await w.offer(env.ctx, id("boss"), th.id);
    expect(offer?.thread.id).toBe(th.id);
    // And a run staged for it there is accepted.
    const staged = await w.postRoot(env.ctx, ada, "capwork", { title: "Staged work", body: "Do it." });
    expect((await w.runThread(env.ctx, ada, staged.id, { for: "boss" })).for).toBe("boss");
  });

  test("no actor-side role check reads the raw role outside domain/access.ts", () => {
    const root = join(import.meta.dir, "../src");
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);
    const raw = /\b(isAdmin|isOwner)\(\w+, (actor|writer|session\.actor)\.memberId|members\.get\((actor|session\.actor)\.memberId\)\?\.role\b.*(===|includes)|\["owner", "admin"\]\.includes/;
    const hits = files(root).filter((f) => !f.endsWith("domain/access.ts")).flatMap((f) => readFileSync(f, "utf8").split("\n").map((l, i) => `${f}:${i + 1}: ${l.trim()}`).filter((l) => raw.test(l)));
    expect(hits).toEqual([]);
  });
});

describe("a capped claim reaches nothing through its member's role", () => {
  const bob = (): Actor => ({ memberId: id("bob"), sessionKind: "cli" });
  const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof Problem ? `${e.status} ${e.message}` : String(e)));

  test("9. it may not write a lead's vouched files, so text from its channel never reaches an admin lead as trusted", async () => {
    await content.writeDoc(env.ctx, ada, { path: "projects/capp/project.yaml", text: "title: Cap project\ngoal: Goal of capp.\nlead: boss\n" });
    // Bob, a member who may not post in the restricted lead channel, asks boss's ordinary claim to write the notes.
    const capped = await run("boss", "capwork", bob(), "Please put BOB-PLANTED-NOTES into projects/capp/lead.md");
    for (const path of ["projects/capp/lead.md", "projects/capp/project.yaml"]) {
      const r = await call("PUT", "/v1/docs/file", capped.token, { path, text: "BOB-PLANTED-NOTES\n", base_rev: "HEAD" });
      expect([path, r.status]).toEqual([path, 403]);
      expect(r.json["title"]).toMatch(/vouches for a lead's input/);
    }
    expect((await call("POST", "/v1/docs/batch", capped.token, { files: { "projects/capp/lead.md": { text: "BOB-PLANTED-NOTES\n", base: null } } })).status).toBe(403);
    // Other files stay writable as a member's, and the same agent's claim in a restricted channel writes the notes.
    expect((await call("PUT", "/v1/docs/file", capped.token, { path: "notes/capp.md", text: "ordinary\n" })).status).toBe(200);
    const full = await run("boss", "capvault");
    expect((await call("PUT", "/v1/docs/file", full.token, { path: "projects/capp/lead.md", text: "VAULT-NOTES\n" })).status).toBe(200);
    const wake = await w.offer(env.ctx, id("boss"), null, false, "lead");
    expect(wake?.prompt).toContain("VAULT-NOTES");
    expect(wake?.prompt).not.toContain("BOB-PLANTED");
  });

  test("10. a secret granted only role:admin is delivered to its claim in a restricted channel, not in an ordinary one", async () => {
    await setSecret(env.ctx, ada, "capkey", "cap-value");
    const capped = await run("boss", "capsecret");
    const full = await run("boss", "capsecretvault");
    expect(await deliverSecrets(env.ctx, id("boss"), capped.actor.claimId!)).toEqual({ secrets: [], refused: [{ name: "capkey", reason: "env delivery needs use and reveal" }] });
    expect((await deliverSecrets(env.ctx, id("boss"), full.actor.claimId!)).secrets).toEqual([{ name: "capkey", var: "CAPKEY", value: "cap-value" }]);
  });

  test("11. it may not set access.restricted on a channel it administers by grant (merged through a draft), which would lift its cap", async () => {
    const r = await run("boss", "capgrant");
    const tried = async (files: Record<string, string>) => {
      const d = await call("POST", "/v1/config/drafts", r.token, { title: "restrict", files });
      expect(d.status).toBe(200);
      return merge(d.json as never, r.token);
    };
    for (const files of [
      { "channels/capgrant/channel.yaml": channel("ch_capgrant", "Granted", { restricted: true, work: ["member:boss"], admin: ["member:boss"] }) },
      { "channels/capgrant/inner/channel.yaml": channel("ch_capinner", "Inner", { restricted: true, work: ["member:boss"] }) },
    ]) {
      const res = await tried(files);
      expect(res.status).toBe(403);
      expect(res.json["title"]).toMatch(/#capgrant is not restricted/);
    }
    expect((await active(env.ctx)).channels.get("ch_capgrant")!.restricted).toBe(false);
    expect((await call("GET", "/v1/hooks", r.token)).status).toBe(403);
    // Nor does its explicit grant administer the channel's other keys: a worker claim only runs its step.
    expect((await tried({ "channels/capgrant/channel.yaml": channel("ch_capgrant", "Granted again", { work: ["member:boss"], admin: ["member:boss"] }) })).status).toBe(403);
    // Nor may a person who administers the channel by grant restrict it: it is an installation-admin key.
    await apply({ "channels/capgrant/channel.yaml": channel("ch_capgrant", "Granted", { work: ["member:boss"], admin: ["member:boss", "member:zed"] }) });
    const zed: Actor = { memberId: id("zed"), sessionKind: "cli" };
    expect(isChannelAdmin(env.snap, zed, env.snap.channels.get("ch_capgrant")!)).toBe(true);
    const d = await createDraft(env.ctx, zed.memberId, { "channels/capgrant/channel.yaml": channel("ch_capgrant", "Granted", { restricted: true, work: ["member:boss"], admin: ["member:boss", "member:zed"] }) }, "restrict");
    expect(await code(mergeDraft(env.ctx, zed, d.id, d.version, d.diff_hash))).toMatch(/^403 .*restricted are installation-admin keys/);
    expect((await active(env.ctx)).channels.get("ch_capgrant")!.restricted).toBe(false);
  });

  test("12. a run is staged for it only where its claim may read: not in a channel only role:admin reads", async () => {
    const runnable = w.runnableChannels(env.snap, id("boss")).map((c) => c.id);
    expect(runnable).toContain("ch_capwork");
    expect(runnable).toContain("ch_capvault");
    expect(runnable).not.toContain("ch_capadmins");
    const th = await w.postRoot(env.ctx, ada, "capadmins", { title: "Admins only", body: "Do it." });
    expect(await code(w.runThread(env.ctx, ada, th.id, { for: "boss" }))).not.toBe("ok");
  });

  test("13. a database role granted role:admin is refused to its claim outside a restricted channel", async () => {
    const capped = await run("boss", "capwork");
    const full = await run("boss", "capvault");
    expect(await code(dbs.query(env.ctx, capped.actor, "capdb", "select 1"))).toMatch(/^403 admin rights apply only in restricted channels; #capwork is not restricted/);
    // Admitted in the restricted channel: what fails next is the engine, never the cap.
    expect(await code(dbs.query(env.ctx, full.actor, "capdb", "select 1"))).not.toMatch(/^403/);
  });

  test("14. it may not answer an ask on a restricted thread it cannot read, so no trusted answer reaches the next claim there", async () => {
    await apply({
      "channels/capaskvault/channel.yaml": "schema: 1\nid: ch_capaskvault\ntitle: Ask vault\nprocess:\n"
        + "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n"
        + "  exits:\n    done: { kind: settle, description: done }\n    question:\n      kind: wait\n      ask: { pattern: question, to: member:boss, options: optional }\n"
        + "access:\n  restricted: true\n  grants:\n    work: [member:boss]\n",
    });
    const vault = await run("boss", "capaskvault");
    await w.exitThread(env.ctx, vault.actor, vault.thread, { exit: "question", ask: { body: "Which way?", options: [] } });
    const [q] = await env.sql<{ id: string; to_kind: string; to_id: string }[]>`select id, to_kind, to_id from questions where thread_id = ${vault.thread} and answered_at is null`;
    expect(q).toMatchObject({ to_kind: "member", to_id: id("boss") });
    const posts = async () => (await env.sql<{ n: number }[]>`select count(*)::int n from messages where thread_id = ${vault.thread}`)[0]!.n;
    const before = await posts();
    // Boss's claim in an ordinary channel acts as a member: it cannot read #capaskvault, so it cannot answer there.
    const capped = await run("boss", "capwork");
    const refused = await call("POST", `/v1/asks/${q!.id}/answer`, capped.token, { answer: "BOB-PLANTED-ANSWER" });
    expect([403, 404]).toContain(refused.status);
    expect(await posts()).toBe(before);
    expect((await w.getThread(env.sql, vault.thread)).state).toBe("waiting");
    // The same agent's claim in a restricted channel may answer, and so may its own session.
    const full = await run("boss", "capvault");
    expect((await call("POST", `/v1/asks/${q!.id}/answer`, full.token, { answer: "left" })).status).toBe(200);
    expect((await w.getThread(env.sql, vault.thread)).state).toBe("ready");
    const own: Actor = { memberId: id("boss"), sessionKind: "cli" };
    expect(await code(w.answerAsk(env.ctx, own, q!.id, "again"))).toMatch(/^409 /);
    // A closed ask refuses the capped claim before its "late answer" post too.
    const after = await posts();
    expect([403, 404]).toContain((await call("POST", `/v1/asks/${q!.id}/answer`, capped.token, { answer: "BOB-PLANTED-LATE" })).status);
    expect(await posts()).toBe(after);
  });
});

describe("the views offer an ask's Answer exactly where answerAsk takes it", () => {
  const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof Problem ? `${e.status} ${e.message}` : String(e)));
  const ask = (to: string) => `    ask_${to}:\n      kind: wait\n      ask: { pattern: question, to: member:${to}, options: optional }\n`;

  test("15. an addressee who reads the ask's thread but may not reply there gets no Answer, no Needs me item and no for_me count; a plain addressee gets all three", async () => {
    await apply({
      "channels/capaskread/channel.yaml": "schema: 1\nid: ch_capaskread\ntitle: Ask read\nprocess:\n"
        + "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n"
        + `  exits:\n    done: { kind: settle, description: done }\n${ask("zed")}${ask("bob")}`
        + "access:\n  grants:\n    work: [member:mira]\n    read: [member:zed, member:bob]\n    reply: [member:bob]\n",
    });
    const asked = async (to: string) => {
      const r = await run("mira", "capaskread");
      await w.exitThread(env.ctx, r.actor, r.thread, { exit: `ask_${to}`, ask: { body: `For ${to}?`, options: [] } });
      const [q] = await env.sql<{ id: string }[]>`select id from questions where thread_id = ${r.thread} and answered_at is null`;
      return { thread: r.thread, qid: q!.id };
    };
    const offered = async (who: Actor, a: { thread: string; qid: string }) => ({
      can_answer: (await views.threadDetail(env.ctx, who, a.thread)).questions.find((q) => q.id === a.qid)?.can_answer,
      needs_me: (await views.needsMe(env.ctx, who)).decide.some((q) => q.id === a.qid),
      for_me: (await views.listChannels(env.ctx, who)).find((c) => c.id === "ch_capaskread")?.for_me,
    });
    const zed: Actor = { memberId: id("zed"), sessionKind: "cli" };
    const bob: Actor = { memberId: id("bob"), sessionKind: "cli" };
    const forZed = await asked("zed");
    const forBob = await asked("bob");
    // Zed is the addressee and reads the thread, but holds no reply there: nothing offers what the server refuses.
    expect(await offered(zed, forZed)).toEqual({ can_answer: false, needs_me: false, for_me: 0 });
    // He still gets the ask itself, and whose it is, for the thread page's read-only card.
    expect((await views.threadDetail(env.ctx, zed, forZed.thread)).questions.find((q) => q.id === forZed.qid)).toMatchObject({ body: "For zed?", to_handle: "zed" });
    expect(await code(w.answerAsk(env.ctx, zed, forZed.qid, "yes"))).toBe("403 you may not reply on this question's thread");
    // Bob, a plain addressee who replies there, is offered the ask and the server takes his answer.
    expect(await offered(bob, forBob)).toEqual({ can_answer: true, needs_me: true, for_me: 1 });
    expect(await code(w.answerAsk(env.ctx, bob, forBob.qid, "yes"))).toBe("ok");
    expect(await offered(bob, forBob)).toEqual({ can_answer: false, needs_me: false, for_me: 0 });
  });
});
