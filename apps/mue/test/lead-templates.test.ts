// Lead templates and the installation's leads channel, managed by admins (ADR 0009): each change is one
// applied draft; the configuration's validation stays the rule and answers without a file path; a template in use is
// removed only when asked twice; `leads:` moves the lead threads that follow it. Then the same through every CLI verb.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import type { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { BUILTIN_LEAD } from "../src/domain/lead-default.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import * as admin from "../src/server/leads-admin.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { removeConsequence, rowActions } from "../src/web/lead-template-rows.ts";

let env: TestEnv;
let ada: Actor; // owner
let bea: Actor; // member

const PROMPT = "You lead this project. Keep it moving.";
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const file = async (path: string) => (await active(env.ctx)).files[path];
const leadThread = async (slug: string) => (await env.sql<{ id: string; channel_id: string }[]>`select id, channel_id from threads where lead_of = ${slug}`)[0]!;
const create = (slug: string, extra: Partial<Parameters<typeof content.createProject>[2]> = {}) =>
  content.createProject(env.ctx, ada, { slug, title: `Project ${slug}`, goal: `Make ${slug} better.`, lead: "claude", ...extra });

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "lead templates test");
  return (await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash)).rev;
}

/**
 * Runs `between` once, right after the `nth` query matching `when` has answered, by swapping the context's SQL client
 * while `run` runs: another write landing between what a change read and what it applies.
 */
async function interleave<T>(when: RegExp, nth: number, between: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const ctx = env.ctx as { sql: unknown };
  const real = env.ctx.sql;
  let seen = 0;
  ctx.sql = new Proxy(real, {
    apply(target, self, args) {
      const q = Reflect.apply(target, self, args);
      if (!Array.isArray(args[0]) || !when.test(args[0].join("?")) || ++seen !== nth) return q;
      return Promise.resolve(q).then(async (rows) => { await between(); return rows; });
    },
  });
  try {
    return await run();
  } finally {
    ctx.sql = real;
  }
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  await apply({
    "people/members/bea.yaml": "id: mb_ltbea\nname: Bea\nkind: human\nrole: member\nteams: [people]\n",
    "channels/leads/channel.yaml": "schema: 1\nid: ch_leads\ntitle: Leads\n",
    "channels/heads/channel.yaml": "schema: 1\nid: ch_heads\ntitle: Heads\n",
    "channels/own/channel.yaml": "schema: 1\nid: ch_own\ntitle: A project's own lead channel\n",
    "channels/a1/channel.yaml": "schema: 1\nid: ch_a1\ntitle: A1\nprocess:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../ab/out }]\n",
    "channels/b1/channel.yaml": "schema: 1\nid: ch_b1\ntitle: B1\nprocess:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../ab/out }]\n",
    "channels/ab/channel.yaml": "schema: 1\nid: ch_ab\ntitle: AB\nprocess:\n  experiment:\n    salt: v1\n    arms:\n      - { id: a, channel: ../a1, weight: 1 }\n      - { id: b, channel: ../b1, weight: 1 }\n    out: { to: ../heads }\n",
    "ops/installation.yaml": `# The installation.\n${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads # where lead threads live\n`,
    "policies/leads/default.md": `---\ntitle: Default lead\ndescription: Leads the project.\n---\n${PROMPT}\n`,
  });
  bea = { memberId: (await active(env.ctx)).byHandle.get("bea")!, sessionKind: "cli" };
});

afterAll(async () => {
  await env?.close();
});

