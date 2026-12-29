import { afterAll, beforeAll, expect, test } from "bun:test";
import { newId } from "../src/domain/ids.ts";
import { messagePage, threadDetail } from "../src/server/views.ts";
import { postRoot } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
beforeAll(async () => { env = await testEnv(); });
afterAll(() => env.close());

test("history ranges identify pages with identical timestamps and remain correct after an append", async () => {
  const actor = env.actor("ada");
  const thread = await postRoot(env.ctx, actor, "general", { title: "History ranges", body: "Start" });
  const timestamp = new Date();
  const start = Date.now() + 1_000;
  const rows = Array.from({ length: 408 }, (_, i) => ({ id: newId("ms", start + i), thread_id: thread.id, author_kind: "member", author_id: actor.memberId, trust: "trusted", kind: "post", body: `History message ${i + 1}`, created_at: timestamp }));
  await env.sql`insert into messages ${env.sql(rows)}`;
  await env.sql`update messages set created_at = ${timestamp} where thread_id = ${thread.id}`;
  const ordered = await env.sql<{ id: string }[]>`select id from messages where thread_id = ${thread.id} order by id`;

  const latest = await threadDetail(env.ctx, actor, thread.id);
  expect(latest.message_range).toEqual({ start: 210, end: 409, total: 409 });
  expect(latest.messages[0]).not.toHaveProperty("preceding_count");
  expect(latest.messages[0]).not.toHaveProperty("total_count");
  expect(latest.messages.map((m) => m.id)).toEqual(ordered.slice(209).map((m) => m.id));
  expect(latest.older).toBe(ordered[209]!.id);
  const earlier = await threadDetail(env.ctx, actor, thread.id, latest.older!);
  expect(earlier.message_range).toEqual({ start: 10, end: 209, total: 409 });
  expect(earlier.messages.map((m) => m.id)).toEqual(ordered.slice(9, 209).map((m) => m.id));
  const first = await threadDetail(env.ctx, actor, thread.id, earlier.older!);
  expect(first.message_range).toEqual({ start: 1, end: 9, total: 409 });
  expect(first.messages.map((m) => m.id)).toEqual(ordered.slice(0, 9).map((m) => m.id));
  expect(first.older).toBeNull();

  const added = newId("ms", start + 60_000);
  await env.sql`insert into messages (id, thread_id, author_kind, author_id, trust, kind, body) values (${added}, ${thread.id}, 'member', ${actor.memberId}, 'trusted', 'post', 'A new message')`;
  const refreshed = await threadDetail(env.ctx, actor, thread.id, latest.older!);
  expect(refreshed.message_range).toEqual({ start: 10, end: 209, total: 410 });
  expect(refreshed.messages.map((m) => m.id)).toEqual(earlier.messages.map((m) => m.id));
  const newest = await threadDetail(env.ctx, actor, thread.id);
  expect(newest.message_range).toEqual({ start: 211, end: 410, total: 410 });
  expect(newest.messages.at(-1)?.id).toBe(added);
});

test("short and empty history windows have honest range metadata", async () => {
  const actor = env.actor("ada");
  const thread = await postRoot(env.ctx, actor, "general", { title: "Short history", body: "Only message" });
  const short = await threadDetail(env.ctx, actor, thread.id);
  expect(short.message_range).toEqual({ start: 1, end: 1, total: 1 });
  expect(short.older).toBeNull();
  const empty = await threadDetail(env.ctx, actor, thread.id, short.messages[0]!.id);
  expect(empty.messages).toEqual([]);
  expect(empty.message_range).toBeNull();
  expect(empty.older).toBeNull();
});

test("a page of a long thread counts the thread once, however few rows the planner expects", async () => {
  const actor = env.actor("ada");
  const thread = await postRoot(env.ctx, actor, "general", { title: "Long history", body: "Start" });
  // Thousands of one-message threads, analyzed before this one grows: the planner expects a page of one row, the
  // estimate under which counting again for each row of the page looks free.
  const ch = env.snap.byPath.get("general")!;
  await env.sql`insert into threads (id, channel_id, lineage_id, title, config_rev, process_id, state, eff_prio, lineage_created_at, author_kind)
                select 'th_one' || g, ${ch}, 'th_one' || g, 't', ${env.snap.rev}, ${ch}, 'settled', 1, now(), 'system' from generate_series(1, 3000) g`;
  await env.sql`insert into messages (id, thread_id, author_kind, trust, kind, body)
                select 'ms_one' || g, 'th_one' || g, 'system', 'trusted', 'post', 'Only message' from generate_series(1, 3000) g`;
  await env.sql`analyze messages`;
  const start = Date.now() + 1_000;
  const rows = Array.from({ length: 1_600 }, (_, i) => ({ id: newId("ms", start + i), thread_id: thread.id, author_kind: "member", author_id: actor.memberId, trust: "trusted", kind: "post", body: `Long message ${i + 1}` }));
  await env.sql`insert into messages ${env.sql(rows)}`;
  const ids = (await env.sql<{ id: string }[]>`select id from messages where thread_id = ${thread.id} order by id`).map((m) => m.id);
  expect(ids).toHaveLength(1_601);

  // The latest page, one in the middle, one exactly full, a short one, a single row and an empty one.
  for (const end of [1_601, 1_000, 200, 50, 1, 0]) {
    const from = Math.max(0, end - 200);
    const page = await messagePage(env.ctx, thread.id, ids[end]);
    expect(page.map((m) => [m.id, m.preceding_count, m.total_count])).toEqual(ids.slice(from, end).map((id) => [id, from, 1_601]));
  }

  for (const before of [undefined, ids[1_000]]) {
    const plan = (await env.sql`explain (analyze, buffers) ${messagePage(env.ctx, thread.id, before)}`).map((r) => Object.values(r)[0]).join("\n");
    const loops = [...plan.matchAll(/ on messages.*loops=(\d+)/g)].map((m) => Number(m[1]));
    expect(loops.length, plan).toBeGreaterThanOrEqual(2);
    expect(Math.max(...loops), plan).toBe(1);
  }
});
