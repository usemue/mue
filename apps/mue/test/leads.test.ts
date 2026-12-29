// Project leads (ADR 0009): lead templates, the goal-and-lead project, project-new, the one lead thread per
// project kept out of queues and counts, and `mue lead` with its access: the lead thread's channel's (I1).
// A project's own lead channel (`lead_channel:`), shared by several projects, checked when project.yaml is written.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parse as parseYaml } from "yaml";
import type { Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { seedFiles } from "../src/server/seed.ts";
import { tagThread } from "../src/server/tags.ts";
import { channelThreads, listChannels, queue, search, threadDetail, threadsByRef } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let bea: Actor;
let dan: Actor; // reads every project, not the leads channel

const TEMPLATE = (title: string, extra = "") => `---\ntitle: ${title}\ndescription: Leads ${title.toLowerCase()} work.\n${extra}---\nYou lead this project. Unblock what is stuck; escalate design flaws to the parent lead.\n`;

async function apply(files: Record<string, string | null>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "leads test");
  return (await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash)).rev;
}
const head = async () => (await content.workspace(env.ctx)).head();
const code = (e: unknown) => (e as Problem).code;
const fails = (p: Promise<unknown>) => p.then(() => { throw new Error("expected a refusal"); }, (e) => e as Problem);
const leadThreads = async (slug: string) => env.sql<{ id: string; state: string; channel_id: string }[]>`select id, state, channel_id from threads where lead_of = ${slug}`;
const create = (slug: string, extra: Partial<Parameters<typeof content.createProject>[2]> = {}, actor = ada) =>
  content.createProject(env.ctx, actor, { slug, title: `Project ${slug}`, goal: `Make ${slug} better.\nDone when it is.`, lead: "claude", ...extra });

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const snap0 = await active(env.ctx);
  await apply({
    "people/members/bea.yaml": "id: mb_ldbea\nname: Bea\nkind: human\nrole: member\nteams: [people]\n",
    "people/members/dan.yaml": "id: mb_lddan\nname: Dan\nkind: human\nrole: member\n",
    "channels/leads/channel.yaml": "schema: 1\nid: ch_leads\ntitle: Leads\naccess:\n  grants:\n    read: [team:people, kind:agent]\n",
    "channels/lw/channel.yaml": "schema: 1\nid: ch_lw\ntitle: Lead work\nprocess:\n  exits:\n    done:\n      kind: settle\n",
    "ops/installation.yaml": `${snap0.files["ops/installation.yaml"]!.trimEnd()}\nleads: leads\n`,
    // A department's lead channels: bea and claude post in them; dan reads mkt/other only; mkt/ab is a router.
    "channels/mkt/channel.yaml": "schema: 1\nid: ch_mkt\ntitle: Marketing\n",
    "channels/mkt/leads/channel.yaml": "schema: 1\nid: ch_mktleads\ntitle: Marketing leads\naccess:\n  grants:\n    read: [member:bea, member:claude]\n    post: [member:bea, member:claude]\n",
    "channels/mkt/other/channel.yaml": "schema: 1\nid: ch_mktother\ntitle: Marketing other\naccess:\n  grants:\n    read: [role:member, kind:agent]\n    post: [member:bea, member:claude]\n",
    "channels/mkt/a1/channel.yaml": "schema: 1\nid: ch_mkta1\ntitle: A1\nprocess:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../ab/out }]\n",
    "channels/mkt/b1/channel.yaml": "schema: 1\nid: ch_mktb1\ntitle: B1\nprocess:\n  exits:\n    done:\n      kind: settle\n      create: [{ id: out, channel: ../ab/out }]\n",
    "channels/mkt/ab/channel.yaml": "schema: 1\nid: ch_mktab\ntitle: AB\nprocess:\n  experiment:\n    salt: v1\n    arms:\n      - { id: a, channel: ../a1, weight: 1 }\n      - { id: b, channel: ../b1, weight: 1 }\n    out: { to: ../../lw }\n",
    "policies/leads/default.md": TEMPLATE("Default lead"),
    "policies/leads/security.md": TEMPLATE("Security lead", "model: opus\neffort: high\n"),
    "taxonomy/tags.yaml": `${snap0.files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/secret/": { grants: { read: [member:ada] } }\n  "workspace:projects/locked/": { grants: { edit: [member:ada] } }\n`,
  });
  bea = { memberId: (await active(env.ctx)).byHandle.get("bea")!, sessionKind: "cli" };
  dan = { memberId: (await active(env.ctx)).byHandle.get("dan")!, sessionKind: "cli" };
});
afterAll(() => env.close());

describe("lead templates", () => {
  test("policies/leads/<name>.md compiles to a template; its shape is checked", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const snap = compile("cf_x", { ...files, "policies/leads/security.md": TEMPLATE("Security lead", "model: opus\neffort: high\n") });
    expect(snap.leadTemplates.get("security")).toEqual({
      name: "security", title: "Security lead", description: "Leads security lead work.", model: "opus", effort: "high",
      body: "You lead this project. Unblock what is stuck; escalate design flaws to the parent lead.",
    });
    const bad = (path: string, text: string) => () => compile("cf_x", { ...files, [path]: text });
    expect(bad("policies/leads/sec.md", "---\ntitle: Sec\n---\nBody\n")).toThrow(/description/);
    expect(bad("policies/leads/sec.md", "---\ntitle: Sec\ndescription: |\n  one\n  two\n---\nBody\n")).toThrow(/description is one line/);
    expect(bad("policies/leads/sec.md", "---\ntitle: Sec\ndescription: One line.\n---\n\n")).toThrow(/must not be empty/);
    expect(bad("policies/leads/sec.md", "Just a prompt, no front matter.\n")).toThrow(/starts with front matter/);
    expect(bad("policies/leads/sec.md", "---\ntitle: Sec\ndescription: One.\ncolour: red\n---\nBody\n")).toThrow(/colour/);
    expect(bad("policies/leads/Bad_Name.md", TEMPLATE("Bad"))).toThrow(/policies\/leads\/<name>\.md/);
  });

  test("leads: in ops/installation.yaml names an ordinary channel", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const inst = `${files["ops/installation.yaml"]!.replace(/^leads: .*\n?/m, "").trimEnd()}\n`; // the seed names leads
    expect(compile("cf_x", { ...files, "ops/installation.yaml": `${inst}leads: general\n` }).installation.leads).toBe("general");
    expect(() => compile("cf_x", { ...files, "ops/installation.yaml": `${inst}leads: nowhere\n` })).toThrow(/unknown leads channel 'nowhere'/);
  });
});

