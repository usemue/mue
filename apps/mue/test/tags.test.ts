// Project tags (ADR 0009): inheritance, the channel default, startTask, the verbs and their access.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { compile } from "../src/domain/config.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { buildApp } from "../src/server/http.ts";
import { seedFiles } from "../src/server/seed.ts";
import { projectThreads, tagThread } from "../src/server/tags.ts";
import { threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let claude: Actor;

const ch = (id: string, title: string, extra = "") => `schema: 1\nid: ${id}\ntitle: ${title}\n${extra}`;
const EXITS = "process:\n  exits:\n    done:\n      kind: settle\n      create:\n        - { id: same, channel: ../tgb }\n        - { id: fresh, channel: ../tgb, new_lineage: true }\n    stop:\n      kind: settle\n";

async function apply(files: Record<string, string>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "tags test");
  return (await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash)).rev;
}
async function project(slug: string, extra = "") {
  await content.writeDoc(env.ctx, ada, { path: `projects/${slug}/project.yaml`, text: `title: ${slug.toUpperCase()}\nchannel: tg/tga\n${extra}` });
  await content.writeDoc(env.ctx, ada, { path: `projects/${slug}/tasks.yaml`, text: "tasks:\n  - { key: one, title: First task }\n" });
}
const tags = async (threadId: string) =>
  (await env.sql<{ slug: string }[]>`select p.slug from thread_projects tp join projects p on p.id = tp.project_id where tp.thread_id = ${threadId} order by p.slug`).map((r) => r.slug);
const head = async () => (await content.workspace(env.ctx)).head();
const code = (e: unknown) => (e as Problem).code;

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  claude = env.actor("claude");
  await project("alpha");
  await project("beta");
  await project("ghost");
  await project("secret");
  await apply({
    "channels/tg/channel.yaml": ch("ch_tg", "Tags", "project: alpha\n"),
    // tga inherits alpha; tgb names beta; tgc clears it; tgd names a project that does not exist.
    "channels/tg/tga/channel.yaml": ch("ch_tga", "A", EXITS),
    "channels/tg/tgb/channel.yaml": ch("ch_tgb", "B", "project: beta\nprocess:\n  exits:\n    stop:\n      kind: settle\n"),
    "channels/tg/tgc/channel.yaml": ch("ch_tgc", "C", "project: none\n"),
    "channels/tg/tgd/channel.yaml": ch("ch_tgd", "D", "project: nowhere\n"),
    "channels/tghid/channel.yaml": ch("ch_tghid", "Hidden", "access:\n  restricted: true\n"),
    "taxonomy/tags.yaml": `${(await active(env.ctx)).files["taxonomy/tags.yaml"] ?? "paths:\n"}  "workspace:projects/secret/": { grants: { read: [member:ada] } }\n`,
  });
  // `ghost` is retired: its project.yaml is gone, so the projection pauses it.
  await content.deleteDoc(env.ctx, ada, "projects/ghost/project.yaml", await head());
});
afterAll(() => env.close());

describe("config", () => {
  test("project: is inherited down the tree, overridden by a slug, cleared by none, and its shape is checked", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const at = (f: Record<string, string>, p: string) => { const s = compile("cf_x", f); return s.channels.get(s.byPath.get(p)!)!.project; };
    const dev = "channels/dev/channel.yaml";
    const impl = "channels/dev/implement/channel.yaml";
    expect(at(files, "dev/implement")).toBeNull();
    const tagged: Record<string, string> = { ...files, [dev]: `${files[dev]!}project: mue\n` };
    expect(at(tagged, "dev")).toBe("mue");
    expect(at(tagged, "dev/implement")).toBe("mue");
    expect(at({ ...tagged, [impl]: `${tagged[impl]!}project: other\n` }, "dev/implement")).toBe("other");
    expect(at({ ...tagged, [impl]: `${tagged[impl]!}project: none\n` }, "dev/implement")).toBeNull();
    // A base (`extends`) may carry it too.
    const base = { ...files, "channels/dev/_agent.yaml": `${files["channels/dev/_agent.yaml"]!}project: from-base\n` };
    expect(at(base, "dev/implement")).toBe("from-base");
    expect(() => compile("cf_x", { ...files, [dev]: `${files[dev]!}project: Not/A slug\n` })).toThrow(/project 'Not\/A slug' must be a project slug/);
    // The same shape as the projection's `projects/<slug>/`: no underscores.
    expect(() => compile("cf_x", { ...files, [dev]: `${files[dev]!}project: my_proj\n` })).toThrow(/project 'my_proj' must be a project slug \(lower-case letters, digits and dashes\)/);
  });
});

