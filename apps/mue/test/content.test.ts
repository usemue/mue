import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as content from "../src/server/content.ts";
import { search, threadDetail } from "../src/server/views.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
});
afterAll(() => env.close());

describe("documents", () => {
  test("write gives an ID; stale edits merge or conflict; history, diff and restore", async () => {
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/plan.md", text: "# Plan\n\nline one\nline two\nline three\n", tags: ["roadmap"] });
    const doc = await content.readDoc(env.ctx, ada, "docs/plan.md");
    expect(doc.id).toMatch(/^doc_/);
    expect(doc.title).toBe("Plan");
    expect(doc.tags).toEqual(["roadmap"]);
    // Two writers from the same base: disjoint edits merge.
    const base = `r${a.rev}`;
    await content.writeDoc(env.ctx, ada, { path: "docs/plan.md", text: doc.text.replace("line one", "line ONE"), base_rev: base });
    const m = await content.writeDoc(env.ctx, env.actor("claude"), { path: "docs/plan.md", text: doc.text.replace("line three", "line THREE"), base_rev: base });
    expect(m.merged).toBe(true);
    const merged = await content.readDoc(env.ctx, ada, "docs/plan.md");
    expect(merged.text).toContain("line ONE");
    expect(merged.text).toContain("line THREE");
    // Overlapping edits from a stale base conflict and return the current text.
    const err = await content.writeDoc(env.ctx, ada, { path: "docs/plan.md", text: doc.text.replace("line one", "line uno"), base_rev: base }).catch((e) => e);
    expect(err).toBeInstanceOf(Problem);
    expect((err as Problem).code).toBe("stale_base");
    const log = await (await content.workspace(env.ctx)).log("docs/plan.md");
    expect(log.length).toBe(3);
    expect(log[2]!.rev).toBe(a.rev);
    await content.restoreDoc(env.ctx, ada, { path: "docs/plan.md", rev: base });
    expect((await content.readDoc(env.ctx, ada, "docs/plan.md")).text).toBe(doc.text);
    await content.patchDoc(env.ctx, ada, { path: "docs/plan.md", find: "line two", replace: "line 2" });
    expect((await content.listDocs(env.ctx, ada, { tag: "roadmap" })).map((d: any) => d.path)).toEqual(["docs/plan.md"]);
    expect((await content.listDocs(env.ctx, ada, { q: "line" })).length).toBe(1);
  });

  test("a delete is audited like any write (content.written)", async () => {
    await content.writeDoc(env.ctx, ada, { path: "docs/gone.md", text: "# Gone\n" });
    const { rev } = await content.deleteDoc(env.ctx, ada, "docs/gone.md");
    const ev = await env.sql<{ actor_id: string; payload: { path_kind: string; rev: number } }[]>`
      select actor_id, payload from events where kind = 'content.written' and (payload->>'rev')::int = ${rev}`;
    expect(ev.map((e) => ({ actor: e.actor_id, ...e.payload }))).toEqual([{ actor: ada.memberId, repo: "workspace", path_kind: "docs", rev } as never]);
    expect(await content.readDoc(env.ctx, ada, "docs/gone.md").catch((e) => (e as Problem).code)).toBe("not_found");
  });

  test("a deleted document keeps its history, its diff and Restore; an unknown revision is not found", async () => {
    const made = await content.writeDoc(env.ctx, ada, { path: "docs/was.md", text: "# Was\n\nkept line\n" });
    const { rev } = await content.deleteDoc(env.ctx, ada, "docs/was.md");
    const repo = await content.workspace(env.ctx);
    expect((await repo.log("docs/was.md")).map((x) => x.rev)).toEqual([rev, made.rev]);
    expect(await repo.diff("docs/was.md", `r${made.rev}`, `r${rev}`)).toContain("-kept line");
    // The web's deleted view offers Restore on earlier revisions: it recreates the file.
    await content.restoreDoc(env.ctx, ada, { path: "docs/was.md", rev: `r${made.rev}` });
    expect((await content.readDoc(env.ctx, ada, "docs/was.md")).text).toContain("kept line");
    // A well-formed SHA that names no commit answers like an unknown r<n>, not a 500.
    expect(await repo.diff("docs/was.md", "deadbeef", null).catch((e) => (e as Problem).code)).toBe("not_found");
    expect(await repo.diff("docs/was.md", "r99999999", null).catch((e) => (e as Problem).code)).toBe("not_found");
  });

  test("paths cannot escape the repo", async () => {
    const e = await content.writeDoc(env.ctx, ada, { path: "../etc/passwd", text: "x" }).catch((x) => x);
    expect((e as Problem).code).toBe("bad_path");
  });

  test("an exit's learning lands in learnings/", async () => {
    const path = "channels/people/decide/channel.yaml";
    const cur = (await active(env.ctx)).files[path]!;
    const d = await createDraft(env.ctx, ada.memberId, { [path]: cur.replace("    decided:\n      kind: settle\n", "    decided:\n      kind: settle\n      learning: optional\n") }, "learnings");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const th = await w.postRoot(env.ctx, ada, "people/decide", { title: "learn", body: "" });
    await w.exitThread(env.ctx, ada, th.id, { exit: "decided", summary: "ok", learning: { body: "Always pin Bun\nBecause CI drifts.", tags: ["ci"] } });
    const l = await content.listDocs(env.ctx, ada, { kind: "learning" });
    expect(l.map((x: any) => x.title)).toContain("Always pin Bun");
  });
});

