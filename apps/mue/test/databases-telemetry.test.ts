// Mue's own telemetry as a database (ADR 0012, ADR 0018): the example file and the operator's SQL on the real
// `telemetry` schema, with an admin login that owns nothing, behind a router that names a branch in the user (PlanetScale).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import type { Actor } from "../src/domain/access.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as dbs from "../src/server/databases.ts";
import { migrate } from "../src/server/db.ts";
import { scramVerifier } from "../src/server/dbengines.ts";
import { setSecret } from "../src/server/secrets.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const DIR = new URL("../examples/databases/", import.meta.url).pathname;
const DB = "mue-telemetry", BRANCH = "nk35mx55qq";
const EXCLUDED = ["gates", "ingest_batches", "keys"];

let env: TestEnv;
let ada: Actor, codex: Actor;
let router: net.Server;
const logins = new Set<string>();

const query = (sql: string, actor = codex) => dbs.query(env.ctx, actor, DB, sql);
const refusal = (sql: string) => query(sql).then((r) => `answered ${JSON.stringify(r.rows)}`, (e) => (e instanceof Problem ? e.message : String(e)));

async function apply(files: Record<string, string>) {
  const d = await createDraft(env.ctx, ada.memberId, files, "databases");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
}

/** Passes a connection on when the startup packet's user ends in `.<branch>`, which Postgres never sees. */
function route(socket: string): Promise<net.Server> {
  const server = net.createServer((client) => {
    client.on("error", () => {});
    client.once("data", (d: Buffer) => {
      const fields = d.subarray(8, d.readInt32BE(0) - 1).toString().split("\0");
      const at = fields.indexOf("user") + 1;
      logins.add(fields[at]!);
      if (!fields[at]!.endsWith(`.${BRANCH}`)) return void client.destroy();
      fields[at] = fields[at]!.slice(0, -BRANCH.length - 1);
      const body = Buffer.from(`${fields.join("\0")}\0`);
      const head = Buffer.alloc(8);
      head.writeInt32BE(body.length + 8, 0);
      head.writeInt32BE(196608, 4);
      const up = net.connect(socket);
      up.on("error", () => client.destroy());
      up.write(Buffer.concat([head, body]));
      client.pipe(up).pipe(client);
    });
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  codex = { ...env.actor("codex"), sessionKind: "claim" };
  const { host, port, database } = env.sql.options;
  const at = { host: String(host[0]), port: Number(port[0]), database: String(database) };
  const p = Bun.spawnSync(["psql", "-X", "-v", "ON_ERROR_STOP=1", "-h", at.host, "-p", String(at.port), "-d", at.database, "-f", `${DIR}mue-telemetry.sql`], { stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  await env.sql.unsafe(`alter role mue_dbadmin password '${scramVerifier("admin-pw")}'`);
  router = await route(`${at.host}/.s.PGSQL.${at.port}`);
  const file = readFileSync(`${DIR}mue-telemetry.yaml`, "utf8")
    .replace("host: db.internal", "host: 127.0.0.1").replace("port: 5432", `port: ${(router.address() as net.AddressInfo).port}`)
    .replace("database: postgres", `database: ${at.database}`).replace("ssl: verify-full", "ssl: disable")
    .replace("admin_user: mue_dbadmin", `admin_user: mue_dbadmin.${BRANCH}`).replace("[role:owner]", "[member:codex]");
  await apply({ "secrets.yaml": "mue-db-admin:\n  grants: { edit: [member:ada] }\n", "databases/mue-telemetry.yaml": file });
  await setSecret(env.ctx, ada, "mue-db-admin", "admin-pw");
  await env.tsql.unsafe(`
    insert into error_issues (id, project_id, fingerprint_hash, grouping_version, type, culprit, level, platform, first_seen, last_seen)
      values ('ei_1', 'tp_mue', 'fp', 2, 'TypeError', 'GET /x', 'error', 'javascript', now(), now());
    insert into error_events (project_id, received_at, event_id, issue_id, release, trace_id, user_hash, payload, frames_sym)
      values ('tp_mue', now(), gen_random_uuid(), 'ei_1', '1.0', 'tr_1', 'uh_1', '{"m":"raw"}', '[{"f":"raw"}]');
    insert into analytics_events (project_id, received_at, uuid, occurred_at, event, distinct_hash, props, wire)
      values ('tp_mue', now(), gen_random_uuid(), now(), 'opened', 'uh_1', '{"p":"raw"}', 'mue');
    insert into metrics_minute (project_id, minute, kind, name, release, count, errors, hist)
      values ('tp_mue', date_trunc('minute', now()), 'route', 'GET /x', '1.0', 7, 1, '{1}');
    insert into feedback (id, project_id, message, contact_hash, url, payload) values ('fb_1', 'tp_mue', 'raw', 'ch', 'http://raw', '{"r":"raw"}')`);
});

afterAll(async () => {
  router?.close();
  await env.close();
});

test("an admin login that owns nothing provisions it, and a second pass changes nothing", async () => {
  const r = await dbs.sync(env.ctx, ada, DB, {});
  expect(r.degraded).toBe(false);
  expect(r.actions).toContain("create user mue_codex for @codex");
  expect((await dbs.sync(env.ctx, ada, DB, {})).actions).toEqual([]);
  expect((await query("select current_user::text")).rows).toEqual([["mue_codex"]]);
  expect(logins).toEqual(new Set([`mue_dbadmin.${BRANCH}`, `mue_codex.${BRANCH}`]));
});

test("it reads every telemetry table but the excluded ones, and nothing else of Mue's", async () => {
  const all = (await env.sql<{ n: string }[]>`select relname as n from pg_class where relnamespace = 'telemetry'::regnamespace and relkind in ('r', 'p') and not relispartition order by 1`).map((r) => r.n);
  const reached = (await dbs.schema(env.ctx, codex, DB)).tables.map((t) => t.name);
  // A new telemetry table fails here until someone decides: grant it in the example (and mask it), or exclude it above.
  expect(reached).toEqual(all.filter((t) => !EXCLUDED.includes(t)));
  for (const t of reached) expect((await query(`select count(*) from (select * from ${t}) x`)).rows).toHaveLength(1);
  const [part] = await env.sql<{ n: string }[]>`select relname as n from pg_class where relispartition and relkind = 'r' and relname like 'error_events_%' order by relname limit 1`;
  for (const t of [...EXCLUDED.map((x) => `telemetry.${x}`), `telemetry.${part!.n}`, "public.members", "public.db_credentials"]) expect(await refusal(`select * from ${t}`)).toContain("permission denied");
});

test("hidden columns read ****, no column of a join does", async () => {
  const one = async (sql: string) => (await query(sql)).rows[0];
  expect(await one("select payload, frames_sym, trace_id, user_hash from error_events")).toEqual(["****", "****", "tr_1", "uh_1"]);
  expect(await one("select props, distinct_hash from analytics_events")).toEqual(["****", "uh_1"]);
  expect(await one("select contact_hash, message, url, payload from feedback")).toEqual(["****", "****", "****", "****"]);
  expect(await one("select id, user_salt from projects")).toEqual(["tp_mue", "****"]);
  for (const sql of ["select lower(payload::text) as x from telemetry.error_events", "select user_salt as x from telemetry.projects", "select count(*) from telemetry.feedback where message like 'r%'"]) expect(await refusal(sql)).toContain("permission denied");
  // The second layer goes by name in every table: what it blanks besides the hidden columns, in full.
  const snap = (await dbs.schema(env.ctx, codex, DB)).tables;
  const hidden = new Set(snap.flatMap((t) => t.columns.filter((c) => c.masked).map((c) => c.name)));
  expect(snap.flatMap((t) => t.columns.filter((c) => !c.masked && hidden.has(c.name)).map((c) => `${t.name}.${c.name}`))).toEqual(["feature_flags.payload"]);
  // An error next to its route's metrics, and the same person in errors and analytics.
  expect((await query(`select i.type, e.release, m.name, m.count, m.errors, a.event from error_events e
    join error_issues i on i.id = e.issue_id
    join metrics_minute m on m.project_id = e.project_id and m.release = e.release and m.name = i.culprit
    join analytics_events a on a.distinct_hash = e.user_hash`)).rows).toEqual([["TypeError", "1.0", "GET /x", "7", "1", "opened"]]);
});

test("every write is refused, also what Postgres lets everyone do", async () => {
  for (const sql of [
    "insert into telemetry.releases (project_id, version) values ('tp_mue', 'x')", "update telemetry.error_issues set status = 'resolved'", "delete from telemetry.feedback",
    "truncate telemetry.releases", "create table telemetry.x (a int)", "select telemetry.ensure_partition(current_date + 30)", "select nextval('telemetry.projects_num_seq')",
    "create temp table x (a int)", "select 1 as a into temp x", "select lo_create(0)",
    "set default_transaction_read_only = off; select lo_create(0)", "commit; select lo_create(0)",
    "do $$ begin commit; set transaction read write; perform lo_create(0); end $$", "select set_config('transaction_read_only', 'off', true), lo_create(0)",
  ]) expect(`${sql}: ${await refusal(sql)}`).toMatch(/permission denied|read-only transaction|multiple commands|invalid transaction termination|before any query/);
  expect(await env.sql`select 1 from pg_largeobject_metadata`).toHaveLength(0);
});

test("a migration of Mue's may retype a column a masked view shows; the next pass makes the views again", async () => {
  const dir = mkdtempSync(`${tmpdir()}/mue-mig-`);
  writeFileSync(`${dir}/9999_retype.sql`, "alter table telemetry.analytics_events alter column wire type varchar");
  await migrate(env.sql, dir);
  rmSync(dir, { recursive: true });
  expect(await refusal("select * from feedback")).toContain("permission denied");
  await dbs.sync(env.ctx, ada, DB, {});
  expect((await query("select id, message from feedback")).rows).toEqual([["fb_1", "****"]]);
});

test("a role taken out of the file goes away, by an admin that is no superuser", async () => {
  const text = (await active(env.ctx)).files["databases/mue-telemetry.yaml"]!;
  await apply({ "databases/mue-telemetry.yaml": text.replace("  readers:", "  analysts:") });
  expect((await dbs.sync(env.ctx, ada, DB, {})).actions).toContain("drop group mue_g_readers");
  expect((await query("select count(*) from releases")).rows).toEqual([["0"]]);
});

// The group is older than the member's login here, so the catalogue lists it first.
test("a member who loses their only role is locked out while its groups go, revealed or not, and later passes go through", async () => {
  const text = (await active(env.ctx)).files["databases/mue-telemetry.yaml"]!;
  const both = text.replace("limits:", "  reveal: [member:ada]\nlimits:")
    .replace("roles:\n", "roles:\n  feedback:\n    access: read\n    members: [member:ada]\n    tables: [telemetry.feedback]\n");
  await apply({ "databases/mue-telemetry.yaml": both });
  await dbs.sync(env.ctx, ada, DB, {});
  expect((await query("select message from feedback", ada)).rows).toEqual([["raw"]]);
  const without = both.replace(/  feedback:\n(    .*\n){3}/, "");
  await apply({ "databases/mue-telemetry.yaml": without });
  const { actions } = await dbs.sync(env.ctx, ada, DB, {});
  for (const a of ["drop group mue_g_feedback", "drop group mue_g_feedback_reveal", "lock mue_ada"]) expect(actions).toContain(a);
  expect((await env.sql`select rolcanlogin as login, (select count(*)::int from pg_auth_members where member = r.oid) as groups from pg_roles r where rolname = 'mue_ada'`)[0]).toEqual({ login: false, groups: 0 });
  expect((await dbs.sync(env.ctx, ada, DB, {})).actions).toEqual([]);
  // The rest of the configuration still reaches the engine.
  await apply({ "databases/mue-telemetry.yaml": without.replace("  columns:\n", "  columns:\n    - telemetry.error_events.trace_id\n") });
  await dbs.sync(env.ctx, ada, DB, {});
  expect((await query("select trace_id from error_events")).rows).toEqual([["****"]]);
});

test("a role that names a partition is told it gets nothing for it", async () => {
  const [part] = await env.sql<{ n: string }[]>`select relname as n from pg_class where relispartition and relkind = 'r' and relname like 'error_events_%' order by relname limit 1`;
  const text = (await active(env.ctx)).files["databases/mue-telemetry.yaml"]!;
  await apply({ "databases/mue-telemetry.yaml": text.replace("    tables:\n", `    tables:\n      - telemetry.${part!.n}\n`) });
  expect((await dbs.sync(env.ctx, ada, DB, {})).actions).toEqual([`! role analysts: telemetry.${part!.n} is a partition and is not granted: name its table`]);
  expect(await refusal(`select * from telemetry.${part!.n}`)).toContain("permission denied");
});

test("an operator's connection limit on a member's login holds, and later passes keep it", async () => {
  await env.sql.unsafe("set role mue_dbadmin; alter role mue_codex connection limit 0; reset role");
  await dbs.sync(env.ctx, ada, DB, {});
  expect(await refusal("select 1")).toContain("too many connections for role");
});