describe("tags on new threads", () => {
  test("a root takes its channel's default; a child takes its parent's tags and its own channel's", async () => {
    const root = await w.postRoot(env.ctx, ada, "tg/tga", { title: "Root", body: "" });
    expect(await tags(root.id)).toEqual(["alpha"]);
    const r = await w.exitThread(env.ctx, ada, root.id, { exit: "done" });
    expect(r.successors).toHaveLength(2);
    // Both the same-lineage and the new-lineage successor keep alpha and add tgb's beta.
    for (const s of r.successors) expect(await tags(s.id)).toEqual(["alpha", "beta"]);
  });

  test("none clears the default; an unknown or retired project tags nothing", async () => {
    expect(await tags((await w.postRoot(env.ctx, ada, "tg/tgc", { title: "Cleared", body: "" })).id)).toEqual([]);
    expect(await tags((await w.postRoot(env.ctx, ada, "tg/tgd", { title: "Unknown", body: "" })).id)).toEqual([]);
    await apply({ "channels/tg/tgd/channel.yaml": ch("ch_tgd", "D", "project: ghost\n") });
    expect(await tags((await w.postRoot(env.ctx, ada, "tg/tgd", { title: "Retired", body: "" })).id)).toEqual([]);
  });

  test("a successor does not inherit its parent's tag on a project retired since", async () => {
    await project("fade");
    const root = await w.postRoot(env.ctx, ada, "tg/tga", { title: "Fading", body: "" });
    await tagThread(env.ctx, ada, root.id, "fade");
    expect(await tags(root.id)).toEqual(["alpha", "fade"]);
    await content.deleteDoc(env.ctx, ada, "projects/fade/project.yaml", await head());
    const r = await w.exitThread(env.ctx, ada, root.id, { exit: "done" });
    for (const s of r.successors) expect(await tags(s.id)).toEqual(["alpha", "beta"]);
  });

  test("startTask keeps the task link and tags the task's thread with its project", async () => {
    await project("gamma");
    await content.writeDoc(env.ctx, ada, { path: "projects/gamma/project.yaml", text: "title: Gamma\nchannel: tg/tgc\n", base_rev: await head() });
    const { thread } = await content.startProject(env.ctx, ada, "gamma");
    const th = await w.getThread(env.sql, thread!);
    const [p] = await env.sql<{ id: string }[]>`select id from projects where slug = 'gamma'`;
    const [link] = await env.sql<{ project_id: string }[]>`select project_id from threads where id = ${th.id}`;
    expect(link!.project_id).toBe(p!.id);
    expect(await tags(th.id)).toEqual(["gamma"]);
    // The project page lists it, with its state and channel.
    const page = await content.getProject(env.ctx, ada, "gamma");
    expect(page.threads).toEqual([expect.objectContaining({ id: th.id, state: "ready", channel_path: "tg/tgc", claim: null })]);
  });
});

describe("migration", () => {
  test("the backfill tags every thread of a lineage that has a project_id, and only those", async () => {
    const root = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "Old task", body: "" });
    const other = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "No project", body: "" });
    const [p] = await env.sql<{ id: string }[]>`select id from projects where slug = 'beta'`;
    await env.sql`update lineages set project_id = ${p!.id} where root_id = ${root.id}`;
    const sql = await Bun.file(`${import.meta.dir}/../migrations/0020_thread_projects.sql`).text();
    await env.sql.unsafe(sql.slice(sql.indexOf("-- Backfill")));
    expect(await tags(root.id)).toEqual(["beta"]);
    expect(await tags(other.id)).toEqual([]);
  });
});