describe("projects", () => {
  test("start access previews match owner, channel and destination restrictions without allocating work", async () => {
    for (const [slug, owner, channel] of [["start-access-owner", "ada", "people/decide"], ["start-access-post", "claude", "ops"], ["start-access-member", "claude", "people/decide"], ["start-access-missing", "ada", null]] as const) {
      await content.writeDoc(env.ctx, ada, { path: `projects/${slug}/project.yaml`, text: `title: Start access\n${channel ? `channel: ${channel}\n` : ""}` });
      // The owner is the server's (ADR 0009): the writer, until transferred.
      if (owner !== "ada") await content.transferProject(env.ctx, ada, slug, { to: owner });
      await content.writeDoc(env.ctx, ada, { path: `projects/${slug}/tasks.yaml`, text: "tasks:\n  - { key: first, title: First task }\n" });
    }
    const before = await env.sql`select count(*)::int n from threads`;
    for (const [actor, slug, status] of [[env.actor("claude"), "start-access-owner", 403], [env.actor("claude"), "start-access-post", 403], [ada, "start-access-missing", 422], [{ ...ada, untrusted: true }, "start-access-owner", 403]] as const) {
      const preview = await content.getProject(env.ctx, actor, slug);
      expect(preview).toMatchObject({ start: { allowed: false, reason: expect.any(String) }, next: { key: "first" } });
      const denied = await content.startProject(env.ctx, actor, slug).catch((e) => e);
      expect(denied).toBeInstanceOf(Problem);
      expect((denied as Problem).status).toBe(status);
    }
    expect(await env.sql`select count(*)::int n from threads`).toEqual(before);
    expect(await content.getProject(env.ctx, ada, "start-access-post")).toHaveProperty("start", { allowed: true, reason: null });
    const owner = env.actor("claude");
    expect(await content.getProject(env.ctx, owner, "start-access-member")).toHaveProperty("start", { allowed: true, reason: null });
    await content.transferProject(env.ctx, ada, "start-access-member", { to: "ada" });
    expect(await content.startProject(env.ctx, owner, "start-access-member").catch((e) => e)).toMatchObject({ status: 403 });
    expect(await env.sql`select count(*)::int n from threads`).toEqual(before);
    await content.transferProject(env.ctx, ada, "start-access-member", { to: "claude" });
    const started = await content.startProject(env.ctx, owner, "start-access-member");
    expect((await w.getThread(env.sql, started.thread!)).title).toBe("First task");
  });

  test("a read-only next-task preview agrees with starts and distinguishes blocked work", async () => {
    await content.writeDoc(env.ctx, ada, { path: "projects/preview/project.yaml", text: "title: Preview\nchannel: people/decide\n" });
    await content.writeDoc(env.ctx, ada, { path: "projects/preview/tasks.yaml", text: "tasks:\n  - { key: a, title: First task }\n  - { key: b, title: Dependent task, after: [a] }\n  - { key: c, title: Independent task }\n" });
    const before = await env.sql`select count(*)::int n from threads`;
    expect(await content.getProject(env.ctx, ada, "preview")).toHaveProperty("next", { key: "a", title: "First task" });
    expect(await env.sql`select count(*)::int n from threads`).toEqual(before);
    const first = await content.startProject(env.ctx, ada, "preview");
    expect((await w.getThread(env.sql, first.thread!)).title).toBe("First task");
    expect(await content.getProject(env.ctx, ada, "preview")).toHaveProperty("next", { key: "c", title: "Independent task" });
    await content.startProject(env.ctx, ada, "preview");
    expect(await content.getProject(env.ctx, ada, "preview")).toHaveProperty("next", "blocked");
    const [project] = await env.sql`select id from projects where slug = 'preview'`;
    await env.sql`update tasks set status = 'dropped' where project_id = ${project!["id"]} and key = 'a'`;
    expect(await content.getProject(env.ctx, ada, "preview")).toHaveProperty("next", "blocked");
    await env.sql`update tasks set status = 'done', removed = true where project_id = ${project!["id"]} and key = 'a'`;
    expect(await content.getProject(env.ctx, ada, "preview")).toHaveProperty("next", { key: "b", title: "Dependent task" });
    const dependent = await content.startProject(env.ctx, ada, "preview");
    expect((await w.getThread(env.sql, dependent.thread!)).title).toBe("Dependent task");
    await env.sql`update tasks set status = 'done' where project_id = ${project!["id"]}`;
    expect(await content.getProject(env.ctx, ada, "preview")).toHaveProperty("next", "exhausted");
    await env.sql`update tasks set status = 'todo' where project_id = ${project!["id"]} and key = 'c'`;
    await env.sql`update projects set retired = true where id = ${project!["id"]}`;
    expect(await content.getProject(env.ctx, ada, "preview")).toHaveProperty("next", "exhausted");
  });

  test("a plan runs task by task through from_task; progress is measured", async () => {
    const path = "channels/people/decide/channel.yaml";
    const cur = (await active(env.ctx)).files[path]!;
    const d = await createDraft(env.ctx, ada.memberId, { [path]: cur.replace("    dropped:\n", `    task_done:
      kind: settle
      task: done
      create:
        - { id: next, channel: ., from_task: next }
    dropped:
`) }, "task flow");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    await content.writeDoc(env.ctx, ada, { path: "projects/launch/project.yaml", text: "title: Launch\nchannel: people/decide\n" });
    await content.writeDoc(env.ctx, ada, { path: "projects/launch/tasks.yaml", text: `tasks:
  - { key: a, title: Write the notes }
  - { key: b, title: Review the notes, after: [a] }
` });
    const [p] = await content.listProjects(env.ctx, ada);
    expect(p).toMatchObject({ slug: "launch", total: 2, done: 0, current_task: "Write the notes" });
    const started = await content.startProject(env.ctx, ada, "launch");
    const first = started.thread!;
    expect((await w.getThread(env.sql, first)).title).toBe("Write the notes");
    // Taking task_done marks `a` done and starts `b` as a new lineage.
    const r = await w.exitThread(env.ctx, ada, first, { exit: "task_done" });
    expect(r.successors).toHaveLength(1);
    const second = await w.getThread(env.sql, r.successors[0]!.id);
    expect(second.title).toBe("Review the notes");
    expect(second.lineage_id).toBe(second.id);
    const last = await w.exitThread(env.ctx, ada, second.id, { exit: "task_done" });
    expect(last.successors).toHaveLength(0);
    const th = await content.getProject(env.ctx, ada, "launch");
    expect(th.tasks.map((t: any) => t.status)).toEqual(["done", "done"]);
    const msgs = await env.sql`select body from messages where thread_id = ${second.id} and kind = 'exit'`;
    expect(msgs[0]!["body"]).toContain("plan exhausted");
    expect((await search(env.ctx, ada, "notes")).length).toBeGreaterThan(0);
  });
});