describe("lead templates (admins)", () => {
  test("an admin adds one: one applied draft, front matter then the prompt", async () => {
    const r = await admin.createLeadTemplate(env.ctx, ada, "technical", { title: "Technical lead", description: "Leads technical work.", prompt: `${PROMPT}\n\nShip it.\n`, model: "opus", effort: "high" });
    expect(r).toEqual({ name: "technical", rev: (await active(env.ctx)).rev });
    expect(await file("policies/leads/technical.md")).toBe(`---\ntitle: Technical lead\ndescription: Leads technical work.\nmodel: opus\neffort: high\n---\n${PROMPT}\n\nShip it.\n`);
    const [d] = await env.sql<{ title: string; status: string }[]>`select title, status from config_drafts where applied_rev = ${r.rev}`;
    expect(d).toEqual({ title: "New lead template technical", status: "applied" });
    const listed = (await content.leadTemplates(env.ctx, ada)).templates.find((t) => t.name === "technical");
    expect(listed).toEqual({ name: "technical", title: "Technical lead", description: "Leads technical work.", model: "opus", effort: "high", prompt: `${PROMPT}\n\nShip it.`, used_by: [], run: null });
  });

  test("members and untrusted claims are refused by role; the name, the fields and the configuration's rules hold", async () => {
    const fields = { title: "T", description: "D.", prompt: PROMPT };
    for (const who of [bea, { ...ada, untrusted: true }]) {
      const e = await fails(admin.createLeadTemplate(env.ctx, who, "nope", fields));
      expect([e.status, e.message]).toEqual([403, "admins manage lead templates"]);
      expect((await fails(admin.editLeadTemplate(env.ctx, who, "default", { title: "X" }))).status).toBe(403);
      expect((await fails(admin.removeLeadTemplate(env.ctx, who, "default", true))).status).toBe(403);
    }
    expect((await content.leadTemplates(env.ctx, bea)).can_manage).toBe(false);
    expect((await content.leadTemplates(env.ctx, ada)).can_manage).toBe(true);
    expect((await fails(admin.createLeadTemplate(env.ctx, ada, "Bad Name", fields))).code).toBe("bad_template");
    expect((await fails(admin.createLeadTemplate(env.ctx, ada, "x", { ...fields, prompt: " " }))).extra.missing).toEqual(["prompt"]);
    expect((await fails(admin.createLeadTemplate(env.ctx, ada, "default", fields))).code).toBe("template_exists");
    // The configuration's own rule (compileLeadTemplates), as a 422 with its message and no path.
    const e = await fails(admin.createLeadTemplate(env.ctx, ada, "two", { ...fields, description: "One.\nTwo." }));
    expect([e.status, e.code, e.message, e.extra.invalid]).toEqual([422, "bad_template", "description is one line", undefined]);
    expect(await file("policies/leads/two.md")).toBeUndefined();
  });

  test("an edit changes only what it is given, keeps the front matter's comments, clears run settings with null", async () => {
    await apply({ "policies/leads/ops.md": `---\n# Owned by the platform team.\ntitle: Ops lead\ndescription: Runs ops.\nmodel: sonnet # cheap\neffort: low\n---\n${PROMPT}\n` });
    await admin.editLeadTemplate(env.ctx, ada, "ops", { description: "Keeps the lights on.", model: null });
    expect(await file("policies/leads/ops.md")).toBe(`---\n# Owned by the platform team.\ntitle: Ops lead\ndescription: Keeps the lights on.\neffort: low\n---\n${PROMPT}\n`);
    await admin.editLeadTemplate(env.ctx, ada, "ops", { prompt: "New prompt.", effort: "high" });
    expect(await file("policies/leads/ops.md")).toBe("---\n# Owned by the platform team.\ntitle: Ops lead\ndescription: Keeps the lights on.\neffort: high\n---\nNew prompt.\n");
    // Nothing changed: no draft, the current revision.
    const rev = (await active(env.ctx)).rev;
    expect(await admin.editLeadTemplate(env.ctx, ada, "ops", { title: "Ops lead" })).toEqual({ name: "ops", rev });
    expect((await fails(admin.editLeadTemplate(env.ctx, ada, "ops", { title: "" }))).code).toBe("missing_field");
    expect((await fails(admin.editLeadTemplate(env.ctx, ada, "ghost", { title: "X" }))).code).toBe("not_found");
  });

  test("a template in use lists its projects, a project without lead_template: counting for default; removing needs force", async () => {
    await create("uses-tech", { template: "technical" });
    await create("uses-default");
    const listed = (await content.leadTemplates(env.ctx, ada)).templates;
    expect(listed.find((t) => t.name === "technical")!.used_by).toEqual(["uses-tech"]);
    expect(listed.find((t) => t.name === "default")!.used_by).toEqual(["uses-default"]);
    const e = await fails(admin.removeLeadTemplate(env.ctx, ada, "default"));
    expect([e.status, e.code, e.extra["projects"]]).toEqual([409, "template_in_use", ["uses-default"]]);
    expect(await file("policies/leads/default.md")).toBeDefined();
    const r = await admin.removeLeadTemplate(env.ctx, ada, "technical", true);
    expect(r.projects).toEqual(["uses-tech"]);
    expect(await file("policies/leads/technical.md")).toBeUndefined();
    expect((await content.getProject(env.ctx, ada, "uses-tech")).lead_template).toMatchObject({ name: "technical", missing: true });
    expect((await admin.removeLeadTemplate(env.ctx, ada, "ops")).projects).toEqual([]);
    expect((await fails(admin.removeLeadTemplate(env.ctx, ada, "ops"))).code).toBe("not_found");
  });

  test("a member's used_by lists only the projects they may read; an admin's lists all", async () => {
    await admin.createLeadTemplate(env.ctx, ada, "veiled", { title: "Veiled lead", description: "Leads a hidden project.", prompt: PROMPT });
    await create("veiled-open", { template: "veiled" });
    await create("veiled-secret", { template: "veiled" });
    const snap = await active(env.ctx);
    await apply({ "taxonomy/tags.yaml": `${snap.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/veiled-secret/": { grants: { read: [member:ada] } }\n` });
    const usedBy = async (who: Actor) => (await content.leadTemplates(env.ctx, who)).templates.find((t) => t.name === "veiled")!.used_by;
    expect(await usedBy(ada)).toEqual(["veiled-open", "veiled-secret"]);
    expect(await usedBy(bea)).toEqual(["veiled-open"]);
  });
});

