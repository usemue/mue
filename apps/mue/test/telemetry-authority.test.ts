// Telemetry authority (ADR 0018, plan "Who may do what", scenario 9): one test per route and role, through the real app.
// Roles: an installation admin; a member who may post in the project's issues channel; one who may only read it; one
// who may do neither; an admin agent's claim outside a restricted channel (capped to a member, ADR 0013: it posts in
// the channel but never gets admin verbs); the same agent's claim on an untrusted thread (it changes only the issue
// of its own thread and registers no release); a registered gate's signature; a public key. A project the caller cannot
// read is a 404, and its events are silently absent from a trace.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Actor } from "../src/domain/access.ts";
import { authenticate, createSession } from "../src/server/auth.ts";
import { buildApp } from "../src/server/http.ts";
import * as telAdmin from "../src/server/telemetry-admin.ts";
import * as telP2 from "../src/server/telemetry-p2.ts";
import { GATE_HEADER } from "../src/telemetry/protocol.ts";
import { signedHeaders } from "../src/telemetry/sign.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply, event, type App, type Gate, gateConfig, ingestRaw, item, newGate, newProject, trace } from "./support/telemetry.ts";

let env: TestEnv;
let app: App;
let ada: Actor;
let gate: Gate;
let web: { num: number; issue: string; key: string; own: string };
let hidden: { num: number; issue: string };
const traceId = trace();
const tokens: Record<string, string> = {};

type Role = "admin" | "poster" | "reader" | "outsider" | "claim" | "untrusted" | "gate" | "public_key";
const ROLES: Role[] = ["admin", "poster", "reader", "outsider", "claim", "untrusted", "gate", "public_key"];
const CAP = /admin rights apply only in restricted channels/;

const RUN = "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }\n  exits:\n    done:\n      kind: settle\n      description: done\n";