describe("content", () => {
  test("replacing needs a base; IDs are stable; patch text is literal; appends never lose writes", async () => {
    await content.writeDoc(env.ctx, ada, { path: "docs/r1.md", text: "# R1\n\nprice: 5\n" });
    const id = (await content.readDoc(env.ctx, ada, "docs/r1.md")).id;
    const e = await content.writeDoc(env.ctx, ada, { path: "docs/r1.md", text: "# R1\n" }).catch((x) => x);
    expect((e as Problem).code).toBe("base_required");
    await content.writeDoc(env.ctx, ada, { path: "docs/r1.md", text: "# R1 without front matter\n", base_rev: "HEAD" });
    expect((await content.readDoc(env.ctx, ada, "docs/r1.md")).id).toBe(id);
    const steal = await content.writeDoc(env.ctx, ada, { path: "docs/r1.md", text: "---\nid: doc_other\n---\nx\n", base_rev: "HEAD" }).catch((x) => x);
    expect((steal as Problem).code).toBe("doc_id");
    await content.patchDoc(env.ctx, ada, { path: "docs/r1.md", find: "without", replace: "costs $& $1" });
    expect((await content.readDoc(env.ctx, ada, "docs/r1.md")).text).toContain("costs $& $1");
    await Promise.all(Array.from({ length: 8 }, (_, i) => content.appendDoc(env.ctx, ada, { path: "docs/log.md", text: `line ${i}` })));
    const log = (await content.readDoc(env.ctx, ada, "docs/log.md")).text;
    for (let i = 0; i < 8; i++) expect(log).toContain(`line ${i}`);
  });

  test("invalid plans are refused before commit; dropped does not satisfy after", async () => {
    const repo = await content.workspace(env.ctx);
    const before = await repo.head();
    const bad = await content.writeDoc(env.ctx, ada, { path: "projects/p2/tasks.yaml", text: "tasks:\n  - { key: a, title: A, after: [b] }\n" }).catch((x) => x);
    expect((bad as Problem).code).toBe("plan_invalid");
    expect(await repo.head()).toBe(before);
    const cyc = await content.writeDoc(env.ctx, ada, { path: "projects/p2/tasks.yaml", text: "tasks:\n  - { key: a, title: A, after: [b] }\n  - { key: b, title: B, after: [a] }\n" }).catch((x) => x);
    expect((cyc as Problem).message).toContain("cycle");
    await content.writeDoc(env.ctx, ada, { path: "projects/p2/project.yaml", text: "title: P2\nchannel: people/decide\n" });
    await content.writeDoc(env.ctx, ada, { path: "projects/p2/tasks.yaml", text: "tasks:\n  - { key: a, title: A }\n  - { key: b, title: B, after: [a] }\n" });
    const [p] = await env.sql`select id from projects where slug = 'p2'`;
    await env.sql`update tasks set status = 'dropped' where project_id = ${p!["id"]} and key = 'a'`;
    const r = await env.sql.begin((t) => content.nextTask(t, p!["id"]));
    expect(r).toBe("blocked");
  });

  test("two same-titled learnings on one day are two files", async () => {
    const a = await content.addLearning(env.ctx, ada, { title: "Same title", body: "one" });
    const b = await content.addLearning(env.ctx, ada, { title: "Same title", body: "two" });
    expect(a.path).not.toBe(b.path);
  });
});