describe("a project is a goal and a lead", () => {
  test("a project without tasks.yaml or a channel is valid", async () => {
    await content.writeDoc(env.ctx, ada, { path: "projects/bare/project.yaml", text: "title: Bare\ngoal: Just a goal.\n" });
    const p = await content.getProject(env.ctx, ada, "bare");
    expect(p).toMatchObject({ slug: "bare", goal: "Just a goal.", lead: null, lead_thread: null, channel_path: null, tasks: [], next: "exhausted" });
    expect(p.start.allowed).toBe(false);
    expect((await content.listProjects(env.ctx, ada)).find((x) => x.slug === "bare")).toMatchObject({ goal: "Just a goal.", lead: null });
  });

  test("project-new writes project.yaml and makes its lead thread, opening with the goal and the template title", async () => {
    const p = await create("sec", { template: "security" });
    expect(p).toMatchObject({
      slug: "sec", title: "Project sec", goal: "Make sec better.\nDone when it is.\n", lead: "claude", parent: null,
      lead_template: { name: "security", title: "Security lead", missing: false }, lead_run: { model: "opus", effort: "high" },
    });
    const file = await content.readDoc(env.ctx, ada, "projects/sec/project.yaml");
    expect(parseYaml(file.text)).toEqual({ title: "Project sec", goal: "Make sec better.\nDone when it is.\n", lead: "claude", lead_template: "security" });
    const [lt] = await leadThreads("sec");
    expect(lt).toMatchObject({ id: p.lead_thread, state: "lead", channel_id: "ch_leads" });
    const d = await threadDetail(env.ctx, ada, lt!.id);
    expect(d.thread).toMatchObject({ title: "Lead: Project sec", state: "lead", lead_of: "sec" });
    expect(d.messages[0]!.body).toContain("Make sec better.");
    expect(d.messages[0]!.body).toContain("**Security lead**");
    expect(d.projects).toEqual([]);
    // Only replying (and, for its owner, renaming) is offered on a lead thread.
    expect(Object.entries(d.can).filter(([, v]) => v).map(([k]) => k)).toEqual(["reply", "rename"]);
  });

  test("project-new refuses an existing slug, an unknown lead or template, a bad parent, and a writer without edit", async () => {
    await create("base");
    expect(code(await fails(create("base")))).toBe("project_exists");
    expect((await fails(create("x1", { lead: "nobody" }))).message).toMatch(/lead 'nobody' is not a member/);
    expect((await fails(create("x2", { template: "wizard" }))).message).toMatch(/lead template 'wizard' does not exist/);
    expect((await fails(create("x3", { parent: "nowhere" }))).message).toMatch(/parent 'nowhere' is not a project/);
    expect((await fails(create("x4", { parent: "x4" }))).message).toMatch(/cannot be its own parent/);
    expect(code(await fails(create("x5", { goal: " " })))).toBe("missing_field");
    expect(code(await fails(create("locked", {}, bea)))).toBe("forbidden");
    expect((await leadThreads("x1")).length).toBe(0);
  });

  test("parents form no cycle", async () => {
    await create("meta");
    await create("child", { parent: "meta" });
    expect((await content.getProject(env.ctx, ada, "child")).parent).toBe("meta");
    const e = await fails(content.writeDoc(env.ctx, ada, { path: "projects/meta/project.yaml", text: "title: Meta\nlead: claude\nparent: child\n", base_rev: await head() }));
    expect(code(e)).toBe("plan_invalid");
    expect(e.message).toMatch(/makes a cycle \(meta → child → meta\)/);
  });

  test("several parents (ADR 0025): a list round-trips, each parent lists the child, a cycle through any parent is refused", async () => {
    await create("dept-a");
    await create("dept-b");
    const p = await create("two-up", { parent: ["dept-a", "dept-b"] });
    expect(p).toMatchObject({ parent: "dept-a", parents: ["dept-a", "dept-b"] });
    const yaml = async () => parseYaml((await content.readDoc(env.ctx, ada, "projects/two-up/project.yaml")).text);
    expect((await yaml()).parent).toEqual(["dept-a", "dept-b"]);
    for (const s of ["dept-a", "dept-b"]) expect((await content.getProject(env.ctx, ada, s)).children.map((c) => c.slug)).toEqual(["two-up"]);
    // Through the second parent: dept-b under two-up comes back to dept-b.
    const e = await fails(content.editProject(env.ctx, ada, "dept-b", { set: { parent: "two-up" } }));
    expect([e.code, e.extra["reason"]]).toEqual(["plan_invalid", "parent_cycle"]);
    expect(e.message).toMatch(/makes a cycle \(dept-b → two-up → dept-b\)/);
    expect((await fails(content.editProject(env.ctx, ada, "two-up", { set: { parent: ["dept-a", "dept-a"] } }))).extra["reason"]).toBe("parent_twice");
    expect((await fails(content.editProject(env.ctx, ada, "two-up", { set: { parent: ["dept-a", "nowhere"] } }))).message).toMatch(/parent 'nowhere' is not a project/);
    // A list of one is written as one slug.
    expect((await content.editProject(env.ctx, ada, "two-up", { set: { parent: ["dept-b"] } })).parents).toEqual(["dept-b"]);
    expect((await yaml()).parent).toBe("dept-b");
    expect((await content.getProject(env.ctx, ada, "dept-a")).children).toEqual([]);
  });

  test("exactly one lead thread per project, kept when the lead changes, goes and comes back", async () => {
    const p = await create("one");
    for (const text of ["title: One\nlead: codex\n", "title: One\n", "title: One\nlead: claude\nlead_template: security\n"]) {
      await content.writeDoc(env.ctx, ada, { path: "projects/one/project.yaml", text, base_rev: await head() });
      expect((await leadThreads("one")).map((t) => t.id)).toEqual([p.lead_thread!]);
    }
    expect(await content.getProject(env.ctx, ada, "one")).toMatchObject({ lead: "claude", lead_thread: p.lead_thread });
    // The database holds the rule too: a second lead thread for the project is refused.
    const other = await w.postRoot(env.ctx, ada, "lw", { title: "Not a lead", body: "" });
    const dupe = await env.sql`update threads set state = 'lead', lead_of = 'one' where id = ${other.id}`.then(() => null, (e: Error) => e);
    expect(String(dupe)).toMatch(/threads_lead_of/);
  });
});

describe("the lead thread is not work", () => {
  test("it stays out of queues, open lists and channel counts", async () => {
    const { lead_thread } = await content.getProject(env.ctx, ada, "sec");
    expect((await queue(env.ctx, ada)).ready.map((t) => t.id)).not.toContain(lead_thread);
    expect((await channelThreads(env.ctx, ada, "leads", { state: "open" })).threads).toEqual([]);
    const leads = (await listChannels(env.ctx, ada) as { path: string; counts?: Record<string, number> }[]).find((c) => c.path === "leads");
    expect(Object.values(leads?.counts ?? {}).reduce((a, b) => a + b, 0)).toBe(0);
    // It is listed (not as open work) to whoever may read its project.
    expect((await channelThreads(env.ctx, ada, "leads", {})).threads.map((t) => t.id)).toContain(lead_thread!);
  });

  test("no verb, run, claim, tag or after-dependency moves it", async () => {
    const id = (await content.getProject(env.ctx, ada, "sec")).lead_thread!;
    for (const verb of ["cancel", "fail", "priority", "ready", "reopen"] as const) expect(code(await fails(w.threadVerb(env.ctx, ada, id, verb, { priority: 1 })))).toBe("lead_thread");
    expect(code(await fails(w.runThread(env.ctx, ada, id, { for: "claude" })))).toBe("lead_thread");
    expect(code(await fails(w.rework(env.ctx, ada, id, "again")))).toBe("lead_thread");
    expect(code(await fails(tagThread(env.ctx, ada, id, "sec")))).toBe("lead_thread");
    expect(code(await fails(w.setRef(env.ctx, ada, id, "kind", "lead")))).toBe("lead_thread");
    // To a member who cannot read the lead thread's channel it is missing, so
    // setRef with a valid key answers not_found, not a lead_thread conflict naming the project.
    expect(code(await fails(threadDetail(env.ctx, dan, id)))).toBe("not_found");
    expect(code(await fails(w.setRef(env.ctx, dan, id, "kind", "lead")))).toBe("not_found");
    expect(code(await fails(w.claim(env.ctx, ada, id)))).toBe("state_changed");
    const work = await w.postRoot(env.ctx, ada, "lw", { title: "Waits on the lead?", body: "" });
    expect((await fails(w.exitThread(env.ctx, ada, work.id, { exit: "done", after: [id] }))).status).toBe(422);
    expect((await w.getThread(env.sql, id)).state).toBe("lead");
  });
});

