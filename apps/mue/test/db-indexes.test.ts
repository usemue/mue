// Migration 0057's indexes, by the plans of the server's own queries: each new one is read by the function it was added
// for, and a swarm's seats are still found by index without `swarm_seats_swarm`.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { active } from "../src/server/config.ts";
import { makeCtx, type Ctx } from "../src/server/context.ts";
import { connect, type Sql } from "../src/server/db.ts";
import * as ops from "../src/server/ops.ts";
import * as views from "../src/server/views.ts";
import { openChannels } from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
/** One connection, so its index reads can be flushed to the statistics and counted. */
let one: Sql;
let ctx: Ctx;

/** How often `fn` read `index`. */
async function reads(index: string, fn: () => Promise<unknown>): Promise<number> {
  const count = async () => {
    await one`select pg_stat_force_next_flush()`;
    return Number((await one<{ n: string }[]>`select idx_scan n from pg_stat_user_indexes where indexrelname = ${index}`)[0]!.n);
  };
  const before = await count();
  await fn();
  return (await count()) - before;
}

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  const { sql } = env;
  const ada = env.actor("ada").memberId;
  const ch = env.snap.byPath.get("general")!;
  // Mostly settled threads, half with an ask, and many lifted kill switches: a history, so the planner has a choice.
  await sql`insert into threads (id, channel_id, lineage_id, title, config_rev, process_id, state, eff_prio, lineage_created_at, author_kind)
            select 'th_ix' || g, ${ch}, 'th_ix' || g, repeat('t', 200), ${env.snap.rev}, ${ch},
                   case when g % 100 = 0 then 'failed' when g % 100 = 1 then 'waiting' when g % 100 = 2 then 'blocked' else 'settled' end, 1, now(), 'system'
            from generate_series(1, 3000) g`;
  await sql`insert into lineages (root_id, config_rev, process_id, title) select id, config_rev, process_id, title from threads where id like 'th_ix%'`;
  await sql`insert into questions (id, thread_id, blocking, to_kind, body, pattern, answered_at)
            select 'q_ix' || g, 'th_ix' || g, true, 'system', repeat('b', 200), 'question', now() from generate_series(1, 3000, 2) g`;
  await sql`insert into kill_switches (id, scope_kind, scope_id, mode, reason, set_by, lifted_at)
            select 'ks_ix' || g, 'channel_tree', ${ch}, 'stop', repeat('r', 200), ${ada}, case when g > 1 then now() end from generate_series(1, 1000) g`;
  await sql`analyze threads, questions, kill_switches`;
  one = connect({ host: sql.options.host[0]!, port: sql.options.port[0]!, database: sql.options.database, max: 1 });
  ctx = makeCtx(one, "/tmp", "http://test");
  await active(ctx);
});
afterAll(async () => {
  await one.end();
  await env.close();
});

test("a thread page finds its asks by index", async () => {
  expect(await reads("questions_thread", () => views.threadDetail(ctx, env.actor("ada"), "th_ix1"))).toBeGreaterThan(0);
});

test("channel counts, a state tab, the failed list and doctor find threads by state", async () => {
  const ada = env.actor("ada");
  for (const fn of [() => views.listChannels(ctx, ada), () => views.channelThreads(ctx, ada, "general", { state: "waiting" }), () => views.failedThreads(ctx, ada), () => ops.doctor(ctx, ada)]) {
    expect(await reads("threads_state_channel", fn)).toBeGreaterThan(0);
  }
});

test("an offer check reads only the kill switches still on, however many were lifted", async () => {
  const chans = [...env.snap.channels.values()];
  let open: string[] = [];
  const n = await reads("kill_switches_active", async () => {
    open = (await one.begin((t) => openChannels(t, env.snap, env.snap.byHandle.get("claude")!, chans))).map((c) => c.path);
  });
  expect(n).toBe(1);
  expect(open).not.toContain("general");
  expect(open).toContain("dev/implement");
});

test("a swarm's seats are found by swarm_seats_member, the only index left on their swarm", async () => {
  const idx = await env.sql<{ indexname: string }[]>`select indexname from pg_indexes where tablename = 'swarm_seats' order by 1`;
  expect(idx.map((r) => r.indexname)).toEqual(["swarm_seats_member", "swarm_seats_pkey", "swarm_seats_thread"]);
  const plan = await env.sql.begin(async (t) => {
    await t`set local enable_seqscan = off`;
    return (await t.unsafe("explain select * from swarm_seats where swarm_thread = 'th_x'")).map((r) => Object.values(r)[0]).join("\n");
  });
  expect(plan).toContain("swarm_seats_member");
});