describe("path rules", () => {
  test("a narrowing folder hides its documents (missing, not forbidden); edit follows the most specific rule", async () => {
    const { active: act, createDraft, mergeDraft } = await import("../src/server/config.ts");
    void act;
    const d = await createDraft(env.ctx, ada.memberId, {
      "taxonomy/tags.yaml": `paths:\n  "workspace:docs/hr-7f3a/": { grants: { read: [member:ada, member:codex], edit: [member:ada] } }\n  "workspace:docs/locked.md": { grants: { edit: [member:ada] } }\n`,
    }, "rules");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    await content.writeDoc(env.ctx, ada, { path: "docs/hr-7f3a/pay.md", text: "# Pay\n\nsalary band 7\n" });
    await content.writeDoc(env.ctx, ada, { path: "docs/locked.md", text: "# Locked\n" });
    const claude = env.actor("claude");
    const codex = env.actor("codex");
    expect(((await content.readDoc(env.ctx, claude, "docs/hr-7f3a/pay.md").catch((e) => e)) as Problem).code).toBe("not_found");
    expect((await content.listDocs(env.ctx, claude, { q: "salary" })).length).toBe(0);
    expect((await content.listDocs(env.ctx, codex, { q: "salary" })).length).toBe(1);
    expect(((await content.writeDoc(env.ctx, claude, { path: "docs/hr-7f3a/new.md", text: "x" }).catch((e) => e)) as Problem).code).toBe("not_found");
    expect(((await content.appendDoc(env.ctx, codex, { path: "docs/hr-7f3a/pay.md", text: "more" }).catch((e) => e)) as Problem).code).toBe("forbidden");
    expect(((await content.appendDoc(env.ctx, claude, { path: "docs/locked.md", text: "more" }).catch((e) => e)) as Problem).code).toBe("forbidden");
    expect((await content.readDoc(env.ctx, claude, "docs/locked.md")).title).toBe("Locked");
    // The web offers Delete by docs.read's can.delete, which is the check deleteDoc makes.
    expect((await content.readDoc(env.ctx, claude, "docs/locked.md")).can).toEqual({ delete: false });
    expect(((await content.deleteDoc(env.ctx, claude, "docs/locked.md").catch((e) => e)) as Problem).code).toBe("forbidden");
    expect((await content.readDoc(env.ctx, ada, "docs/locked.md")).can).toEqual({ delete: true });
    expect((await content.readDoc(env.ctx, { ...ada, untrusted: true }, "docs/locked.md")).can).toEqual({ delete: false });
    expect(((await content.mayReadHistory(env.ctx, claude, null).catch((e) => e)) as Problem).code).toBe("forbidden");
  });
});