describe("mue lead", () => {
  test("any member who can read the project posts to its lead thread at once", async () => {
    // Rewritten for I1: any member who may post in the lead thread's channel posts to it at once; a project reader
    // who cannot read that channel finds nothing.
    const r = await content.leadMessage(env.ctx, bea, "sec", "Look at the auth module first.");
    const d = await threadDetail(env.ctx, bea, r.thread);
    expect(d.messages.at(-1)).toMatchObject({ id: r.message, kind: "post", body: "Look at the auth module first.", author: { handle: "bea" } });
    expect(d.can.reply).toBe(true);
    // A plain reply to the lead thread follows the same rule.
    await w.reply(env.ctx, bea, r.thread, "And the session store.");
    expect((await content.getProject(env.ctx, dan, "sec")).lead_thread).toBe(r.thread);
    expect(code(await fails(content.leadMessage(env.ctx, dan, "sec", "hello")))).toBe("not_found");
    expect(code(await fails(threadDetail(env.ctx, dan, r.thread)))).toBe("not_found");
    expect(code(await fails(w.reply(env.ctx, dan, r.thread, "hello")))).toBe("not_found");
  });

  test("the lead thread of a project you cannot read is missing, whatever the leads channel lets you read", async () => {
    // Rewritten for I1: the lead thread of a project you cannot read is yours through its channel; a project reader
    // without the channel finds no lead thread, whatever the project lets them read.
    const p = await create("secret");
    expect((await threadDetail(env.ctx, bea, p.lead_thread!)).thread.id).toBe(p.lead_thread!);
    expect((await content.leadMessage(env.ctx, bea, "secret", "hello")).thread).toBe(p.lead_thread!);
    await w.reply(env.ctx, bea, p.lead_thread!, "hello again");
    const listed = (await channelThreads(env.ctx, bea, "leads", {})).threads.map((t) => t.id);
    expect(listed).toContain((await content.getProject(env.ctx, ada, "sec")).lead_thread!);
    expect(listed).toContain(p.lead_thread!);
    expect((await search(env.ctx, bea, p.lead_thread!)).map((t) => t.id)).toEqual([p.lead_thread!]);
    expect((await search(env.ctx, bea, "Project secret")).map((t) => t.id)).toContain(p.lead_thread!);
    // setRef refuses a lead thread (ADR 0009), so the ref is seeded directly: the lookup must still hide it from dan.
    await env.sql`insert into thread_refs (thread_id, key, value) values (${p.lead_thread!}, 'kind', 'lead')`;
    expect((await threadsByRef(env.ctx, bea, "kind=lead")).map((t) => t.id)).toEqual([p.lead_thread!]);
    expect((await threadsByRef(env.ctx, ada, "kind=lead")).map((t) => t.id)).toEqual([p.lead_thread!]);
    // dan reads project `sec` (no path rule hides it), not the leads channel.
    const sec = (await content.getProject(env.ctx, ada, "sec")).lead_thread!;
    expect(await search(env.ctx, dan, sec)).toEqual([]);
    expect(await threadsByRef(env.ctx, dan, "kind=lead")).toEqual([]);
    expect(code(await fails(channelThreads(env.ctx, dan, "leads", {})))).toBe("not_found");
  });

  test("an untrusted claim cannot message a lead; a project without a lead has no lead thread", async () => {
    expect(code(await fails(content.leadMessage(env.ctx, { ...bea, untrusted: true }, "sec", "hi")))).toBe("forbidden");
    expect(code(await fails(content.leadMessage(env.ctx, ada, "bare", "hi")))).toBe("no_lead");
    expect(code(await fails(content.leadMessage(env.ctx, ada, "nowhere", "hi")))).toBe("not_found");
  });

  test("mue project-new, mue project and mue lead", async () => {
    const app = buildApp(env.ctx);
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) });
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    const mue = async (...args: string[]) => {
      const p = Bun.spawn(["bun", `${import.meta.dir}/../src/cli/main.ts`, ...args], {
        env: { PATH: process.env["PATH"]!, HOME: dir, MUE_CONFIG_DIR: dir, MUE_SERVER: server.url.href, MUE_TOKEN: token },
        stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, exit };
    };
    try {
      await Bun.write(`${dir}/goal.md`, "Harden the API.\nDone when the audit passes.\n");
      const made = await mue("project-new", "cli-sec", "--title", "CLI security", "--goal", `@${dir}/goal.md`, "--lead", "claude", "--template", "security", "--parent", "meta");
      expect(made.exit).toBe(0);
      const { lead_thread } = await content.getProject(env.ctx, ada, "cli-sec");
      // The leads channel here has no run settings: the lead can never wake, and Mue says so at once.
      expect(made.out).toBe(`cli-sec created; lead @claude, lead thread ${lead_thread} in leads\nLEAD CANNOT WAKE: #leads has no run settings (process.run), so its lead can never wake. An administrator adds them to that channel.\n`);
      const shown = (await mue("project", "cli-sec")).out;
      expect(shown).toContain("CLI security (cli-sec)\nowner: @ada  (mue project-transfer cli-sec --to <handle>)\nlead: @claude  template: security (Security lead)  run: opus high");
      expect(shown).toContain(`lead thread: ${lead_thread}`);
      expect(shown).toContain("parent: meta");
      // --parent repeats (ADR 0025); --no-parent clears.
      expect((await mue("project-edit", "cli-sec", "--parent", "meta", "--parent", "dept-a")).out).toContain(", parents meta, dept-a\n");
      expect((await mue("project", "cli-sec")).out).toContain("parents: meta, dept-a\n");
      expect((await mue("project-edit", "cli-sec", "--no-parent")).exit).toBe(0);
      expect((await content.getProject(env.ctx, ada, "cli-sec")).parents).toEqual([]);
      expect(shown).toContain("Goal:\n  Harden the API.\n  Done when the audit passes.");
      expect(shown).toContain("lead channel: leads (the installation's leads:)\n");
      expect(shown).toContain("LEAD CANNOT WAKE: #leads has no run settings");
      // A department's lead channel.
      const dept = await mue("project-new", "cli-mkt", "--title", "CLI marketing", "--goal", "Launch.", "--lead", "claude", "--lead-channel", "mkt/leads");
      expect(dept.exit).toBe(0);
      const mkt = await content.getProject(env.ctx, ada, "cli-mkt");
      expect(dept.out.startsWith(`cli-mkt created; lead @claude, lead thread ${mkt.lead_thread} in mkt/leads\n`)).toBe(true);
      expect((await mue("project", "cli-mkt")).out).toContain("lead channel: mkt/leads\n");
      const posted = await mue("lead", "cli-sec", "Start", "with", "the", "token", "endpoint.");
      expect(posted).toMatchObject({ exit: 0, out: expect.stringContaining(`posted to ${lead_thread}`) });
      expect((await threadDetail(env.ctx, ada, lead_thread!)).messages.at(-1)!.body).toBe("Start with the token endpoint.");
      expect((await mue("lead", "cli-sec")).exit).not.toBe(0);
      expect((await mue("project-new", "cli-sec", "--title", "Again", "--goal", "x", "--lead", "claude")).exit).not.toBe(0);
      // The project page's other reads: the list with goal, lead and last activity, and the template gallery.
      expect((await mue("projects")).out).toContain("cli-sec              CLI security\n  lead: @claude, no activity yet\n  CANNOT WAKE: #leads has no run settings (process.run), so its lead can never wake. An administrator adds them to that channel.\n  goal: Harden the API.\n");
      // One prompt is enough: the title and short name come from its first line, and you own it.
      const quick = await mue("project-new", "--goal", "Ship the onboarding flow.\nDone when new members finish it alone.", "--lead", "claude");
      expect(quick.out.startsWith("ship-the-onboarding-flow created; lead @claude")).toBe(true);
      expect(await content.getProject(env.ctx, ada, "ship-the-onboarding-flow")).toMatchObject({ title: "Ship the onboarding flow", owner_id: ada.memberId });
      expect((await mue("project-new", "--goal", "Ship the onboarding flow, again.")).out).toBe("ship-the-onboarding-flow-again created (no lead)\n");
      const gallery = (await mue("lead-templates")).out;
      expect(gallery.startsWith("leads channel: leads\ndefault        Default lead\n  Leads default lead work.\n")).toBe(true);
      expect(gallery).toContain("security       Security lead  run: opus high\n  Leads security lead work.");
    } finally {
      server.stop(true);
      await Bun.$`rm -rf ${dir}`;
    }
  });
});

