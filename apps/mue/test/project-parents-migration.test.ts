// Migration 0060 (ADR 0025) and the way back docs/projects.md gives: the SQL is read from there, so the two cannot drift.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as content from "../src/server/content.ts";
import { migrate } from "../src/server/db.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
beforeAll(async () => { env = await testEnv(); });
afterAll(() => env.close());

const page = readFileSync(`${import.meta.dir}/../docs/projects.md`, "utf8");
const back = /### Several parents: deploying, and going back[\s\S]*?```sql\n([\s\S]*?)```/.exec(page)![1]!;
const find = /### Several parents: deploying, and going back[\s\S]*?```sh\n([\s\S]*?)```/.exec(page)![1]!.trim();
const add = (slug: string, parents: string[]) => env.sql`insert into projects (id, repo, slug, title, parent_slugs) values (${`pj_${slug}`}, 'workspace', ${slug}, ${slug}, ${parents})`;
const column = async (name: "parent_slug" | "parent_slugs") => Object.fromEntries((await env.sql<{ slug: string; v: unknown }[]>`select slug, ${env.sql(name)} v from projects order by slug`).map((r) => [r.slug, r.v]));

test("going back restores parent_slug and keeps the lists; migrating again keeps those whose first parent stayed", async () => {
  await add("none", []);
  await add("one", ["a"]);
  await add("several", ["a", "b"]);
  await add("moved", ["a", "b"]);
  await add("cleared", ["a", "b"]);
  const c = await env.sql.reserve();
  try {
    await c.unsafe(back).simple();
  } finally {
    c.release();
  }
  expect(await column("parent_slug")).toEqual({ none: null, one: "a", several: "a", moved: "a", cleared: "a" });
  // What the older server does: it writes parent_slug alone, and makes projects without a list.
  await env.sql`update projects set parent_slug = 'c' where slug = 'moved'`;
  await env.sql`update projects set parent_slug = null where slug = 'cleared'`;
  await env.sql`insert into projects (id, repo, slug, title, parent_slug) values ('pj_new', 'workspace', 'new', 'new', 'one')`;
  await migrate(env.sql);
  expect(await column("parent_slugs")).toEqual({ none: [], one: ["a"], several: ["a", "b"], moved: ["c"], cleared: [], new: ["one"] });
  expect(await env.sql`select 1 from information_schema.columns where table_name = 'projects' and column_name = 'parent_slug'`).toHaveLength(0);
});

test("the docs' search finds every parent an older server cannot read, one-item lists written by hand too", async () => {
  const files = {
    text: "title: T\nparent: support\n", quoted: 'title: T\nparent: "support"\n', none: "title: T\ngoal: A parent company.\n",
    one: "title: T\nparent: [support]\n", block: "title: T\nparent:\n  - support\n", flush: "title: T\nparent: # its department\n- support\n", several: "title: T\nparent: [a, b]\n", flow: '{ "title": "T", "parent": ["support"] }\n',
  };
  const repo = await content.workspace(env.ctx);
  await repo.write(Object.fromEntries(Object.entries(files).map(([s, t]) => [`projects/${s}/project.yaml`, t])), { handle: "ada", id: env.actor("ada").memberId }, "by hand");
  const r = Bun.spawnSync(["sh", "-c", find], { env: { ...process.env, MUE_HOME: env.ctx.dataDir } });
  const found = r.stdout.toString().split("\n").flatMap((l) => /projects\/([^/]+)\//.exec(l)?.[1] ?? []);
  expect(found.sort()).toEqual(["block", "flow", "flush", "one", "several"]);
});