describe("path rules", () => {
  test("folders, pathspec magic and SHAs do not leak to partial readers; projects follow their plan files", async () => {
    const claude = env.actor("claude");
    // docs/hr-7f3a/ is restricted from claude by the earlier test's rules.
    expect(((await content.mayReadHistory(env.ctx, claude, "docs").catch((e) => e)) as Problem).code).toBe("forbidden");
    // Pathspec magic is a literal (nonexistent) file name: nothing comes back.
    expect(await (await content.workspace(env.ctx)).log(":(glob)**")).toEqual([]);
    const d = await content.readDoc(env.ctx, claude, "docs/locked.md");
    expect(d.sha).toBeUndefined();
    expect((await content.readDoc(env.ctx, ada, "docs/locked.md")).sha).toBeString();
    const { createDraft, mergeDraft, active } = await import("../src/server/config.ts");
    const cur = (await active(env.ctx)).files["taxonomy/tags.yaml"]!;
    const dr = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `${cur}  "workspace:projects/launch/": { grants: { read: [member:ada] } }\n` }, "hide project");
    await mergeDraft(env.ctx, ada, dr.id, dr.version, dr.diff_hash);
    expect((await content.listProjects(env.ctx, claude)).map((p: any) => p.slug)).not.toContain("launch");
    expect(((await content.getProject(env.ctx, claude, "launch").catch((e) => e)) as Problem).code).toBe("not_found");
  });
});

describe("sync changesets", () => {
  test("a batch is all or nothing; stale deletions are refused", async () => {
    await content.writeDoc(env.ctx, ada, { path: "docs/batch-a.md", text: "# A\n\none\n" });
    const a = await content.writeDoc(env.ctx, ada, { path: "docs/batch-b.md", text: "# B\n\none\n" });
    const base = `r${a.rev}`;
    const cur = (await content.readDoc(env.ctx, ada, "docs/batch-b.md")).text;
    await content.writeDoc(env.ctx, ada, { path: "docs/batch-b.md", text: cur.replace("one", "server"), base_rev: "HEAD" });
    const repo = await content.workspace(env.ctx);
    const before = await repo.head();
    const bText = (await content.readDoc(env.ctx, ada, "docs/batch-b.md", base)).text;
    const e = await content.writeBatch(env.ctx, ada, { files: { "docs/batch-a.md": { text: "# A\n\nlocal\n", base }, "docs/batch-b.md": { text: bText.replace("one", "local"), base } } }).catch((x) => x);
    expect((e as Problem).code).toBe("stale_base");
    expect(await repo.head()).toBe(before);
    const del = await content.writeBatch(env.ctx, ada, { files: { "docs/batch-b.md": { text: null, base } } }).catch((x) => x);
    expect((del as Problem).code).toBe("stale_base");
    const ok = await content.writeBatch(env.ctx, ada, { files: { "docs/batch-a.md": { text: "# A\n\nlocal\n", base } } });
    expect(ok.rev).toBeGreaterThan(a.rev);
  });
});