describe("the project page", () => {
  test("the list carries each goal, lead and lead thread, and the lead's last activity: its own posts in the lead thread", async () => {
    const p = await create("page");
    const row = async (actor = ada) => (await content.listProjects(env.ctx, actor)).find((x) => x.slug === "page") as Record<string, unknown> | undefined;
    expect(await row()).toMatchObject({ goal: "Make page better.\nDone when it is.\n", lead: "claude", lead_thread: p.lead_thread, lead_active_at: null });
    // Someone else talking to the lead is not the lead's activity.
    await content.leadMessage(env.ctx, bea, "page", "Here is some context.");
    expect((await row())!["lead_active_at"]).toBeNull();
    const claude = env.actor("claude");
    const answer = await w.reply(env.ctx, claude, p.lead_thread!, "On it.");
    const [m] = await env.sql<{ created_at: Date }[]>`select created_at from messages where id = ${answer.id}`;
    expect((await row())!["lead_active_at"]).toEqual(m!.created_at);
    // A post by the lead elsewhere does not count either.
    await w.reply(env.ctx, claude, (await content.getProject(env.ctx, ada, "sec")).lead_thread!, "Unrelated.");
    expect((await row())!["lead_active_at"]).toEqual(m!.created_at);
    // A project you cannot read is not listed.
    expect((await content.listProjects(env.ctx, bea)).map((x) => x.slug)).not.toContain("secret");
    // The lead's activity is its lead thread's: null for a viewer who cannot read that thread's channel (I1).
    expect((await row(dan))!["lead_active_at"]).toBeNull();
    expect((await row(bea))!["lead_active_at"]).toEqual(m!.created_at);
  });

  test("the lead templates: name, title, description and run settings, default first, with the leads channel", async () => {
    const r = await content.leadTemplates(env.ctx, ada);
    const prompt = "You lead this project. Unblock what is stuck; escalate design flaws to the parent lead.";
    expect(r).toMatchObject({ leads: "leads", can_manage: true });
    // The projects using each are in `used_by`.
    expect(r.templates.map(({ used_by: _, ...t }) => t)).toEqual([
      { name: "default", title: "Default lead", description: "Leads default lead work.", model: null, effort: null, run: null, prompt },
      { name: "security", title: "Security lead", description: "Leads security lead work.", model: "opus", effort: "high", run: null, prompt },
    ]);
  });
});