/** A request as `role` makes it: a member's or claim's bearer token, the gate's signature alone, or a public key as a token. */
async function call(role: Role, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (role === "gate") Object.assign(headers, { [GATE_HEADER]: gate.id, ...(await signedHeaders(gate.secret, text ?? "")) });
  else if (role === "public_key") headers["authorization"] = `Bearer ${web.key}`;
  else headers["authorization"] = `Bearer ${tokens[role]}`;
  const res = await app.fetch(new Request(`http://test${path}`, { method, headers, ...(text === undefined ? {} : { body: text }) }));
  return { status: res.status, json: res.status === 304 ? {} : await res.json() };
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  app = buildApp(env.ctx);
  ada = env.actor("ada");
  await apply(env, ada, {
    "people/members/bob.yaml": "id: mb_telbob\nname: Bob\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/zed.yaml": "id: mb_telzed\nname: Zed\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/mia.yaml": "id: mb_telmia\nname: Mia\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/boss.yaml": "id: mb_telboss\nname: Boss\nkind: agent\nrole: admin\nteams: [agents]\nsteward: ada\n",
    "channels/bugs/channel.yaml": "schema: 1\nid: ch_telbugs\ntitle: Bugs\naccess:\n  grants:\n    read: [member:bob, member:zed, member:boss]\n    post: [member:bob, member:boss]\n",
    "channels/bosswork/channel.yaml": `schema: 1\nid: ch_telbosswork\ntitle: Boss work\nprocess:\n${RUN}access:\n  grants:\n    work: [member:boss]\n`,
  });
  await env.sql`insert into hosts (member_id, adverts) values (${env.snap.byHandle.get("boss")!}, ${env.sql.json({
    workspaces: ["monorepo"], capacity: 25, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }],
  } as never)}) on conflict (id) do update set adverts = excluded.adverts`;
  for (const [role, handle] of [["admin", "ada"], ["poster", "bob"], ["reader", "zed"], ["outsider", "mia"]] as const) {
    tokens[role] = await createSession(env.ctx, env.snap.byHandle.get(handle)!, "cli");
  }
  // The admin agent's claim on ordinary work: capped to a member (ADR 0013).
  const th = await w.postRoot(env.ctx, ada, "bosswork", { title: "Work", body: "Do it." });
  const offer = await w.offer(env.ctx, env.snap.byHandle.get("boss")!, th.id);
  tokens["claim"] = offer!.claim_token!;
  await w.claim(env.ctx, (await authenticate(env.ctx, offer!.claim_token!)).actor, th.id);
  // The same agent's claim on an untrusted thread (as an issue thread is: the reporting app wrote its text).
  const ut = await w.postRoot(env.ctx, ada, "bosswork", { title: "Issue work", body: "Look at it." });
  await env.sql`update threads set trust = 'untrusted' where id = ${ut.id}`;
  const utOffer = await w.offer(env.ctx, env.snap.byHandle.get("boss")!, ut.id);
  tokens["untrusted"] = utOffer!.claim_token!;
  await w.claim(env.ctx, (await authenticate(env.ctx, utOffer!.claim_token!)).actor, ut.id);

  gate = await newGate(env, ada);
  const p = await newProject(env, ada, { slug: "web", channel: "bugs" });
  const h = await newProject(env, ada, { slug: "hidden" });
  for (const n of [p.project.num, h.project.num]) {
    const body = JSON.stringify({ events: [item(n, event({ trace: traceId, release: "v1" }))], drops: [{ project: n, category: "error", reason: "rate_limited", source: "gate", count: 1 }] });
    expect((await ingestRaw(app, gate, body)).status).toBe(200);
  }
  const issue = async (num: number) => (await env.tsql<{ id: string }[]>`select i.id from error_issues i join projects p on p.id = i.project_id where p.num = ${num} and i.type = 'TypeError'`)[0]!.id;
  // A second issue of web's, whose thread is the untrusted claim's.
  expect((await ingestRaw(app, gate, JSON.stringify({ events: [item(p.project.num, event({ type: "RangeError" }))], drops: [] }))).status).toBe(200);
  const [own] = await env.tsql<{ id: string }[]>`update error_issues set thread_id = ${ut.id} where project_id = ${p.project.id} and type = 'RangeError' returning id`;
  web = { num: p.project.num, issue: await issue(p.project.num), key: p.key.public_key, own: own!.id };
  hidden = { num: h.project.num, issue: await issue(h.project.num) };
  await env.tsql`insert into ingest_drops (project_id, hour, category, reason, source, count) values ('unknown', date_trunc('hour', now()), 'error', 'unknown_project', 'mue', 1)`;
});
afterAll(() => env.close());

/** Every member route refuses a gate's signature and a public key: neither is a Mue credential. */
const NOT_A_MEMBER = { gate: 401, public_key: 401 } as const;

type Cell = number | ((r: { status: number; json: any }) => void);
function cells(name: string, run: (role: Role) => Promise<{ status: number; json: any }>, expected: Partial<Record<Role, Cell>>) {
  describe(name, () => {
    for (const role of ROLES) {
      const want = expected[role] ?? NOT_A_MEMBER[role as keyof typeof NOT_A_MEMBER];
      test(role, async () => {
        const r = await run(role);
        if (typeof want === "function") want(r);
        else expect(r.status).toBe(want);
      });
    }
  });
}

const forbiddenCapped = (r: { status: number; json: any }) => {
  expect(r.status).toBe(403);
  expect(r.json.title).toMatch(CAP);
};
const ADMIN_ONLY = { admin: 200, poster: 403, reader: 403, outsider: 403, claim: forbiddenCapped, untrusted: 403 } as const;
const slugs = (r: { status: number; json: any }) => (r.json.projects as { slug: string }[]).map((p) => p.slug).sort();
let n = 0;

