// Telemetry's storage (ADR 0018, plan Step 2): the `telemetry` schema and its 11 tables, daily partitions with no default
// one, the telemetry pool (D8), the hourly sweep (D7) and what a backup leaves out.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { compile, type ConfigError } from "../src/domain/config.ts";
import { backup, TELEMETRY_EXCLUDED } from "../src/server/backup.ts";
import { workspace } from "../src/server/content.ts";
import { seedFiles } from "../src/server/seed.ts";
import { telemetrySweep } from "../src/server/telemetry-issues.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";
import { apply } from "./support/telemetry.ts";

let env: TestEnv;
const dirs: string[] = [];
const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
const dayOffset = (n: number) => new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) + n * 86_400_000);
const partitions = async () =>
  (await env.sql<{ name: string }[]>`select c.relname as name from pg_inherits i join pg_class c on c.oid = i.inhrelid
                                      where i.inhparent = 'telemetry.error_events'::regclass order by 1`).map((r) => r.name);

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
});
afterAll(async () => {
  await env.close();
  Bun.spawnSync(["rm", "-rf", ...dirs]);
});

describe("migration 0042", () => {
  // The plan's data model says "Tables: 11" but lists 12; these are the 12 it lists.
  test("the telemetry schema holds exactly the tables of the data model", async () => {
    const rows = await env.sql<{ name: string; kind: string }[]>`
      select c.relname as name, c.relkind as kind from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'telemetry' and c.relkind in ('r', 'p') and not c.relispartition order by 1`;
    // P2's migration 0049 adds its 8 (plan telemetry-p2 "Data model"), plus adoption's first-seen actors, the rollup
    // watermark and the leader jobs' health; P3's 0056 DAU's per-day counts and the uploaded source maps.
    expect(rows.map((r) => r.name)).toEqual([
      "analytics_actors_daily", "analytics_actors_first", "analytics_dau", "analytics_events", "analytics_hourly", "analytics_rollup", "db_statements",
      "error_events", "error_issue_hourly", "error_issue_transitions", "error_issue_users", "error_issues",
      "feature_flag_changes", "feature_flags", "feedback", "gates", "ingest_batches", "ingest_drops", "keys", "leader_jobs", "metrics_minute", "projects",
      "release_fixes", "releases", "sourcemaps",
    ]);
  });

  test("error_events is partitioned by day on received_at, with no default partition and today's partitions made", async () => {
    const [p] = await env.sql<{ strategy: string; def: number; key: string }[]>`
      select pt.partstrat as strategy, pt.partdefid::int as def, pg_get_partkeydef(pt.partrelid) as key from pg_partitioned_table pt
      where pt.partrelid = 'telemetry.error_events'::regclass`;
    expect(p).toEqual({ strategy: "r", def: 0, key: "RANGE (received_at)" });
    expect(await partitions()).toEqual(expect.arrayContaining([`error_events_${ymd(dayOffset(0))}`, `error_events_${ymd(dayOffset(1))}`]));
    const idx = await env.sql<{ def: string }[]>`select indexdef as def from pg_indexes where schemaname = 'telemetry' and tablename = 'error_events'`;
    expect(idx.map((i) => i.def.replace(/^.* USING btree /, ""))).toEqual(expect.arrayContaining(["(trace_id)", "(issue_id, received_at)"]));
    // An insert outside every partition fails: ingest checks first and counts it (no_partition).
    const err = await env.tsql`insert into error_events (project_id, received_at, event_id, issue_id, payload) values ('tp_mue', now() + interval '400 days', gen_random_uuid(), 'ei_x', '{}')`
      .then(() => null, (e: Error) => e.message);
    expect(err).toMatch(/no partition/);
  });

  test("Mue's own project is seeded as number 1; the plan's added columns are there", async () => {
    expect([...await env.tsql`select id, num, slug from projects`]).toEqual([{ id: "tp_mue", num: 1, slug: "mue" }]);
    const cols = await env.sql<{ t: string; c: string }[]>`
      select table_name as t, column_name as c from information_schema.columns where table_schema = 'telemetry'
      and (table_name, column_name) in (('projects', 'minute_at'), ('projects', 'minute_events'), ('ingest_batches', 'answer'), ('releases', 'registered_at')) order by 1, 2`;
    expect(cols.length).toBe(4);
  });
});