describe("tag and untag", () => {
  test("add and remove are idempotent, emit one event per change and show on the thread and project", async () => {
    const th = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "Manual", body: "" });
    expect(await tagThread(env.ctx, ada, th.id, "beta")).toEqual({ projects: ["beta"] });
    expect(await tagThread(env.ctx, ada, th.id, "beta")).toEqual({ projects: ["beta"] });
    const [row] = await env.sql`select added_by from thread_projects where thread_id = ${th.id}`;
    expect(row!["added_by"]).toBe(ada.memberId);
    expect((await threadDetail(env.ctx, ada, th.id)).projects).toEqual([{ slug: "beta", title: "BETA", paused: false, concluded: false, retired: false }]);
    expect((await content.getProject(env.ctx, ada, "beta")).threads.map((t: any) => t.id)).toContain(th.id);
    expect(await tagThread(env.ctx, ada, th.id, "beta", true)).toEqual({ projects: [] });
    expect(await tagThread(env.ctx, ada, th.id, "beta", true)).toEqual({ projects: [] });
    const ev = await env.sql<{ kind: string; payload: { project_id: string } }[]>`
      select kind, payload from events where thread_id = ${th.id} and kind like 'thread.%tagged' order by id`;
    expect(ev.map((e) => e.kind)).toEqual(["thread.tagged", "thread.untagged"]);
    expect(Object.keys(ev[0]!.payload)).toEqual(["project_id"]);
  });

  test("only readers of the thread, with a project they can read; never an untrusted claim", async () => {
    const hidden = await w.postRoot(env.ctx, ada, "tghid", { title: "Hidden", body: "" });
    expect(code(await tagThread(env.ctx, claude, hidden.id, "alpha").catch((e) => e))).toBe("not_found");
    const open = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "Open", body: "" });
    // claude can read the thread but not `secret`'s plan: missing, not forbidden.
    expect(code(await tagThread(env.ctx, claude, open.id, "secret").catch((e) => e))).toBe("not_found");
    expect(code(await tagThread(env.ctx, claude, open.id, "nowhere").catch((e) => e))).toBe("not_found");
    expect(code(await tagThread(env.ctx, { ...claude, untrusted: true }, open.id, "alpha").catch((e) => e))).toBe("forbidden");
    expect(await tagThread(env.ctx, claude, open.id, "alpha")).toEqual({ projects: ["alpha"] });
    // ada's secret tag is hidden from claude on the thread and on the project page.
    await tagThread(env.ctx, ada, open.id, "secret");
    expect((await threadDetail(env.ctx, claude, open.id)).projects.map((p) => p.slug)).toEqual(["alpha"]);
    expect(code(await content.getProject(env.ctx, claude, "secret").catch((e) => e))).toBe("not_found");
    // The hidden channel's thread never reaches claude's project page.
    await tagThread(env.ctx, ada, hidden.id, "alpha");
    const ids = (await content.getProject(env.ctx, claude, "alpha")).threads.map((t: any) => t.id);
    expect(ids).toContain(open.id);
    expect(ids).not.toContain(hidden.id);
    expect((await content.getProject(env.ctx, ada, "alpha")).threads.map((t: any) => t.id)).toContain(hidden.id);
  });

  test("hidden threads do not use up the project page's limit, and a cut-off list says so", async () => {
    await project("delta");
    const [p] = await env.sql<{ id: string }[]>`select id from projects where slug = 'delta'`;
    const readable = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "Older readable", body: "" });
    await tagThread(env.ctx, ada, readable.id, "delta");
    for (let i = 0; i < 201; i++) {
      const h = await w.postRoot(env.ctx, ada, "tghid", { title: `Hidden ${i}`, body: "" });
      await env.sql`insert into thread_projects (thread_id, project_id) values (${h.id}, ${p!.id})`;
    }
    const page = await content.getProject(env.ctx, claude, "delta");
    expect(page.threads.map((t: any) => t.id)).toEqual([readable.id]);
    expect(page.threads_truncated).toBe(false);
    // ada reads all 202: the page shows 200 and says it is cut off.
    const full = await content.getProject(env.ctx, ada, "delta");
    expect(full.threads).toHaveLength(200);
    expect(full.threads_truncated).toBe(true);
    expect(full.threads.map((t: any) => t.id)).not.toContain(readable.id);
    // At a lowered limit, claude's one readable thread fits exactly; a second makes it truncated.
    const snap = await active(env.ctx);
    expect(await projectThreads(env.sql, snap, claude, p!.id, 1)).toMatchObject({ truncated: false });
    const second = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "Newer readable", body: "" });
    await tagThread(env.ctx, ada, second.id, "delta");
    const cut = await projectThreads(env.sql, snap, claude, p!.id, 1);
    expect(cut.threads.map((t) => t.id)).toEqual([second.id]);
    expect(cut.truncated).toBe(true);
  });

  test("a read revoke that commits while a tag or untag waits on the config guard refuses it", async () => {
    await project("veiled");
    const shown = (await active(env.ctx)).rev;
    const files = (await active(env.ctx)).files;
    const hidden = await apply({ "taxonomy/tags.yaml": `${files["taxonomy/tags.yaml"]!}  "workspace:projects/veiled/": { grants: { read: [member:ada] } }\n` });
    await env.sql`update config_active set revision_id = ${shown}`;
    const th = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "Raced", body: "" });
    await tagThread(env.ctx, claude, th.id, "veiled");
    // The revoke holds config_active while the untag starts; the untag waits, then sees the revoke.
    for (const remove of [true, false]) {
      await env.sql`update config_active set revision_id = ${shown}`;
      let racing!: Promise<string>;
      await env.sql.begin(async (t) => {
        await t`select revision_id from config_active for update`;
        racing = tagThread(env.ctx, claude, th.id, "veiled", remove).then(() => "ok", code);
        await Bun.sleep(200);
        await t`update config_active set revision_id = ${hidden}`;
      });
      expect(await racing).toBe("not_found");
      expect(await tags(th.id)).toContain("veiled");
    }
    await env.sql`update config_active set revision_id = ${hidden}`;
  });

  test("a retired project can be removed but not added", async () => {
    const th = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "Retired tag", body: "" });
    const [p] = await env.sql<{ id: string }[]>`select id from projects where slug = 'ghost'`;
    await env.sql`insert into thread_projects (thread_id, project_id) values (${th.id}, ${p!.id})`;
    expect(code(await tagThread(env.ctx, ada, th.id, "ghost").catch((e) => e))).toBe("project_retired");
    expect(await tagThread(env.ctx, ada, th.id, "ghost", true)).toEqual({ projects: [] });
  });

  test("mue tag and mue tag --remove", async () => {
    const th = await w.postRoot(env.ctx, ada, "tg/tgc", { title: "CLI", body: "" });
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
      expect(await mue("tag", th.id, "beta")).toMatchObject({ out: "projects: beta\n", exit: 0 });
      expect(await mue("tag", th.id, "alpha")).toMatchObject({ out: "projects: alpha beta\n", exit: 0 });
      expect((await mue("thread", th.id)).out).toContain("projects: alpha beta");
      expect((await mue("project", "beta")).out).toContain(`${th.id} ready`);
      // ada reads all of delta's 200+ tagged threads (the limit test above): the listing says it is cut off.
      expect((await mue("project", "delta")).out).toContain("Tagged threads (showing the latest 200):");
      expect(await mue("tag", th.id, "beta", "--remove")).toMatchObject({ out: "projects: alpha\n", exit: 0 });
      expect(await mue("untag", th.id, "alpha")).toMatchObject({ out: "projects: (none)\n", exit: 0 });
      expect((await mue("tag", th.id)).exit).not.toBe(0);
    } finally {
      server.stop(true);
      await Bun.$`rm -rf ${dir}`;
    }
  });
});