describe("installation admins' verbs", () => {
  cells("telemetry.project_new", (role) => call(role, "POST", "/v1/telemetry/projects", { slug: `new-${role}-${n++}` }), ADMIN_ONLY);
  cells("telemetry.key_new", (role) => call(role, "POST", "/v1/telemetry/projects/web/keys", {}), ADMIN_ONLY);
  cells("telemetry.key_revoke", async (role) => {
    const k = await telAdmin.keyNew(env.ctx, ada, "web", {});
    return call(role, "POST", `/v1/telemetry/keys/${k.key.public_key}/revoke`, {});
  }, ADMIN_ONLY);
  cells("telemetry.gates", (role) => call(role, "GET", "/v1/telemetry/gates"), ADMIN_ONLY);
  cells("telemetry.gate_new", (role) => call(role, "POST", "/v1/telemetry/gates", { all_projects: true }), ADMIN_ONLY);
  cells("telemetry.gate_revoke", async (role) => {
    const g = await newGate(env, ada);
    return call(role, "POST", `/v1/telemetry/gates/${g.id}/revoke`, {});
  }, ADMIN_ONLY);
  test("a project-new by an admin writes the policy file through a merged draft and answers the DSN", async () => {
    const r = await call("admin", "POST", "/v1/telemetry/projects", { slug: "dsn", channel: "bugs", gate_host: "gate.example.com" });
    expect(r.json.dsn).toBe(`https://${r.json.key.public_key}@gate.example.com/${r.json.project.num}`);
    expect(r.json.policy).toBe("telemetry/dsn.yaml");
    expect((await call("admin", "GET", "/v1/config/file?path=telemetry/dsn.yaml")).json.text ?? "").toContain("issues_channel: bugs");
    // Policy files are admins' configuration: hidden from members.
    expect((await call("poster", "GET", "/v1/config/file?path=telemetry/dsn.yaml")).status).toBe(404);
  });
});

describe("telemetry projects: all for admins, own projects' DSNs for the channel's readers", () => {
  cells("telemetry.projects", (role) => call(role, "GET", "/v1/telemetry/projects"), {
    admin: (r) => expect(slugs(r)).toEqual(expect.arrayContaining(["hidden", "mue", "web"])),
    poster: (r) => expect(slugs(r)).toEqual(["dsn", "web"]),
    reader: (r) => expect(slugs(r)).toEqual(["dsn", "web"]),
    outsider: (r) => expect(slugs(r)).toEqual([]),
    claim: (r) => expect(slugs(r)).toEqual(["dsn", "web"]),
    untrusted: (r) => expect(slugs(r)).toEqual(["dsn", "web"]),
  });
  test("a reader's listing carries its project's DSN and no project it cannot read", async () => {
    // `web` has no stored gate URL: the caller names the host (a project with none has no DSN to print)
    expect((await call("reader", "GET", "/v1/telemetry/projects")).json.projects.find((p: { slug: string }) => p.slug === "web").keys[0].dsn).toBeNull();
    const r = await call("reader", "GET", "/v1/telemetry/projects?gate_host=gate.example.com");
    expect(slugs(r)).not.toContain("hidden");
    const webRow = (r.json.projects as { slug: string; keys: { dsn: string }[] }[]).find((p) => p.slug === "web")!;
    expect(webRow.keys[0]!.dsn).toContain(`/${web.num}`);
  });
  cells("telemetry.drops", (role) => call(role, "GET", "/v1/telemetry/drops"), {
    admin: (r) => expect(new Set((r.json.drops as { project: string }[]).map((d) => d.project))).toEqual(new Set(["web", "hidden", "(unknown project)"])),
    poster: (r) => expect(new Set((r.json.drops as { project: string }[]).map((d) => d.project))).toEqual(new Set(["web"])),
    reader: (r) => expect(new Set((r.json.drops as { project: string }[]).map((d) => d.project))).toEqual(new Set(["web"])),
    outsider: (r) => expect(r.json.drops).toEqual([]),
    claim: (r) => expect(new Set((r.json.drops as { project: string }[]).map((d) => d.project))).toEqual(new Set(["web"])),
    untrusted: (r) => expect(new Set((r.json.drops as { project: string }[]).map((d) => d.project))).toEqual(new Set(["web"])),
  });
});