describe("learn from a thread", () => {
  test("can.learn offers a learning to exactly whoever may write under learnings/ (the thread page's Record a learning)", async () => {
    const cur = (await active(env.ctx)).files["taxonomy/tags.yaml"] ?? "";
    const rules = `${cur.includes("paths:") ? cur : `${cur}paths:\n`}  "workspace:learnings/": { grants: { edit: [member:ada] } }\n`;
    const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": rules }, "learnings: ada only");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const th = await w.postRoot(env.ctx, ada, "people/decide", { title: "learn from me", body: "" });
    for (const [who, may] of [[ada, true], [env.actor("codex"), false], [{ ...ada, untrusted: true }, false]] as const) {
      expect((await threadDetail(env.ctx, who, th.id)).can.learn).toBe(may);
      const wrote = await content.addLearning(env.ctx, who, { title: "From the thread", body: "Lesson.", thread_id: th.id }).then(() => true, () => false);
      expect(wrote).toBe(may);
    }
  });

  /** The workspace path rules with these lines in place of any earlier learnings/ ones. */
  async function learningRules(lines: string[], title: string) {
    const cur = (await active(env.ctx)).files["taxonomy/tags.yaml"] ?? "";
    const kept = (cur.includes("paths:") ? cur : `${cur}paths:\n`).split("\n").filter((l) => !l.includes("workspace:learnings/")).join("\n").trimEnd();
    const d = await createDraft(env.ctx, ada.memberId, { "taxonomy/tags.yaml": `${kept}\n${lines.map((l) => `  ${l}\n`).join("")}` }, title);
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  }
  /** What the thread page offers this actor (can.learn), and whether addLearning then writes. */
  async function learnVerdict(who: Actor, thread: string) {
    const offered = (await threadDetail(env.ctx, who, thread)).can.learn;
    const wrote = await content.addLearning(env.ctx, who, { title: "From the thread", body: "Lesson.", thread_id: thread }).then(() => true, () => false);
    return { offered, wrote };
  }

  test("can.learn asks about a new file in learnings/: folder rules decide, an exact-file rule there never does", async () => {
    const th = await w.postRoot(env.ctx, ada, "people/decide", { title: "learn by folder", body: "" });
    const codex = env.actor("codex");
    // (a) A folder rule that does not let codex edit: neither offered nor written.
    await learningRules([`"workspace:learnings/": { grants: { edit: [member:ada] } }`], "learnings: ada only");
    expect(await learnVerdict(codex, th.id)).toEqual({ offered: false, wrote: false });
    // (b) Exact-file rules on other names in the folder (the old probe's, and the new probe's own) change nothing.
    await learningRules([
      `"workspace:learnings/": { grants: { edit: [member:ada, member:codex] } }`,
      `"workspace:learnings/learning.md": { grants: { edit: [member:ada] } }`,
      `"workspace:learnings/new.md": { grants: { read: [member:ada], edit: [member:ada] } }`,
    ], "learnings: exact files");
    expect(await learnVerdict(codex, th.id)).toEqual({ offered: true, wrote: true });
    // (c) A folder rule that lets codex edit: offered and written.
    await learningRules([`"workspace:learnings/": { grants: { edit: [member:codex] } }`], "learnings: codex");
    expect(await learnVerdict(codex, th.id)).toEqual({ offered: true, wrote: true });
    await learningRules([], "learnings: open");
  });

  test("a claim in a sensitive tree is offered no learning, as mayWrite refuses it one", async () => {
    await learningRules([], "learnings: open");
    const chan = (id: string, sensitive: boolean) => [
      "schema: 1", `id: ch_${id}`, `title: ${id}`, "process:",
      "  run: { adapter: t3code, workspace: monorepo, provider: claudeAgent, model: claude-opus-5-5, effort: high }",
      "  exits:", "    done: { kind: settle }",
      "ops:", "  agents: [claude]", "access:", ...(sensitive ? ["  sensitive: true"] : []), "  grants:", "    work: [member:claude]", "",
    ].join("\n");
    const d = await createDraft(env.ctx, ada.memberId, { "channels/learnvault/channel.yaml": chan("learnvault", true), "channels/learnopen/channel.yaml": chan("learnopen", false) }, "learn: sensitive and open");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    const claudeId = (await active(env.ctx)).byHandle.get("claude")!;
    await env.sql`insert into hosts (member_id, adverts) values (${claudeId}, ${env.sql.json({ workspaces: ["monorepo"], capacity: 25, scripts: false, runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }] } as never)})
                  on conflict (id) do update set adverts = excluded.adverts`;
    for (const [path, sensitive] of [["learnvault", true], ["learnopen", false]] as const) {
      const th = await w.postRoot(env.ctx, ada, path, { title: `learn in ${path}`, body: "" });
      const o = await w.offer(env.ctx, claudeId, th.id);
      expect(o?.thread.id).toBe(th.id);
      const claim: Actor = { memberId: claudeId, sessionKind: "claim", claimId: o!.claim_id };
      await w.claim(env.ctx, claim, th.id);
      expect({ path, ...(await learnVerdict(claim, th.id)) }).toEqual({ path, offered: !sensitive, wrote: !sensitive });
    }
  });
});