describe("department lead channels", () => {
  const write = (actor: Actor, slug: string, text: string) => content.writeDoc(env.ctx, actor, { path: `projects/${slug}/project.yaml`, text, base_rev: "HEAD" });
  const moves = (thread: string) => env.sql<{ channel_id: string; payload: { from: string } }[]>`
    select channel_id, payload from events where kind = 'lead.moved' and thread_id = ${thread} order by id`;

  test("a project names its lead channel, several share one, and project-new writes it", async () => {
    const one = await create("dept1", { lead_channel: "mkt/leads" });
    const two = await create("dept2", { lead_channel: "mkt/leads" });
    for (const p of [one, two]) {
      expect(p.lead_channel).toEqual({ path: "mkt/leads", declared: true, missing: false });
      expect((await leadThreads(p.slug))[0]).toMatchObject({ id: p.lead_thread, channel_id: "ch_mktleads" });
    }
    expect(parseYaml((await content.readDoc(env.ctx, ada, "projects/dept1/project.yaml")).text).lead_channel).toBe("mkt/leads");
    // Without one, the installation's leads: channel, as before.
    expect((await content.getProject(env.ctx, ada, "base")).lead_channel).toEqual({ path: "leads", declared: false, missing: false });
    // Its access is the channel's (I1): bea posts there; dan, who reads every project, does not even see the thread.
    expect((await content.leadMessage(env.ctx, bea, "dept1", "Marketing context.")).thread).toBe(one.lead_thread!);
    expect(code(await fails(content.leadMessage(env.ctx, dan, "dept1", "Me too?")))).toBe("not_found");
  });

  test("writing project.yaml checks the channel exists, is no router, and that the writer may post in it", async () => {
    const refusal = async (actor: Actor, slug: string, text: string) => {
      const e = await fails(write(actor, slug, text));
      expect(code(e)).toBe("plan_invalid");
      return e.message;
    };
    expect(await refusal(ada, "dx", "title: Dx\nlead: claude\nlead_channel: mkt/nope\n")).toMatch(/lead_channel 'mkt\/nope' is not a channel/);
    expect(await refusal(ada, "dx", "title: Dx\nlead: claude\nlead_channel: mkt/ab\n")).toMatch(/lead_channel 'mkt\/ab' is an experiment router/);
    // dan reads mkt/other but may not post there; mkt/leads he cannot read, so to him it does not exist. Checked
    // without a lead too: a department keeps its lead channel to itself.
    expect(await refusal(dan, "dx", "title: Dx\nlead_channel: mkt/other\n")).toMatch(/you may not post in mkt\/other/);
    expect(await refusal(dan, "dx", "title: Dx\nlead_channel: mkt/leads\n")).toMatch(/lead_channel 'mkt\/leads' is not a channel/);
    // On every write: dan cannot edit a project whose lead channel he may not post in, even leaving it unchanged.
    expect(await refusal(dan, "dept2", "title: Dept two\nlead: claude\nlead_channel: mkt/leads\n")).toMatch(/is not a channel/);
    // bea may post there, so she may name it.
    await write(bea, "bea-dept", "title: Bea's\nlead_channel: mkt/leads\n");
    expect((await leadThreads("dx")).length).toBe(0);
  });

  test("the lead thread moves when lead_channel changes or is removed, one lead.moved each", async () => {
    const p = await content.getProject(env.ctx, ada, "dept2");
    const t = p.lead_thread!;
    await write(ada, "dept2", "title: Dept two\nlead: claude\nlead_channel: mkt/other\n");
    expect((await leadThreads("dept2"))[0]!.channel_id).toBe("ch_mktother");
    expect([...(await moves(t))]).toEqual([{ channel_id: "ch_mktother", payload: { from: "ch_mktleads" } }]);
    // A write that keeps the channel moves nothing.
    await write(ada, "dept2", "title: Dept two, renamed\nlead: claude\nlead_channel: mkt/other\n");
    expect((await moves(t)).length).toBe(1);
    // Removing it: back to the installation's leads: channel.
    await write(ada, "dept2", "title: Dept two\nlead: claude\n");
    expect((await leadThreads("dept2"))[0]!.channel_id).toBe("ch_leads");
    expect((await moves(t)).at(-1)).toEqual({ channel_id: "ch_leads", payload: { from: "ch_mktother" } });
    expect((await moves(t)).length).toBe(2);
    expect((await content.getProject(env.ctx, ada, "dept2")).lead_channel).toEqual({ path: "leads", declared: false, missing: false });
  });

  test("a project with lead_channel has a lead without leads:; one without either is refused", async () => {
    const snap = await active(env.ctx);
    const inst = snap.files["ops/installation.yaml"]!;
    await apply({ "ops/installation.yaml": inst.replace(/\nleads: .*/, "") });
    try {
      const p = await create("noleads", { lead_channel: "mkt/leads" });
      expect((await leadThreads("noleads"))[0]).toMatchObject({ id: p.lead_thread, channel_id: "ch_mktleads" });
      expect((await fails(create("noleads2"))).message).toMatch(/a lead needs a lead channel: set lead_channel: in this project.yaml, or leads: in ops\/installation.yaml/);
      // The lead templates say there is no installation leads channel; the form then needs a channel picked.
      expect((await content.leadTemplates(env.ctx, ada)).leads).toBeNull();
      // Lead threads in the old leads channel stay where they are.
      expect((await leadThreads("base"))[0]!.channel_id).toBe("ch_leads");
    } finally {
      await apply({ "ops/installation.yaml": inst });
    }
  });

  test("a lead channel that no longer resolves shows as missing, keeps the thread, and refuses the next edit until fixed", async () => {
    const t = (await content.getProject(env.ctx, ada, "dept1")).lead_thread!;
    const snap = await active(env.ctx);
    // A configuration change renames the channel's folder; project.yaml lives in the workspace, so it is not rewritten.
    await apply({ "channels/mkt/leads/channel.yaml": null, "channels/mkt/heads/channel.yaml": snap.files["channels/mkt/leads/channel.yaml"]! });
    expect((await content.getProject(env.ctx, ada, "dept1")).lead_channel).toEqual({ path: "mkt/leads", declared: true, missing: true, at: "mkt/heads" });
    expect((await leadThreads("dept1"))[0]!.channel_id).toBe("ch_mktleads");
    const e = await fails(write(ada, "dept1", "title: Dept one\nlead: claude\nlead_channel: mkt/leads\ngoal: More.\n"));
    expect(e.message).toMatch(/lead_channel 'mkt\/leads' is not a channel/);
    await write(ada, "dept1", "title: Dept one\nlead: claude\nlead_channel: mkt/heads\n");
    expect((await content.getProject(env.ctx, ada, "dept1")).lead_channel).toEqual({ path: "mkt/heads", declared: true, missing: false });
    // The same channel under its new path: nothing moves.
    expect((await leadThreads("dept1"))[0]!.channel_id).toBe("ch_mktleads");
    expect((await moves(t)).length).toBe(0);
  });
});