describe("releases: readers list them, posters register them (never an untrusted thread's claim)", () => {
  const READ = { admin: 200, poster: 200, reader: 200, outsider: 404, claim: 200, untrusted: 200 } as const;
  const POST = { admin: 200, poster: 200, reader: 403, outsider: 404, claim: 200, untrusted: 403 } as const;
  cells("telemetry.releases", (role) => call(role, "GET", "/v1/telemetry/projects/web/releases"), READ);
  cells("telemetry.release", (role) => call(role, "POST", "/v1/telemetry/projects/web/releases", { version: `r-${role}`, sha: "abcdef1" }), POST);
  cells("telemetry.release on a project with no channel", (role) => call(role, "POST", "/v1/telemetry/projects/hidden/releases", { version: "x" }), {
    admin: 200, poster: 404, reader: 404, outsider: 404, claim: 404, untrusted: 404,
  });
});

describe("source maps (P3): readers list them, posters upload and delete them (never an untrusted thread's claim, a gate or a public key)", () => {
  const READ = { admin: 200, poster: 200, reader: 200, outsider: 404, claim: 200, untrusted: 200 } as const;
  const POST = { admin: 200, poster: 200, reader: 403, outsider: 404, claim: 200, untrusted: 403 } as const;
  const map = JSON.stringify({ version: 3, sources: ["src/a.ts"], sourcesContent: ["throw 1"], names: [], mappings: "AAAA" });
  const id = (role: string) => `${createHash("sha256").update(role).digest("hex").slice(0, 32)}`;
  const upload = (role: Role, slug = "web") => call(role, "POST", `/v1/telemetry/projects/${slug}/sourcemaps`, { release: "r1", name: `assets/${role}-1a2b3c4d.js`, debug_id: id(role), min_sha256: "a".repeat(64), map });
  cells("telemetry.sourcemaps_upload", (role) => upload(role), POST);
  cells("telemetry.sourcemaps", (role) => call(role, "GET", "/v1/telemetry/projects/web/sourcemaps"), READ);
  cells("telemetry.sourcemaps_delete", (role) => call(role, "POST", "/v1/telemetry/projects/web/sourcemaps/delete", { release: `none-${role}` }), POST);
  cells("telemetry.sourcemaps_upload on a project with no channel", (role) => upload(role, "hidden"), {
    admin: 200, poster: 404, reader: 404, outsider: 404, claim: 404, untrusted: 404,
  });
});