describe("the installation's leads channel (admins)", () => {
  test("set: one applied draft keeping the file's other keys and comments; default-following lead threads move", async () => {
    await create("follows");
    await create("owns", { lead_channel: "own" });
    expect((await leadThread("follows")).channel_id).toBe("ch_leads");
    const before = (await file("ops/installation.yaml"))!;
    const r = await admin.setLeadsChannel(env.ctx, ada, "#heads");
    expect(r.leads).toBe("heads");
    expect(await file("ops/installation.yaml")).toBe(before.replace("leads: leads # where lead threads live", "leads: heads # where lead threads live"));
    expect((await leadThread("follows")).channel_id).toBe("ch_heads");
    expect((await leadThread("owns")).channel_id).toBe("ch_own");
    const moved = await env.sql<{ n: number }[]>`select count(*)::int n from events where kind = 'lead.moved' and thread_id = ${(await leadThread("follows")).id}`;
    expect(moved[0]!.n).toBe(1);
    expect((await content.leadTemplates(env.ctx, ada)).leads).toBe("heads");
  });

  test("an unknown channel or an experiment router is refused with the configuration's message; members are refused by role", async () => {
    const unknown = await fails(admin.setLeadsChannel(env.ctx, ada, "nowhere"));
    expect([unknown.status, unknown.code, unknown.message]).toEqual([422, "bad_leads_channel", "unknown leads channel 'nowhere'"]);
    expect((await fails(admin.setLeadsChannel(env.ctx, ada, "ab"))).message).toMatch(/is an experiment router/);
    const e = await fails(admin.setLeadsChannel(env.ctx, bea, "leads"));
    expect([e.status, e.message]).toEqual([403, "admins set the leads channel"]);
  });

  test("clear: leads: leaves the file, the rest stays; lead threads stay where they are", async () => {
    const before = (await file("ops/installation.yaml"))!;
    expect((await admin.setLeadsChannel(env.ctx, ada, null)).leads).toBeNull();
    const after = (await file("ops/installation.yaml"))!;
    expect(after).not.toMatch(/^leads:/m);
    expect(after).toContain("# The installation.");
    expect(after.split("\n").length).toBe(before.split("\n").length - 1);
    expect((await leadThread("follows")).channel_id).toBe("ch_heads");
    expect((await content.leadTemplates(env.ctx, ada)).leads).toBeNull();
    // Clearing again changes nothing.
    expect(await admin.setLeadsChannel(env.ctx, ada, null)).toEqual({ leads: null, rev: (await active(env.ctx)).rev });
    await admin.setLeadsChannel(env.ctx, ada, "heads");
  });
});

