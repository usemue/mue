// Proves on a real server (PlanetScale Postgres) that Mue can provision `examples/databases/mue-telemetry.yaml` there.
// It works in a database of its own, `mue_role_probe`, with Mue's migrations and no data, and drops it and its roles.
//   MUE_PROBE_URL='postgresql://postgres.<branch id>:<password>@<host>:5432/postgres?sslmode=verify-full' bun scripts/telemetry-db-role-probe.ts
import postgres from "postgres";
import { readFileSync } from "node:fs";
import { compileDatabases, dbUser } from "../src/domain/databases.ts";
import { migrate } from "../src/server/db.ts";
import { engineFor, newPassword, scramVerifier } from "../src/server/dbengines.ts";

const url = new URL(process.env["MUE_PROBE_URL"] ?? "");
const DB = "mue_role_probe", dir = new URL("../examples/databases/", import.meta.url).pathname;
const user = decodeURIComponent(url.username), branch = /\.[^.]+$/.exec(user)?.[0] ?? "", ssl = url.searchParams.get("sslmode") ?? "verify-full";
const open = (database: string) => postgres({
  host: url.hostname, port: Number(url.port || 5432), database, username: user, password: decodeURIComponent(url.password), max: 1, onnotice: () => {},
  ssl: ssl === "disable" ? false : ssl as "verify-full",
});
const file = readFileSync(`${dir}mue-telemetry.yaml`, "utf8")
  .replace("host: db.internal", `host: "${url.hostname}"`).replace("port: 5432", `port: ${url.port || 5432}`).replace("database: postgres", `database: ${DB}`)
  .replace("ssl: verify-full", `ssl: ${ssl}`).replace("admin_user: mue_dbadmin", `admin_user: mue_dbadmin${branch}`).replace("[role:owner]", "[member:probe]");
const invalid: { path: string; message: string }[] = [];
const db = compileDatabases({ "databases/mue-telemetry.yaml": file }, new Map([["probe", "mb_probe"]]), new Map(), new Map([["mue-db-admin", {}]]), invalid).get("mue-telemetry");
if (!db || invalid.length) throw new Error(JSON.stringify(invalid));

let failed = 0;
const check = async (what: string, run: () => Promise<unknown>, want: RegExp) => {
  const got = await run().then((v) => JSON.stringify(v), (e: Error) => `refused: ${e.message}`);
  const ok = want.test(got);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}: ${got.slice(0, 200)}`);
};

const root = open("postgres");
const [taken] = await root`select rolname from pg_roles where rolname = 'mue_dbadmin' or starts_with(rolname, 'mue_g_') or rolname = 'mue_probe' union all select datname from pg_database where datname = ${DB}`;
if (taken) throw new Error(`'${taken["rolname"]}' exists: this server already has the role or a probe's leftovers; use another branch`);
await root`create database ${root(DB)}`;
const own = open(DB);
try {
  const [me] = await own`select current_user as u, current_setting('server_version') as v, (select rolsuper from pg_roles where rolname = current_user) as super`;
  console.log(`server ${me!["v"]}, as ${me!["u"]}, superuser: ${me!["super"]}, branch in the user: ${branch !== ""}`);
  await migrate(own);
  await own.unsafe(readFileSync(`${dir}mue-telemetry.sql`, "utf8").replace(':"DBNAME"', DB));
  const admin = { user: db.adminUser, password: newPassword() }, member = { user: dbUser(db, "probe"), password: newPassword() };
  await own.unsafe(`alter role mue_dbadmin password '${scramVerifier(admin.password)}'`);
  await own`insert into telemetry.feedback (id, project_id, message) values ('fb_1', 'tp_mue', 'raw')`;
  const plan = { db, members: [{ memberId: "mb_probe", handle: "probe", ...member, fresh: true, roles: db.roles, masked: true }], known: new Set([member.user]) };
  const pass = () => engineFor(db).sync(plan, admin, false).then((a) => a.map((x) => x.summary));
  const query = (sql: string) => () => engineFor(db).query(db, member, sql, { timeoutMs: 5000, maxRows: 5, masked: true, app: "mue role probe", readOnly: true }).then((r) => r.rows);
  await check("first pass", pass, /create user mue_probe/);
  await check("second pass", pass, /^\[/);
  await check("masked view", query("select id, message from feedback"), /^\[\["fb_1","\*\*\*\*"\]\]$/);
  await check("hidden column", query("select message from telemetry.feedback"), /permission denied/);
  await check("partitioned table", query("select count(*) from error_events"), /^\[\["0"\]\]$/);
  await check("excluded table", query("select * from telemetry.gates"), /permission denied/);
  await check("write", query("update telemetry.projects set title = 'x'"), /read-only|permission denied/);
  await check("large object", query("select lo_create(0)"), /read-only/);
  await check("role taken away", () => engineFor(db).sync({ ...plan, members: [], db: { ...db, mask: { columns: [], reveal: [] } } }, admin, false).then((a) => a.map((x) => x.summary)), /drop group mue_g_readers_reveal.*lock mue_probe/);
} catch (e) {
  failed++;
  console.log(`FAIL ${(e as Error).message}`);
} finally {
  await own.end({ timeout: 2 });
  await root`drop database ${root(DB)} with (force)`;
  for (const { r } of await root<{ r: string }[]>`select rolname as r from pg_roles where rolname = 'mue_probe' or starts_with(rolname, 'mue_g_readers') or rolname = 'mue_dbadmin' order by rolname = 'mue_dbadmin'`) await root`drop role ${root(r)}`;
  await root.end({ timeout: 2 });
}
console.log(failed ? `${failed} failed` : "all passed: Mue can provision its telemetry role on this server");
process.exit(failed ? 1 : 0);