describe("errors: read by the channel's readers, changed by its posters (an untrusted thread's claim: its own issue only)", () => {
  const READ = { admin: 200, poster: 200, reader: 200, outsider: 404, claim: 200, untrusted: 200 } as const;
  const HIDDEN = { admin: 200, poster: 404, reader: 404, outsider: 404, claim: 404, untrusted: 404 } as const;
  const issuesOf = (r: { json: any }) => (r.json.issues as { project: string }[]).map((i) => i.project).sort();
  cells("errors.list", (role) => call(role, "GET", "/v1/telemetry/issues"), {
    admin: (r) => expect(issuesOf(r)).toEqual(["hidden", "web", "web"]),
    poster: (r) => expect(issuesOf(r)).toEqual(["web", "web"]),
    reader: (r) => expect(issuesOf(r)).toEqual(["web", "web"]),
    outsider: (r) => expect(issuesOf(r)).toEqual([]),
    claim: (r) => expect(issuesOf(r)).toEqual(["web", "web"]),
    untrusted: (r) => expect(issuesOf(r)).toEqual(["web", "web"]),
  });
  // Both projects have an event of v1: a filter never reaches past the projects the caller may read.
  cells("errors.list --release --since", (role) => call(role, "GET", "/v1/telemetry/issues?release=v1&since=1h"), {
    admin: (r) => expect(new Set(issuesOf(r))).toEqual(new Set(["hidden", "web"])),
    ...Object.fromEntries((["poster", "reader", "claim", "untrusted"] as const).map((k) => [k, (r: { json: any }) => expect(new Set(issuesOf(r))).toEqual(new Set(["web"]))])),
    outsider: (r) => expect(issuesOf(r)).toEqual([]),
  });
  cells("errors.list of a project the caller cannot read", (role) => call(role, "GET", "/v1/telemetry/issues?project=hidden"), HIDDEN);
  cells("errors.show", (role) => call(role, "GET", `/v1/telemetry/issues/${web.issue}`), READ);
  cells("errors.show on a project with no channel", (role) => call(role, "GET", `/v1/telemetry/issues/${hidden.issue}`), HIDDEN);
  cells("errors.events", (role) => call(role, "GET", `/v1/telemetry/issues/${web.issue}/events`), READ);
  cells("errors.events on a project with no channel", (role) => call(role, "GET", `/v1/telemetry/issues/${hidden.issue}/events`), HIDDEN);
  const projectsIn = (r: { json: any }) => (r.json.events as { project: string }[]).map((e) => e.project).sort();
  cells("errors.trace", (role) => call(role, "GET", `/v1/telemetry/traces/${traceId}`), {
    admin: (r) => expect(projectsIn(r)).toEqual(["hidden", "web"]),
    poster: (r) => expect(projectsIn(r)).toEqual(["web"]),
    reader: (r) => expect(projectsIn(r)).toEqual(["web"]),
    outsider: (r) => expect({ status: r.status, events: r.json.events }).toEqual({ status: 200, events: [] }),
    claim: (r) => expect(projectsIn(r)).toEqual(["web"]),
    untrusted: (r) => expect(projectsIn(r)).toEqual(["web"]),
  });
  const CHANGE = { admin: 200, poster: 200, reader: 403, outsider: 404, claim: 200, untrusted: 403 } as const;
  cells("errors.resolve", (role) => call(role, "POST", `/v1/telemetry/issues/${web.issue}/resolve`, { next: true }), CHANGE);
  cells("errors.expect", (role) => call(role, "POST", `/v1/telemetry/issues/${web.issue}/expect`, {}), CHANGE);
  cells("errors.ignore", (role) => call(role, "POST", `/v1/telemetry/issues/${web.issue}/ignore`, { for: "1h" }), CHANGE);
  cells("errors.reopen", (role) => call(role, "POST", `/v1/telemetry/issues/${web.issue}/reopen`, {}), CHANGE);
  // Findings: reported by those who may change flags.
  cells("errors.report on a project with no channel", (role) => call(role, "POST", "/v1/telemetry/projects/hidden/findings", { fingerprint: `finding:hidden:${role}`, title: "t", body: "b" }), HIDDEN);
  cells("errors.report", (role) => call(role, "POST", "/v1/telemetry/projects/web/findings", { fingerprint: `finding:web:${role}`, title: "t", body: "b" }), CHANGE);
  test("errors.report: a refusal names why, and writes nothing", async () => {
    const report = (role: Role) => call(role, "POST", "/v1/telemetry/projects/web/findings", { fingerprint: "finding:web:refused", title: "t", body: "b" });
    expect((await report("reader")).json).toMatchObject({ status: 403, code: "forbidden", title: "changing web's issues takes posting in #bugs" });
    expect((await report("untrusted")).json).toMatchObject({ status: 403, title: "an untrusted thread's claim does not report findings" });
    expect([...await env.tsql`select 1 from error_issues where fingerprint_hash = 'finding:web:refused'`]).toEqual([]);
  });
  cells("errors.resolve on a project with no channel", (role) => call(role, "POST", `/v1/telemetry/issues/${hidden.issue}/resolve`, { next: true }), HIDDEN);
  test("an untrusted thread's claim changes the issue of its own thread", async () => {
    for (const [verb, body] of [["resolve", { next: true }], ["expect", {}], ["ignore", { for: "1h" }], ["reopen", {}]] as const) {
      expect((await call("untrusted", "POST", `/v1/telemetry/issues/${web.own}/${verb}`, body)).status).toBe(200);
    }
    const r = await call("untrusted", "POST", `/v1/telemetry/issues/${web.issue}/resolve`, { next: true });
    expect(r.json).toMatchObject({ status: 403, title: "an untrusted thread's claim changes only the issue of its own thread" });
  });
  test("a refusal names why", async () => {
    const r = await call("reader", "POST", `/v1/telemetry/issues/${web.issue}/reopen`, {});
    expect(r.json).toMatchObject({ status: 403, code: "forbidden", title: "changing web's issues takes posting in #bugs" });
  });
});