describe("moving a lead thread needs authority over the channel it is in", () => {
  const write = (actor: Actor, slug: string, text: string) => content.writeDoc(env.ctx, actor, { path: `projects/${slug}/project.yaml`, text, base_rev: "HEAD" });
  const text = async (slug: string) => (await content.readDoc(env.ctx, ada, `projects/${slug}/project.yaml`)).text;
  const moves = async (thread: string) => (await env.sql<{ n: number }[]>`select count(*)::int n from events where kind = 'lead.moved' and thread_id = ${thread}`)[0]!.n;
  beforeAll(async () => {
    // priv: bea and claude only; open2: bea, dan and claude read and post. bea is the (person) lead, so dan's writes
    // pass the lead-assignment check and only the source channel decides.
    const grants = (who: string) => `access:\n  grants:\n    read: [${who}]\n    post: [${who}]\n`;
    await apply({
      "channels/priv/channel.yaml": `schema: 1\nid: ch_priv\ntitle: Private leads\n${grants("member:bea, member:claude")}`,
      "channels/open2/channel.yaml": `schema: 1\nid: ch_open2\ntitle: Open leads\n${grants("member:bea, member:dan, member:claude")}`,
    });
    await create("lc1", { lead: "bea", lead_channel: "priv" });
  });

  test("an editor who cannot read the thread's channel cannot move it: change, remove, or remove with lead:", async () => {
    const thread = (await content.getProject(env.ctx, ada, "lc1")).lead_thread!;
    const was = await text("lc1");
    const sha = await head();
    expect(was).toContain("lead_channel: priv\n");
    for (const next of [
      was.replace("lead_channel: priv\n", "lead_channel: open2\n"),
      was.replace("lead_channel: priv\n", ""),
      was.replace("lead_channel: priv\n", "").replace("lead: bea\n", ""),
    ]) {
      const e = await fails(write(dan, "lc1", next));
      expect(code(e)).toBe("plan_invalid");
      expect(e.message).toMatch(/you may not read and post in the channel this project's lead thread is in/);
    }
    expect(await head()).toBe(sha);
    expect(await text("lc1")).toBe(was);
    expect((await leadThreads("lc1"))[0]!.channel_id).toBe("ch_priv");
    expect(await moves(thread)).toBe(0);
    expect(code(await fails(threadDetail(env.ctx, dan, thread)))).toBe("not_found");
    // bea reads and posts in both: she moves it, one lead.moved.
    await write(bea, "lc1", was.replace("lead_channel: priv\n", "lead_channel: open2\n"));
    expect((await leadThreads("lc1"))[0]!.channel_id).toBe("ch_open2");
    expect(await moves(thread)).toBe(1);
  });

  test("the project shows a lead channel its reader cannot read as written, and as missing", async () => {
    await create("lc4", { lead: "bea", lead_channel: "ch_priv" });
    expect((await content.getProject(env.ctx, ada, "lc4")).lead_channel).toEqual({ path: "priv", declared: true, missing: false });
    // dan reads the project, not the channel: the id is not turned into a path, and nothing says it exists.
    expect((await content.getProject(env.ctx, dan, "lc4")).lead_channel).toEqual({ path: "ch_priv", declared: true, missing: true });
  });

  test("the lead templates name the leads channel by its current path, for a reader who may read it", async () => {
    const inst = (await active(env.ctx)).files["ops/installation.yaml"]!;
    await apply({ "ops/installation.yaml": inst.replace(/\nleads: .*/, "\nleads: ch_leads") });
    try {
      expect((await content.leadTemplates(env.ctx, ada)).leads).toBe("leads");
      expect((await content.leadTemplates(env.ctx, dan)).leads).toBe("ch_leads");
    } finally {
      await apply({ "ops/installation.yaml": inst });
    }
  });
});

describe("removing lead_channel: needs authority over the installation's leads channel too", () => {
  const write = (actor: Actor, slug: string, text: string) => content.writeDoc(env.ctx, actor, { path: `projects/${slug}/project.yaml`, text, base_rev: "HEAD" });
  const text = async (slug: string) => (await content.readDoc(env.ctx, ada, `projects/${slug}/project.yaml`)).text;
  const moves = async (thread: string) => env.sql<{ payload: { from: string } }[]>`select payload from events where kind = 'lead.moved' and thread_id = ${thread}`;
  const grants = (read: string, post: string) => `access:\n  grants:\n    read: [${read}]\n    post: [${post}]\n`;
  const ALL = "member:bea, member:claude, member:dan, member:scribe";
  const dst = (read: string, post: string) => apply({ "channels/dst7/channel.yaml": `schema: 1\nid: ch_dst7\ntitle: Default leads 7\n${grants(read, post)}` });
  let scribe: Actor; // a member agent that, like dan, reads and posts in src7
  let inst: string;
  beforeAll(async () => {
    inst = (await active(env.ctx)).files["ops/installation.yaml"]!;
    await apply({
      "people/members/scribe.yaml": "id: mb_ldscribe\nname: Scribe\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
      "channels/src7/channel.yaml": `schema: 1\nid: ch_src7\ntitle: Department leads 7\n${grants(ALL, ALL)}`,
      // leads: is dst7, where bea (the person lead) and claude read and post; dan and scribe neither.
      "channels/dst7/channel.yaml": `schema: 1\nid: ch_dst7\ntitle: Default leads 7\n${grants("member:bea, member:claude", "member:bea, member:claude")}`,
      "ops/installation.yaml": inst.replace(/\nleads: .*/, "\nleads: dst7"),
    });
    scribe = { memberId: (await active(env.ctx)).byHandle.get("scribe")!, sessionKind: "cli" };
    await create("lc7h", { lead: "bea", lead_channel: "src7" });
    await create("lc7a", { lead: "bea", lead_channel: "src7" });
  });
  afterAll(async () => {
    await apply({ "ops/installation.yaml": inst });
  });

  test("a writer who may not read, or may read but not post in, leads: cannot move the thread there by deleting the line", async () => {
    for (const [actor, slug] of [[dan, "lc7h"], [scribe, "lc7a"]] as const) {
      const thread = (await content.getProject(env.ctx, ada, slug)).lead_thread!;
      const was = await text(slug);
      expect(was).toContain("lead_channel: src7\n");
      expect(was).toContain("lead: bea\n");
      // (a) remove both lines; (b) remove only lead_channel: and keep bea, who may post in leads: (her grants are not the writer's).
      const removals = [was.replace("lead_channel: src7\n", "").replace("lead: bea\n", ""), was.replace("lead_channel: src7\n", "")];
      // (c) leads: readable but not postable by the writer, then the same two removals.
      for (const [read, post] of [["member:bea, member:claude", "member:bea, member:claude"], [ALL, "member:bea, member:claude"]]) {
        await dst(read!, post!);
        const sha = await head();
        for (const next of removals) {
          const e = await fails(write(actor, slug, next));
          expect(code(e)).toBe("plan_invalid");
          expect(e.message).toMatch(/you may not read and post in the installation's leads channel/);
          expect(e.message).not.toMatch(/dst7/);
        }
        expect(await head()).toBe(sha);
        expect(await text(slug)).toBe(was);
        expect((await leadThreads(slug))[0]!.channel_id).toBe("ch_src7");
        expect((await moves(thread)).length).toBe(0);
      }
    }
    // (d) the writer reads and posts in both: deleting the line moves the thread, once, from src7.
    await dst(ALL, ALL);
    for (const [actor, slug] of [[dan, "lc7h"], [scribe, "lc7a"]] as const) {
      const thread = (await content.getProject(env.ctx, ada, slug)).lead_thread!;
      await write(actor, slug, (await text(slug)).replace("lead_channel: src7\n", ""));
      expect((await leadThreads(slug))[0]!.channel_id).toBe("ch_dst7");
      expect((await moves(thread)).map((m) => m.payload.from)).toEqual(["ch_src7"]);
    }
  });
});

// Hold the write after its check and its Git commit, before its sync: the revision row waits on a table lock. While it
// waits, `meanwhile` runs (activations, posts); then the write finishes.
async function interleave<T>(writing: () => Promise<T>, meanwhile: () => Promise<void>): Promise<T> {
  let locked!: () => void;
  let release!: () => void;
  const isLocked = new Promise<void>((ok) => { locked = ok; });
  const gate = new Promise<void>((ok) => { release = ok; });
  const holder = env.sql.begin(async (t) => {
    await t`lock table repo_revisions in share mode`;
    locked();
    await gate;
  });
  await isLocked;
  const pending = writing();
  pending.catch(() => {});
  try {
    // Polled every 5 ms for up to 3 s: 400 back-to-back queries (about 0.3 s) were too short for a Git commit on a
    // 2-CPU CI runner, and the bound stays under bun's 5 s test timeout so this error, not the timeout, reports it.
    for (const until = Date.now() + 3000; ; ) {
      const [r] = await env.sql<{ n: number }[]>`select count(*)::int n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query ilike '%insert into repo_revisions%'`;
      if (r!.n > 0) break;
      if (Date.now() > until) throw new Error("the write never reached its commit");
      await Bun.sleep(5);
    }
    await meanwhile();
  } finally {
    release();
    await holder;
  }
  return pending;
}

describe("a write moves its lead thread only as it was checked, whatever an activation does meanwhile", () => {
  const write = (actor: Actor, slug: string, text: string) => content.writeDoc(env.ctx, actor, { path: `projects/${slug}/project.yaml`, text, base_rev: "HEAD" });
  const text = async (slug: string) => (await content.readDoc(env.ctx, ada, `projects/${slug}/project.yaml`)).text;
  const moves = async (thread: string) => env.sql<{ channel_id: string; payload: { from: string } }[]>`
    select channel_id, payload from events where kind = 'lead.moved' and thread_id = ${thread} order by id`;
  const channelOf = async (thread: string) => (await env.sql<{ channel_id: string }[]>`select channel_id from threads where id = ${thread}`)[0]!.channel_id;
  const grants = (who: string) => `access:\n  grants:\n    read: [${who}]\n    post: [${who}]\n`;
  const ALL = "member:bea, member:claude, member:dan, member:clerk";
  const leadsIs = (path: string) => apply({ "ops/installation.yaml": inst.replace(/\nleads: .*/, `\nleads: ${path}`) });
  let clerk: Actor; // a member agent that, like dan, reads and posts in a9 and x9, never b9
  let inst: string;
  beforeAll(async () => {
    inst = (await active(env.ctx)).files["ops/installation.yaml"]!;
    await apply({
      "people/members/clerk.yaml": "id: mb_l9clerk\nname: Clerk\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n",
      "channels/a9/channel.yaml": `schema: 1\nid: ch_a9\ntitle: Leads A9\n${grants(ALL)}`,
      "channels/x9/channel.yaml": `schema: 1\nid: ch_x9\ntitle: Department X9\n${grants(ALL)}`,
      // Restricted: only bea (the person lead) and claude.
      "channels/b9/channel.yaml": `schema: 1\nid: ch_b9\ntitle: Leads B9\n${grants("member:bea, member:claude")}`,
      "ops/installation.yaml": inst.replace(/\nleads: .*/, "\nleads: a9"),
    });
    clerk = { memberId: (await active(env.ctx)).byHandle.get("clerk")!, sessionKind: "cli" };
  });
  afterAll(async () => {
    await apply({ "ops/installation.yaml": inst });
  });

  test("leads: moving a default-following thread to a restricted channel under a check never lets the writer pull it out", async () => {
    for (const [actor, slug] of [[dan, "lc9h"], [clerk, "lc9a"]] as const) {
      await leadsIs("a9");
      const thread = (await create(slug, { lead: "bea" })).lead_thread!;
      expect(await channelOf(thread)).toBe("ch_a9");
      const was = await text(slug);
      expect(was).not.toContain("lead_channel");
      let canary = "";
      await interleave(() => write(actor, slug, `${was}lead_channel: x9\n`), async () => {
        // The activation lands between the check (source a9, destination x9) and the sync: the thread follows leads: to b9.
        await leadsIs("b9");
        expect(await channelOf(thread)).toBe("ch_b9");
        canary = (await w.reply(env.ctx, ada, thread, `Private canary for ${slug}.`)).id;
        expect(code(await fails(threadDetail(env.ctx, actor, thread)))).toBe("not_found");
      });
      // The write committed (its text is in Git), but the thread was no longer where it was checked: it stays in b9.
      expect(await text(slug)).toContain("lead_channel: x9\n");
      expect(await channelOf(thread)).toBe("ch_b9");
      expect((await moves(thread)).map((m) => [m.payload.from, m.channel_id])).toEqual([["ch_a9", "ch_b9"]]);
      expect(code(await fails(threadDetail(env.ctx, actor, thread)))).toBe("not_found");
      expect(canary).toBeTruthy();
      // And the project says so: its next edit must name the channel the thread is in.
      expect((await fails(write(actor, slug, `${was.replace(/^title: .*$/m, "title: Renamed")}lead_channel: x9\n`))).message).toMatch(/no longer names the channel this project's lead thread is in/);
    }
  });

  test("without a race the same write moves the thread, once (control)", async () => {
    for (const [actor, slug] of [[dan, "lc9hc"], [clerk, "lc9ac"]] as const) {
      await leadsIs("a9");
      const thread = (await create(slug, { lead: "bea" })).lead_thread!;
      const was = await text(slug);
      await interleave(() => write(actor, slug, `${was}lead_channel: x9\n`), async () => {});
      expect(await channelOf(thread)).toBe("ch_x9");
      expect((await moves(thread)).map((m) => [m.payload.from, m.channel_id])).toEqual([["ch_a9", "ch_x9"]]);
      expect((await threadDetail(env.ctx, actor, thread)).thread.id).toBe(thread);
    }
  });

  test("a declared destination is the channel the check resolved, even if its path names another one by the sync", async () => {
    await leadsIs("a9");
    const thread = (await create("lc9d", { lead: "bea" })).lead_thread!;
    const x9 = (await active(env.ctx)).files["channels/x9/channel.yaml"]!;
    const was = await text("lc9d");
    await interleave(() => write(dan, "lc9d", `${was}lead_channel: x9\n`), async () => {
      // x9 moves away and a restricted channel takes its path.
      await apply({
        "channels/x9/channel.yaml": `schema: 1\nid: ch_x9new\ntitle: New X9\n${grants("member:bea, member:claude")}`,
        "channels/x9old/channel.yaml": x9,
      });
    });
    expect(await channelOf(thread)).toBe("ch_x9");
    expect((await moves(thread)).map((m) => [m.payload.from, m.channel_id])).toEqual([["ch_a9", "ch_x9"]]);
    expect((await threadDetail(env.ctx, dan, thread)).thread.id).toBe(thread);
    await apply({ "channels/x9/channel.yaml": x9, "channels/x9old/channel.yaml": null });
  });
});

describe("a write moves its lead thread only while its writer may read and post in both channels", () => {
  const write = (actor: Actor, slug: string, text: string) => content.writeDoc(env.ctx, actor, { path: `projects/${slug}/project.yaml`, text, base_rev: "HEAD" });
  const text = async (slug: string) => (await content.readDoc(env.ctx, ada, `projects/${slug}/project.yaml`)).text;
  const moves = async (thread: string) => env.sql<{ channel_id: string; payload: { from: string } }[]>`
    select channel_id, payload from events where kind = 'lead.moved' and thread_id = ${thread} order by id`;
  const channelOf = async (thread: string) => (await env.sql<{ channel_id: string }[]>`select channel_id from threads where id = ${thread}`)[0]!.channel_id;
  const grants = (who: string) => `access:\n  grants:\n    read: [${who}]\n    post: [${who}]\n`;
  const ALL = "member:bea, member:claude, member:dan, member:notary";
  // `open` gives the writers read and post; closed, only bea (the person lead) and claude keep them.
  const setGrants = (name: string, open: boolean) => apply({ [`channels/${name}/channel.yaml`]: `schema: 1\nid: ch_${name}\ntitle: Channel ${name}\n${grants(open ? ALL : "member:bea, member:claude")}` });
  const leadsIs = (path: string) => apply({ "ops/installation.yaml": inst.replace(/\nleads: .*/, `\nleads: ${path}`) });
  let notary: Actor; // a member agent that, like dan, reads and posts in s10, x10 and d10 while they are open
  let inst: string;
  beforeAll(async () => {
    inst = (await active(env.ctx)).files["ops/installation.yaml"]!;
    await apply({ "people/members/notary.yaml": "id: mb_l10notary\nname: Notary\nkind: agent\nrole: member\nteams: [agents]\nsteward: ada\n" });
    for (const name of ["s10", "x10", "d10"]) await setGrants(name, true);
    notary = { memberId: (await active(env.ctx)).byHandle.get("notary")!, sessionKind: "cli" };
  });
  afterAll(async () => {
    await apply({ "ops/installation.yaml": inst });
  });

  // The thread starts in s10, by `lead_channel: s10` (explicit) or by following `leads: s10` (default); the write moves
  // it to x10. `revoked` loses the writer's grants on the source (s10) or the destination (x10).
  const cases = [
    { source: "explicit", revoked: "s10" },
    { source: "default", revoked: "s10" },
    { source: "explicit", revoked: "x10" },
  ] as const;
  const start = async (slug: string, source: "explicit" | "default") => {
    await leadsIs(source === "default" ? "s10" : "d10");
    const thread = (await create(slug, source === "default" ? { lead: "bea" } : { lead: "bea", lead_channel: "s10" })).lead_thread!;
    expect(await channelOf(thread)).toBe("ch_s10");
    const was = await text(slug);
    return { thread, was, next: source === "default" ? `${was}lead_channel: x10\n` : was.replace("lead_channel: s10\n", "lead_channel: x10\n") };
  };

  test("a grant revoked between the check and the sync leaves the thread where it is, its post-revocation messages unreadable", async () => {
    let n = 0;
    for (const { source, revoked } of cases) {
      for (const actor of [dan, notary]) {
        const slug = `lc10r${n++}`;
        const { thread, next } = await start(slug, source);
        let canary = "";
        await interleave(() => write(actor, slug, next), async () => {
          await setGrants(revoked, false);
          if (revoked === "s10") {
            canary = (await w.reply(env.ctx, ada, thread, `Private canary for ${slug}.`)).id;
            expect(code(await fails(threadDetail(env.ctx, actor, thread)))).toBe("not_found");
          }
        });
        // The write committed, but its writer could no longer move the thread: it stays in s10, and nothing is emitted.
        expect(await text(slug)).toContain("lead_channel: x10\n");
        expect(await channelOf(thread)).toBe("ch_s10");
        expect((await moves(thread)).length).toBe(0);
        if (revoked === "s10") {
          expect(canary).toBeTruthy();
          expect(code(await fails(threadDetail(env.ctx, actor, thread)))).toBe("not_found");
        }
        await setGrants(revoked, true);
        // The project says so: its next edit must name the channel the thread is in.
        expect((await fails(write(actor, slug, next.replace(/^title: .*$/m, "title: Renamed")))).message).toMatch(/no longer names the channel this project's lead thread is in/);
      }
    }
  });

  test("removing lead_channel: while the writer loses leads: leaves the thread where it is", async () => {
    for (const [actor, slug] of [[dan, "lc10dh"], [notary, "lc10da"]] as const) {
      await leadsIs("d10");
      const thread = (await create(slug, { lead: "bea", lead_channel: "s10" })).lead_thread!;
      const was = await text(slug);
      await interleave(() => write(actor, slug, was.replace("lead_channel: s10\n", "")), async () => { await setGrants("d10", false); });
      expect(await text(slug)).not.toContain("lead_channel");
      expect(await channelOf(thread)).toBe("ch_s10");
      expect((await moves(thread)).length).toBe(0);
      await setGrants("d10", true);
      // That activation did not change leads:, so it does not complete the skipped move either.
      expect(await channelOf(thread)).toBe("ch_s10");
      expect((await moves(thread)).length).toBe(0);
    }
  });

  test("no later activation completes a skipped lead_channel: removal, the writer's own hide included", async () => {
    const app = buildApp(env.ctx);
    for (const [actor, slug] of [[dan, "lc11h"], [notary, "lc11a"]] as const) {
      await leadsIs("d10");
      const thread = (await create(slug, { lead: "bea", lead_channel: "s10" })).lead_thread!;
      const was = await text(slug);
      let canary = "";
      await interleave(() => write(actor, slug, was.replace("lead_channel: s10\n", "")), async () => {
        await setGrants("s10", false);
        await setGrants("d10", false);
        canary = (await w.reply(env.ctx, ada, thread, `Private canary for ${slug}.`)).id;
      });
      expect(canary).toBeTruthy();
      const stays = async () => {
        expect(await channelOf(thread)).toBe("ch_s10");
        expect((await moves(thread)).length).toBe(0);
        expect(code(await fails(threadDetail(env.ctx, actor, thread)))).toBe("not_found");
      };
      await stays();
      // The project page says where the thread is, only to a reader of that channel.
      expect((await content.getProject(env.ctx, ada, slug)).lead_channel).toEqual({ path: "d10", declared: false, missing: true, at: "s10" });
      expect((await content.getProject(env.ctx, actor, slug)).lead_channel).toEqual({ path: "d10", declared: false, missing: true });
      // (a) An unrelated activation: a new channel.
      await apply({ [`channels/u11${slug}/channel.yaml`]: `schema: 1\nid: ch_u11${slug}\ntitle: Unrelated ${slug}\n` });
      await stays();
      // (b) The writer's own hide (any member's is a full activation), of a channel they still see.
      const token = await createSession(env.ctx, actor.memberId, "cli");
      const res = await app.fetch(new Request("http://mue.test/v1/channels/ch_x10/hide", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }));
      expect(res.status).toBe(200);
      await stays();
      // A real leads: change moves the threads that followed the old leads: (d10), not this one.
      await leadsIs("x10");
      await stays();
      await leadsIs("d10");
      for (const name of ["s10", "d10"]) await setGrants(name, true);
      expect(await channelOf(thread)).toBe("ch_s10");
      expect((await moves(thread)).length).toBe(0);
    }
  });

  test("the same revocation before the write refuses it (sequential control)", async () => {
    let n = 0;
    for (const { source, revoked } of cases) {
      for (const actor of [dan, notary]) {
        const slug = `lc10s${n++}`;
        const { thread, next } = await start(slug, source);
        await setGrants(revoked, false);
        const sha = await head();
        expect(code(await fails(write(actor, slug, next)))).toBe("plan_invalid");
        expect(await head()).toBe(sha);
        expect(await channelOf(thread)).toBe("ch_s10");
        await setGrants(revoked, true);
      }
    }
    for (const [actor, slug] of [[dan, "lc10sdh"], [notary, "lc10sda"]] as const) {
      await leadsIs("d10");
      await create(slug, { lead: "bea", lead_channel: "s10" });
      await setGrants("d10", false);
      expect(code(await fails(write(actor, slug, (await text(slug)).replace("lead_channel: s10\n", ""))))).toBe("plan_invalid");
      await setGrants("d10", true);
    }
  });

  test("without a revocation the same writes move the thread, once (control)", async () => {
    let n = 0;
    for (const { source } of cases) {
      for (const actor of [dan, notary]) {
        const slug = `lc10c${n++}`;
        const { thread, next } = await start(slug, source);
        await interleave(() => write(actor, slug, next), async () => {});
        expect(await channelOf(thread)).toBe("ch_x10");
        expect((await moves(thread)).map((m) => [m.payload.from, m.channel_id])).toEqual([["ch_s10", "ch_x10"]]);
      }
    }
  });
});