describe("migration 0058", () => {
  // A failed release is rolled back by itself with its migrations applied: the release before 0058 must still write.
  test("the previous release's writes still work: an analytics row with `sample_rate`, the run stamp with `writer`", async () => {
    await env.tsql`insert into analytics_events (project_id, received_at, uuid, occurred_at, event, sample_rate, wire) values ('tp_mue', now(), gen_random_uuid(), now(), 'before_0058', 0.5, 'capture-v1')`;
    expect([...await env.tsql`select sum(1 / sample_rate)::int as n from analytics_events where event = 'before_0058'`]).toEqual([{ n: 2 }]);
    const stamp = (writer: string) => env.tsql<{ prev: string | null }[]>`
      insert into leader_jobs as j (name, last_ok_at, writer) values ('test 0058', now(), ${writer})
      on conflict (name) do update set last_ok_at = now(), writer = excluded.writer
      returning (select writer from leader_jobs where name = 'test 0058') as prev`;
    try {
      expect((await stamp("a"))[0]!.prev).toBeNull();
      expect((await stamp("b"))[0]!.prev).toBe("a");
    } finally {
      await env.tsql`delete from leader_jobs where name = 'test 0058'`;
      await env.tsql`delete from analytics_events where event = 'before_0058'`;
    }
  });
});

describe("the telemetry pool (D8)", () => {
  test("search_path telemetry, 5 connections (4 + the leader's lease), the work pool's timeouts", async () => {
    const [s] = await env.tsql<{ search_path: string; statement_timeout: string; lock_timeout: string; idle: string }[]>`
      select current_setting('search_path') as search_path, current_setting('statement_timeout') as statement_timeout,
             current_setting('lock_timeout') as lock_timeout, current_setting('idle_in_transaction_session_timeout') as idle`;
    expect(s).toEqual({ search_path: "telemetry", statement_timeout: "5s", lock_timeout: "2s", idle: "10s" });
    expect((env.tsql.options as unknown as { max: number }).max).toBe(5);
    expect(env.ctx.tsql).toBe(env.tsql);
    // Unqualified names are telemetry's: its `projects` is not the work schema's.
    const [row] = await env.tsql<{ n: number }[]>`select count(*)::int as n from projects where slug = 'mue'`;
    expect(row!.n).toBe(1);
  });
});