describe("the gate's routes: a registered gate's signature only", () => {
  const GATE_ONLY = { admin: 401, poster: 401, reader: 401, outsider: 401, claim: 401, untrusted: 401, gate: 200, public_key: 401 } as const;
  cells("telemetry.ingest", (role) => call(role, "POST", "/v1/telemetry/ingest", { events: [item(web.num, event())], drops: [] }), GATE_ONLY);
  cells("telemetry.gate_config", (role) => call(role, "GET", "/v1/telemetry/gate/config"), GATE_ONLY);
  test("the gate config the gate gets is signed for (sanity)", async () => {
    expect((await gateConfig(app, gate)).status).toBe(200);
  });
});

// ---- P2 (plan telemetry-p2 "Who may do what"): one test per cell of the member columns. The gate columns (public key,
// flags_secret on capture, `/flags`, the definitions route) are tested in test/telemetry-gate-p2.test.ts.

describe("P2 reads: analytics, flags, metrics, feedback (those who may read the issues channel)", () => {
  const READ = { admin: 200, poster: 200, reader: 200, outsider: 404, claim: 200, untrusted: 200 } as const;
  const HIDDEN = { admin: 200, poster: 404, reader: 404, outsider: 404, claim: 404, untrusted: 404 } as const;
  cells("analytics.events", (role) => call(role, "GET", "/v1/telemetry/analytics/events?project=web"), READ);
  cells("analytics.dau", (role) => call(role, "GET", "/v1/telemetry/analytics/dau?project=web"), READ);
  cells("analytics.wau", (role) => call(role, "GET", "/v1/telemetry/analytics/wau?project=web"), READ);
  cells("analytics.adoption", (role) => call(role, "GET", "/v1/telemetry/analytics/adoption?project=web&event=signup"), READ);
  cells("analytics.funnel", (role) => call(role, "GET", "/v1/telemetry/analytics/funnel?project=web&steps=a,b"), READ);
  cells("analytics.events on a project with no channel", (role) => call(role, "GET", "/v1/telemetry/analytics/events?project=hidden"), HIDDEN);
  cells("analytics.wau on a project with no channel", (role) => call(role, "GET", "/v1/telemetry/analytics/wau?project=hidden"), HIDDEN);
  for (const [name, path] of [["analytics.list", "analytics/list?"], ["analytics.series", "analytics/series?event=signup&"], ["analytics.series by a property", "analytics/series?event=signup&by=prop:plan&"], ["metrics.series", "metrics/series?route=x&"]] as const) {
    cells(name, (role) => call(role, "GET", `/v1/telemetry/${path}project=web`), READ);
    cells(`${name} on a project with no channel`, (role) => call(role, "GET", `/v1/telemetry/${path}project=hidden`), HIDDEN);
  }
  cells("flags.list", (role) => call(role, "GET", "/v1/telemetry/flags?project=web"), READ);
  cells("flags.history", async (role) => {
    await telP2.flagsNew(env.ctx, ada, "web", { key: `hist-${role}`, rollout: 10 }).catch(() => {});
    return call(role, "GET", `/v1/telemetry/projects/web/flags/hist-${role}/history`);
  }, READ);
  cells("flags.eval", (role) => call(role, "POST", "/v1/telemetry/projects/web/flags-eval", { distinct_id: "u1" }), READ);
  cells("metrics.routes", (role) => call(role, "GET", "/v1/telemetry/metrics/routes?project=web"), READ);
  cells("metrics.vitals", (role) => call(role, "GET", "/v1/telemetry/metrics/vitals?project=web"), READ);
  // Mue's own project has no issues channel here: its statement digests are installation admins'.
  cells("metrics.db", (role) => call(role, "GET", "/v1/telemetry/metrics/db"), HIDDEN);
  cells("errors.feedback", (role) => call(role, "GET", "/v1/telemetry/feedback?project=web"), READ);
  cells("errors.feedback of every readable project", (role) => call(role, "GET", "/v1/telemetry/feedback"), {
    admin: 200, poster: 200, reader: 200, claim: 200, untrusted: 200, outsider: (r) => expect([r.status, r.json.feedback]).toEqual([200, []]),
  });
});