describe("the CLI", () => {
  let server: ReturnType<typeof Bun.serve>;
  let dir: string;
  let tokens: Record<string, string>;
  const mue = async (as: "ada" | "bea", ...args: string[]) => {
    const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
      env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: tokens[as]! },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, exit };
  };
  beforeAll(async () => {
    const app = buildApp(env.ctx);
    server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    dir = (await Bun.$`mktemp -d`.text()).trim();
    tokens = { ada: await createSession(env.ctx, ada.memberId, "cli"), bea: await createSession(env.ctx, bea.memberId, "cli") };
    await Bun.write(`${dir}/prompt.md`, "You lead security work.\nEscalate criticals.\n");
  });
  afterAll(async () => {
    server?.stop(true);
    if (dir) await Bun.$`rm -rf ${dir}`;
  });

  test("lead-template-new, -edit and lead-templates", async () => {
    const made = await mue("ada", "lead-template-new", "security", "--title", "Security lead", "--description", "Leads security work.", "--prompt", `@${dir}/prompt.md`, "--model", "opus");
    expect(made.exit).toBe(0);
    expect(made.out).toMatch(/^lead template security created \(\w+\)\n$/);
    expect(await file("policies/leads/security.md")).toBe("---\ntitle: Security lead\ndescription: Leads security work.\nmodel: opus\n---\nYou lead security work.\nEscalate criticals.\n");
    const edited = await mue("ada", "lead-template-edit", "security", "--description", "Leads the security programme.", "--no-model", "--effort", "high");
    expect(edited.exit).toBe(0);
    expect(await file("policies/leads/security.md")).toBe("---\ntitle: Security lead\ndescription: Leads the security programme.\neffort: high\n---\nYou lead security work.\nEscalate criticals.\n");
    expect((await mue("ada", "lead-template-edit", "security")).exit).toBe(2);
    const bad = await mue("ada", "lead-template-new", "multi", "--title", "M", "--description", "One.\nTwo.", "--prompt", "x");
    expect([bad.exit, bad.err]).toEqual([3, "bad_template: description is one line\n"]);
    const gallery = (await mue("ada", "lead-templates")).out;
    expect(gallery).toContain("security       Security lead  run: high\n  Leads the security programme.");
    expect(gallery).toContain("default        Default lead\n  Leads the project.\n  used by: follows, owns, uses-default");
  });

  test("lead-template-remove: in use refused, listing the projects, then forced with --yes", async () => {
    await create("cli-sec", { template: "security" });
    const refused = await mue("ada", "lead-template-remove", "security");
    expect(refused.exit).toBe(4);
    expect(refused.err).toContain("template_in_use: lead template security is used by 1 project: cli-sec\n");
    expect(refused.err).toContain("try: mue lead-template-remove security --yes");
    expect(await file("policies/leads/security.md")).toBeDefined();
    const forced = await mue("ada", "lead-template-remove", "security", "--yes");
    expect(forced.exit).toBe(0);
    expect(forced.out).toMatch(/^lead template security removed \(\w+\); now missing for cli-sec\n$/);
    expect(await file("policies/leads/security.md")).toBeUndefined();
    expect((await mue("ada", "project", "cli-sec")).out).toContain("template: security (missing from the configuration)");
  });

  test("a member is refused every admin verb, by role", async () => {
    for (const args of [
      ["lead-template-new", "x", "--title", "X", "--description", "X.", "--prompt", "x"],
      ["lead-template-edit", "default", "--title", "X"],
      ["lead-template-remove", "default", "--yes"],
      ["leads-channel", "leads"],
    ]) {
      const r = await mue("bea", ...args);
      expect(r.exit).toBe(5);
      expect(r.err).toMatch(/^forbidden: admins (manage lead templates|set the leads channel)\n$/);
    }
    expect(await file("policies/leads/default.md")).toBeDefined();
  });

  test("leads-channel sets and clears leads:, moving the lead threads that follow it", async () => {
    expect((await leadThread("follows")).channel_id).toBe("ch_heads");
    const set = await mue("ada", "leads-channel", "leads");
    expect(set.out).toMatch(/^leads channel: leads \(\w+\)\n$/);
    expect((await leadThread("follows")).channel_id).toBe("ch_leads");
    expect((await mue("ada", "lead-templates")).out.startsWith("leads channel: leads\n")).toBe(true);
    const cleared = await mue("ada", "leads-channel", "--none");
    expect(cleared.out).toMatch(/^leads channel: \(none\) \(\w+\)\n$/);
    expect(await file("ops/installation.yaml")).not.toMatch(/^leads:/m);
    expect((await mue("ada", "lead-templates")).out.startsWith("leads channel: (none; an admin sets it: mue leads-channel <channel>)\n")).toBe(true);
    expect((await leadThread("follows")).channel_id).toBe("ch_leads");
    expect((await mue("ada", "leads-channel")).exit).toBe(2);
    expect((await mue("ada", "leads-channel", "x", "--none")).exit).toBe(2);
    const router = await mue("ada", "leads-channel", "ab");
    expect([router.exit, router.err]).toEqual([3, "bad_leads_channel: leads 'ab' is an experiment router: name an ordinary channel\n"]);
  });

  test("PUT /v1/leads-channel needs channel: missing, misspelt, malformed or non-text is a 422 changing nothing; null clears", async () => {
    await mue("ada", "leads-channel", "leads");
    const put = (body: string) => fetch(new URL("/v1/leads-channel", server.url), { method: "PUT", headers: { authorization: `Bearer ${tokens["ada"]}`, "content-type": "application/json" }, body });
    const rev = (await active(env.ctx)).rev;
    for (const body of ["{}", '{"leads":"ops"}', "not json", '{"channel":5}', '{"channel":["leads"]}']) {
      const r = await put(body);
      expect([body, r.status, ((await r.json()) as { code: string }).code]).toEqual([body, 422, "bad_field"]);
      expect((await active(env.ctx)).rev).toBe(rev);
      expect((await content.leadTemplates(env.ctx, ada)).leads).toBe("leads");
    }
    const cleared = await put('{"channel":null}');
    expect(cleared.status).toBe(200);
    expect((await content.leadTemplates(env.ctx, ada)).leads).toBeNull();
    expect((await put('{"channel":"heads"}')).status).toBe(200);
    expect((await content.leadTemplates(env.ctx, ada)).leads).toBe("heads");
  });

  const send = (method: string, path: string, body: string) =>
    fetch(new URL(path, server.url), { method, headers: { authorization: `Bearer ${tokens["ada"]}`, "content-type": "application/json" }, body });

  test("lead-template fields over HTTP: text sets, null clears only model and effort, anything else is a 422 changing nothing", async () => {
    const before = await file("policies/leads/default.md");
    const rev = (await active(env.ctx)).rev;
    for (const body of ['{"title":null}', '{"description":{"a":1}}', '{"prompt":["x"]}', '{"model":5}', '{"effort":true}']) {
      const r = await send("PATCH", "/v1/lead-templates/default", body);
      expect([body, r.status, ((await r.json()) as { code: string }).code]).toEqual([body, 422, "bad_field"]);
      expect((await active(env.ctx)).rev).toBe(rev);
      expect(await file("policies/leads/default.md")).toBe(before);
    }
    const made = '"name":"typed","description":"D.","prompt":"p"';
    for (const extra of ['"title":"T","model":5', '"title":"T","effort":["high"]', '"title":7']) {
      const r = await send("POST", "/v1/lead-templates", `{${made},${extra}}`);
      expect([extra, r.status, ((await r.json()) as { code: string }).code]).toEqual([extra, 422, "bad_field"]);
      expect(await file("policies/leads/typed.md")).toBeUndefined();
    }
    expect((await send("POST", "/v1/lead-templates", `{${made},"title":"T","model":null,"effort":"high"}`)).status).toBe(200);
    expect(await file("policies/leads/typed.md")).toBe("---\ntitle: T\ndescription: D.\neffort: high\n---\np\n");
  });

  test("a body that is not a JSON object reads as empty: the route's own 422, never a 500", async () => {
    for (const body of ["null", "[]", "5", '"leads"']) {
      const r = await send("PUT", "/v1/leads-channel", body);
      expect([body, r.status, ((await r.json()) as { code: string }).code]).toEqual([body, 422, "bad_field"]);
      const l = await send("POST", "/v1/learnings", body);
      expect([body, l.status, ((await l.json()) as { code: string }).code]).toEqual([body, 422, "missing_field"]);
    }
  });

  test("the built-in default, with no override: an edit writes the override (HTTP and CLI); removing the built-in is refused", async () => {
    const theirs = (await file("policies/leads/default.md"))!;
    await apply({ "policies/leads/default.md": null });
    const listedDefault = async () => (await content.leadTemplates(env.ctx, ada)).templates.find((t) => t.name === "default")!;
    expect(await listedDefault()).toMatchObject({ builtin: true, title: BUILTIN_LEAD.title });
    // The built-in as it is: nothing to write.
    const rev = (await active(env.ctx)).rev;
    expect(await admin.editLeadTemplate(env.ctx, ada, "default", { title: BUILTIN_LEAD.title })).toEqual({ name: "default", rev });
    expect(await file("policies/leads/default.md")).toBeUndefined();
    // Removing the built-in is refused by name, saying what to do instead, through the API and the CLI.
    const e = await fails(admin.removeLeadTemplate(env.ctx, ada, "default", true));
    expect([e.status, e.code, e.extra["try"]]).toEqual([409, "template_builtin", "mue lead-template-edit default"]);
    const cliRemove = await mue("ada", "lead-template-remove", "default", "--yes");
    expect(cliRemove.exit).toBe(4);
    expect(cliRemove.err).toContain("template_builtin: lead template default is the built-in one and cannot be removed");
    expect((await active(env.ctx)).rev).toBe(rev);
    // The UI's Customise → Save: 200, and the override holds the built-in plus the change.
    const r = await send("PATCH", "/v1/lead-templates/default", '{"title":"Our lead","effort":"high"}');
    expect(r.status).toBe(200);
    expect(await file("policies/leads/default.md")).toBeDefined();
    expect((await active(env.ctx)).leadTemplates.get("default")).toEqual({ name: "default", title: "Our lead", description: BUILTIN_LEAD.description, effort: "high", body: BUILTIN_LEAD.body.trim() });
    const listed = await listedDefault();
    expect([listed.builtin, listed.title, listed.effort]).toEqual([undefined, "Our lead", "high"]);
    // The override is an ordinary template: removing it hands its projects back to the built-in.
    expect((await admin.removeLeadTemplate(env.ctx, ada, "default", true)).projects.length).toBeGreaterThan(0);
    expect(await listedDefault()).toMatchObject({ builtin: true, title: BUILTIN_LEAD.title });
    // The CLI edits the built-in the same way.
    const edited = await mue("ada", "lead-template-edit", "default", "--description", "Ours.");
    expect([edited.exit, edited.err]).toEqual([0, ""]);
    expect((await active(env.ctx)).leadTemplates.get("default")).toMatchObject({ title: BUILTIN_LEAD.title, description: "Ours.", body: BUILTIN_LEAD.body.trim() });
    await apply({ "policies/leads/default.md": theirs });
  });
});