describe("the hourly sweep (D7)", () => {
  test("creates today and 7 days ahead, drops partitions past the longest retention, prunes old batches", async () => {
    await env.tsql`select ensure_partition(${ymd(dayOffset(-45)).replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3")}::date)`;
    await env.tsql`select ensure_partition(${ymd(dayOffset(-20)).replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3")}::date)`;
    await env.tsql`insert into ingest_batches (gate_id, webhook_id, at) values ('tg_x', 'old', now() - interval '25 hours'), ('tg_x', 'new', now())`;
    const r = await telemetrySweep(env.ctx);
    expect(r.skipped).toEqual([]);
    expect(r.dropped).toEqual([`error_events_${ymd(dayOffset(-45))}`]);
    const names = await partitions();
    for (let i = 0; i <= 7; i++) expect(names).toContain(`error_events_${ymd(dayOffset(i))}`);
    expect(names).toContain(`error_events_${ymd(dayOffset(-20))}`);
    expect((await env.tsql`select webhook_id from ingest_batches`).map((b) => b["webhook_id"])).toEqual(["new"]);
    // Again: nothing to do.
    expect(await telemetrySweep(env.ctx)).toEqual({ created: [], dropped: [], skipped: [] });
  });

  test("keeps partitions a project's longer retention_days still needs", async () => {
    const ada = env.actor("ada");
    await env.tsql`insert into projects (id, slug, title) values ('tp_long', 'long', 'Long')`;
    await apply(env, ada, { "telemetry/long.yaml": "retention_days: 60\n" });
    const old = dayOffset(-45);
    await env.tsql`select ensure_partition(${old.toISOString().slice(0, 10)}::date)`;
    const r = await telemetrySweep(env.ctx);
    expect(r.dropped).toEqual([]);
    expect(await partitions()).toContain(`error_events_${ymd(old)}`);
    await apply(env, ada, { "telemetry/long.yaml": null });
    expect((await telemetrySweep(env.ctx)).dropped).toEqual([`error_events_${ymd(old)}`]);
  });

  test("DDL that would wait more than 2 s for its lock is skipped, not failed, and done on the next run", async () => {
    const last = `error_events_${ymd(dayOffset(7))}`;
    await env.tsql.unsafe(`drop table ${last}`);
    let r: Awaited<ReturnType<typeof telemetrySweep>> | null = null;
    await env.sql.begin(async (t) => {
      await t`lock table telemetry.error_events in access exclusive mode`;
      r = await telemetrySweep(env.ctx);
    });
    expect(r!.skipped).toEqual([last]);
    expect(await partitions()).not.toContain(last);
    expect((await telemetrySweep(env.ctx)).created).toEqual([last]);
  });

  test("user hashes not seen on their issue within their project's retention are pruned", async () => {
    await env.tsql`insert into error_issues (id, project_id, fingerprint_hash, grouping_version, type, culprit, level, platform, first_seen, last_seen)
                   values ('ei_stale', 'tp_mue', 'stale', 1, 'E', '', 'error', 'other', now() - interval '40 days', now() - interval '40 days'),
                          ('ei_live', 'tp_mue', 'live', 1, 'E', '', 'error', 'other', now() - interval '40 days', now())`;
    await env.tsql`insert into error_issue_users (issue_id, user_hash, at) values ('ei_stale', 'a', now() - interval '40 days'), ('ei_live', 'b', now() - interval '40 days'), ('ei_live', 'c', now())`;
    await telemetrySweep(env.ctx);
    expect((await env.tsql`select issue_id, user_hash from error_issue_users order by 1, 2`).map((u) => `${u["issue_id"]}/${u["user_hash"]}`)).toEqual(["ei_live/c"]);
  });

  test("retention per project: partitions go at the longest, a shorter project's events and user hashes past its own (M5)", async () => {
    const ada = env.actor("ada");
    await env.tsql`insert into projects (id, slug, title) values ('tp_week', 'week', 'Week'), ('tp_twomonths', 'twomonths', 'Two months')`;
    await apply(env, ada, { "telemetry/week.yaml": "retention_days: 7\n", "telemetry/twomonths.yaml": "retention_days: 60\n" });
    const ago = (d: number) => dayOffset(-d);
    for (const d of [10, 45, 70]) await env.tsql`select ensure_partition(${ago(d).toISOString().slice(0, 10)}::date)`;
    await env.tsql`insert into error_issues (id, project_id, fingerprint_hash, grouping_version, type, culprit, level, platform, first_seen, last_seen)
                   values ('ei_week', 'tp_week', 'w', 1, 'E', '', 'error', 'other', now(), now()), ('ei_two', 'tp_twomonths', 't', 1, 'E', '', 'error', 'other', now(), now())`;
    // Whole 24-hour days, not `days =>`: a calendar day in the session's time zone moves by the DST hour, so near UTC
    // midnight the row would miss the UTC partition made above (P4-15).
    for (const [issue, project, d] of [["ei_week", "tp_week", 10], ["ei_week", "tp_week", 0], ["ei_two", "tp_twomonths", 10], ["ei_two", "tp_twomonths", 45], ["ei_two", "tp_twomonths", 70]] as const) {
      await env.tsql`insert into error_events (project_id, received_at, event_id, issue_id, payload) values (${project}, now() - make_interval(hours => ${d * 24}), ${crypto.randomUUID()}, ${issue}, '{}')`;
    }
    await env.tsql`insert into error_issue_users (issue_id, user_hash, at) values ('ei_week', 'old', now() - interval '10 days'), ('ei_week', 'new', now()), ('ei_two', 'kept', now() - interval '10 days')`;
    const r = await telemetrySweep(env.ctx);
    expect(r.dropped).toContain(`error_events_${ymd(ago(70))}`);
    expect(r.dropped).not.toContain(`error_events_${ymd(ago(45))}`);
    const left = await env.tsql<{ issue_id: string; days: number }[]>`
      select issue_id, round(extract(epoch from now() - received_at) / 86400)::int as days from error_events where issue_id in ('ei_week', 'ei_two') order by 1, 2`;
    expect(left.map((x) => `${x.issue_id}:${x.days}`)).toEqual(["ei_two:10", "ei_two:45", "ei_week:0"]);
    expect((await env.tsql`select user_hash from error_issue_users where issue_id in ('ei_week', 'ei_two') order by 1`).map((u) => u["user_hash"])).toEqual(["kept", "new"]);
    await apply(env, ada, { "telemetry/week.yaml": null, "telemetry/twomonths.yaml": null });
  });

  test("actor hashes (daily and first seen) go past their project's analytics.retention_days", async () => {
    const ada = env.actor("ada");
    await env.tsql`insert into projects (id, slug, title) values ('tp_amonth', 'amonth', 'A month') on conflict do nothing`;
    await apply(env, ada, { "telemetry/amonth.yaml": "analytics:\n  retention_days: 30\n" });
    for (const d of [10, 40]) {
      await env.tsql`insert into analytics_actors_daily (project_id, day, distinct_hash) values ('tp_amonth', (now() - make_interval(days => ${d}))::date, ${`h${d}`})`;
      await env.tsql`insert into analytics_actors_first (project_id, event, distinct_hash, release, occurred_at, uuid) values ('tp_amonth', 'visit', ${`h${d}`}, '', now() - make_interval(days => ${d}), gen_random_uuid())`;
    }
    await telemetrySweep(env.ctx);
    expect((await env.tsql`select distinct_hash from analytics_actors_daily where project_id = 'tp_amonth'`).map((r) => r["distinct_hash"])).toEqual(["h10"]);
    expect((await env.tsql`select distinct_hash from analytics_actors_first where project_id = 'tp_amonth'`).map((r) => r["distinct_hash"])).toEqual(["h10"]);
    await apply(env, ada, { "telemetry/amonth.yaml": null });
  });

  test("retention_days is bounded where the policy is read (1 to 3650), so the sweep's dates stay valid", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const errors = (days: string) => {
      try {
        compile("cf_t", { ...files, "telemetry/long.yaml": `retention_days: ${days}\n` });
        return [];
      } catch (e) {
        return (e as ConfigError).invalid.map((i) => i.message);
      }
    };
    expect(errors("3650")).toEqual([]);
    expect(errors("3651")).toEqual(["retention_days is a whole number from 1 to 3650 (got 3651)"]);
    expect(errors("100000000")).toEqual(["retention_days is a whole number from 1 to 3650 (got 100000000)"]);
    expect(errors("0")).toEqual(["retention_days is a whole number from 1 to 3650 (got 0)"]);
  });
  test("analytics.retention_days is bounded the same (1 to 3650): an oversized value never reaches the sweep", async () => {
    const files = await seedFiles({ handle: "ada", name: "Ada" });
    const errors = (days: string) => {
      try {
        compile("cf_t", { ...files, "telemetry/long.yaml": `analytics:\n  retention_days: ${days}\n` });
        return [];
      } catch (e) {
        return (e as ConfigError).invalid.map((i) => i.message);
      }
    };
    expect(errors("3650")).toEqual([]);
    expect(errors("5000000")).toEqual(["analytics.retention_days is a whole number from 1 to 3650 (got 5000000)"]);
  });
});