describe("P2 changes: flags (those who may also post in the issues channel)", () => {
  const CHANGE = { admin: 200, poster: 200, reader: 403, outsider: 404, claim: 200, untrusted: 403 } as const;
  const HIDDEN = { admin: 200, poster: 404, reader: 404, outsider: 404, claim: 404, untrusted: 404 } as const;
  let k = 0;
  cells("flags.new", (role) => call(role, "POST", "/v1/telemetry/projects/web/flags", { key: `f-${role}-${k++}`, rollout: 50 }), CHANGE);
  cells("flags.set", async (role) => {
    const key = `s-${role}-${k++}`;
    await telP2.flagsNew(env.ctx, ada, "web", { key, rollout: 10 });
    return call(role, "POST", `/v1/telemetry/projects/web/flags/${key}`, { rollout: 20, guard: { issue_events: 5, window_minutes: 10 } });
  }, CHANGE);
  cells("flags.new on a project with no channel", (role) => call(role, "POST", "/v1/telemetry/projects/hidden/flags", { key: `h-${role}-${k++}` }), HIDDEN);
  test("a refusal names why", async () => {
    const r = await call("reader", "POST", "/v1/telemetry/projects/web/flags", { key: "nope" });
    expect(r.json).toMatchObject({ status: 403, code: "forbidden", title: "changing web's flags takes posting in #bugs" });
  });
});

describe("P2 admin verbs: a flags_secret key", () => {
  cells("telemetry.key_new --kind flags_secret", (role) => call(role, "POST", "/v1/telemetry/projects/web/keys", { kind: "flags_secret" }), ADMIN_ONLY);
  test("shown once with a server-only .env; listed masked; never in a browser .env snippet", async () => {
    const r = await call("admin", "POST", "/v1/telemetry/projects/web/keys", { kind: "flags_secret" });
    expect(r.json.shown_once).toBe(true);
    expect(r.json.dsn).toBeUndefined();
    expect(r.json.env).toContain(`MUE_FLAGS_SECRET=${r.json.key.public_key}`);
    const listed = (await call("admin", "GET", "/v1/telemetry/projects")).json.projects.find((p: any) => p.slug === "web");
    const secretRow = listed.keys.find((x: any) => x.id === r.json.key.id);
    expect(secretRow).toMatchObject({ kind: "flags_secret", dsn: null });
    expect(JSON.stringify(listed)).not.toContain(r.json.key.public_key);
    const pub = await call("admin", "POST", "/v1/telemetry/projects/web/keys", {});
    expect(pub.json.env).toContain("POSTHOG_KEY=");
    expect(pub.json.env).not.toContain("MUE_FLAGS_SECRET");
  });
});