describe("the lead-template list's row actions (UI)", () => {
  test("the built-in default is customised, never removed; every other template, and default's override, is edited and removable", () => {
    expect(rowActions({ builtin: true })).toEqual({ edit: "Customise", remove: false });
    expect(rowActions({})).toEqual({ edit: "Edit", remove: true });
  });

  test("a removal's warning: default's override hands its projects back to the built-in; any other leaves them missing a template", () => {
    expect(removeConsequence({ name: "default" }, ["a", "b"])).toBe("These 2 projects use it and will go back to the built-in default lead: a, b.");
    expect(removeConsequence({ name: "security" }, ["a"])).toBe("This project uses it and will show its template as missing: a.");
    expect(removeConsequence({ name: "security" }, [])).toBe("");
  });
});

describe("a change committed between what an admin's change read and its draft", () => {
  const read = /^\s*select revision_id, reroutes from config_active\s*$/;
  const usage = /from projects where repo = 'workspace' and not paused/;

  test("create: another template made meanwhile under that name stays; 409 template_exists", async () => {
    const theirs = `---\ntitle: Theirs\ndescription: Made first.\n---\n${PROMPT}\n`;
    const e = await fails(interleave(read, 1, () => apply({ "policies/leads/race.md": theirs }),
      () => admin.createLeadTemplate(env.ctx, ada, "race", { title: "Mine", description: "Made second.", prompt: PROMPT })));
    expect([e.status, e.code]).toEqual([409, "template_exists"]);
    expect(await file("policies/leads/race.md")).toBe(theirs);
  });

  test("edit: a title-only change does not revert a description changed meanwhile; 409 draft_conflict", async () => {
    await apply({ "policies/leads/racy.md": `---\ntitle: Racy\ndescription: Before.\n---\n${PROMPT}\n` });
    const theirs = `---\ntitle: Racy\ndescription: Changed meanwhile.\n---\n${PROMPT}\n`;
    const e = await fails(interleave(read, 1, () => apply({ "policies/leads/racy.md": theirs }),
      () => admin.editLeadTemplate(env.ctx, ada, "racy", { title: "Racier" })));
    expect([e.status, e.code]).toEqual([409, "draft_conflict"]);
    expect(await file("policies/leads/racy.md")).toBe(theirs);
    // From the current configuration it applies, on top of their change.
    await admin.editLeadTemplate(env.ctx, ada, "racy", { title: "Racier" });
    expect(await file("policies/leads/racy.md")).toBe(`---\ntitle: Racier\ndescription: Changed meanwhile.\n---\n${PROMPT}\n`);
  });

  test("leads channel: an installation.yaml edit made meanwhile stays; 409 draft_conflict", async () => {
    const theirs = `${(await file("ops/installation.yaml"))!.trimEnd()}\n# Edited meanwhile.\n`;
    const e = await fails(interleave(read, 1, () => apply({ "ops/installation.yaml": theirs }),
      () => admin.setLeadsChannel(env.ctx, ada, "leads")));
    expect([e.status, e.code]).toEqual([409, "draft_conflict"]);
    expect(await file("ops/installation.yaml")).toBe(theirs);
  });

  test("an unforced remove and a project started from the template meanwhile: never both", async () => {
    await apply({ "policies/leads/contested.md": `---\ntitle: Contested\ndescription: Raced for.\n---\n${PROMPT}\n` });
    let started!: Promise<"created" | Problem>;
    const removed = await interleave(usage, 1, async () => {
      started = create("contested-use", { template: "contested", lead_channel: "own" }).then(() => "created" as const, (e: Problem) => e);
      // Long enough for the project to commit unless something orders it after the removal.
      await Promise.race([started, Bun.sleep(1000)]);
    }, () => admin.removeLeadTemplate(env.ctx, ada, "contested").then(() => "removed" as const, (e: Problem) => e));
    const made = await started;
    // The removal went ahead, so the project, ordered after it, is refused: its template is missing.
    expect(removed).toBe("removed");
    expect(made).not.toBe("created");
    expect([(made as Problem).code, (made as Problem).message]).toEqual(["plan_invalid", "projects/contested-use/project.yaml: lead template 'contested' does not exist (policies/leads/contested.md in the configuration)"]);
  });
});