describe("admin backup", () => {
  test("keeps issue rows and leaves out event, user-hash and batch data", async () => {
    await workspace(env.ctx);
    await env.tsql`insert into error_events (project_id, received_at, event_id, issue_id, payload) values ('tp_mue', now(), gen_random_uuid(), 'ei_live', '{"secret": "event-data"}')`;
    await env.tsql`insert into ingest_batches (gate_id, webhook_id) values ('tg_x', 'kept-out')`;
    const o = env.sql.options as unknown as { host: string[]; port: number[]; database: string };
    const dest = mkdtempSync(`${tmpdir()}/mue-tbackup-`);
    dirs.push(dest);
    backup(env.ctx.dataDir, dest, ["-h", o.host[0]!, "-p", String(o.port[0]!), o.database], "s3://x/y");
    const toc = Bun.spawnSync(["pg_restore", "-l", `${dest}/mue.dump`]).stdout.toString();
    const data = toc.split("\n").filter((l) => l.includes("TABLE DATA telemetry ")).map((l) => l.replace(/^.*TABLE DATA telemetry (\S+).*$/, "$1")).sort();
    // P2: raw analytics, actors, metric minutes and feedback are left out too; flags, their changes and rollups are kept
    // (P3: DAU's counts with them).
    expect(data).toEqual([
      "analytics_dau", "analytics_hourly", "analytics_rollup", "db_statements", "error_issue_hourly", "error_issue_transitions", "error_issues", "feature_flag_changes", "feature_flags", "gates", "ingest_drops", "keys",
      "leader_jobs", "projects", "release_fixes", "releases", "sourcemaps",
    ]);
    // The excluded tables are still created on restore, empty.
    expect(toc).toMatch(/TABLE telemetry error_events_\d{8}/);
    expect(toc).toMatch(/TABLE telemetry error_issue_users /);
    expect(toc).toMatch(/TABLE telemetry analytics_events_\d{8}/);
    expect(toc).toMatch(/TABLE telemetry feedback /);
    expect(TELEMETRY_EXCLUDED).toEqual([
      "telemetry.error_events*", "telemetry.error_issue_users", "telemetry.ingest_batches",
      "telemetry.analytics_events*", "telemetry.analytics_actors_daily", "telemetry.analytics_actors_first", "telemetry.metrics_minute*", "telemetry.feedback",
    ]);
  });
});
