// Databases (ADR 0012) against a real Postgres that checks passwords (SCRAM on loopback TCP), a SQLite file, and
// MySQL when MUE_TEST_MYSQL_PORT points at one (root password in MUE_TEST_MYSQL_ROOT, default rootpw).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import postgres from "postgres";
import type { Actor } from "../src/domain/access.ts";
import { compile, ConfigError, type Files } from "../src/domain/config.ts";
import { statementKind } from "../src/domain/databases.ts";
import { Problem } from "../src/domain/problem.ts";
import { createSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as dbs from "../src/server/databases.ts";
import { scramVerifier } from "../src/server/dbengines.ts";
import { buildApp } from "../src/server/http.ts";
import * as people from "../src/server/people.ts";
import { setSecret } from "../src/server/secrets.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof Problem ? e.code : String(e)));

let env: TestEnv;
let ada: Actor, codex: Actor, claude: Actor;
const pg = { dir: "", sock: "", host: "127.0.0.1", port: 0, root: "dbroot", rootPassword: "root-pw-1" };
let root: postgres.Sql;

async function run(cmd: string[]) {
  const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(`${cmd[0]}: ${await new Response(p.stderr).text()}`);
}

async function apply(files: Record<string, string | null>, title = "databases") {
  const d = await createDraft(env.ctx, ada.memberId, files, title);
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
}

const appDb = (extra = "") => `title: App
engine: postgres
connection:
  host: ${pg.host}
  port: ${pg.port}
  database: app
  ssl: disable
  admin_user: mue_admin
  admin_secret: app-admin
roles:
  readers:
    access: read
    members: [team:agents]
  editors:
    access: write
    tables: [users, orders]
    members: [member:ada]
mask:
  columns: [users.email]
  reveal: [member:ada]
review: [member:ada]
${extra}`;

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  codex = { ...env.actor("codex"), sessionKind: "claim" };
  claude = env.actor("claude");
  // A target cluster that really checks passwords: SCRAM, a non-superuser admin that owns the tables.
  pg.dir = mkdtempSync(`${tmpdir()}/mue-target-`);
  pg.sock = `${pg.dir}/sock`;
  writeFileSync(`${pg.dir}/pw`, pg.rootPassword);
  await run(["mkdir", "-p", pg.sock]);
  await run(["initdb", "-D", `${pg.dir}/data`, "-U", pg.root, `--pwfile=${pg.dir}/pw`, "-A", "scram-sha-256", "--no-sync"]);
  const free = Bun.listen({ hostname: pg.host, port: 0, socket: { data() {} } });
  pg.port = free.port;
  free.stop(true);
  await run(["pg_ctl", "-D", `${pg.dir}/data`, "-l", `${pg.dir}/log`, "-w", "-o", `-c listen_addresses='${pg.host}' -c unix_socket_directories='${pg.sock}' -p ${pg.port} -c fsync=off`, "start"]);
  const boot = postgres({ host: pg.host, port: pg.port, database: "postgres", username: pg.root, password: pg.rootPassword, max: 1, onnotice: () => {} });
  await boot.unsafe(`CREATE ROLE mue_admin LOGIN CREATEROLE PASSWORD '${scramVerifier("admin-pw")}'`);
  await boot.unsafe("CREATE DATABASE app OWNER mue_admin");
  await boot.end();
  root = postgres({ host: pg.host, port: pg.port, database: "app", username: "mue_admin", password: "admin-pw", max: 1, onnotice: () => {} });
  await root.unsafe(`CREATE TABLE users (id serial primary key, email text, name text);
    CREATE TABLE orders (id serial primary key, user_id int, total int);
    CREATE TABLE notes (id serial primary key, body text);
    INSERT INTO users (email, name) VALUES ('a@x.test', 'Ann'), ('b@x.test', 'Bob');
    INSERT INTO orders (user_id, total) VALUES (1, 10), (2, 20);
    INSERT INTO notes (body) VALUES ('hello')`);
  await apply({ "secrets.yaml": "app-admin:\n  description: app admin\n  grants: { edit: [member:ada] }\n", "databases/app.yaml": appDb() });
  await setSecret(env.ctx, ada, "app-admin", "admin-pw");
});

afterAll(async () => {
  await root?.end({ timeout: 1 });
  Bun.spawnSync(["pg_ctl", "-D", `${pg.dir}/data`, "-m", "immediate", "stop"]);
  Bun.spawnSync(["rm", "-rf", pg.dir]);
  await env.close();
});

describe("configuration", () => {
  const base = () => ({ ...env.snap.files, "secrets.yaml": "app-admin: {}\n" }) as Files;
  const errors = (files: Files) => {
    try {
      compile("t", files);
      return [];
    } catch (e) {
      return (e as ConfigError).invalid.map((i) => `${i.path}: ${i.message}`);
    }
  };
  test("a directory of databases, each checked", () => {
    expect(errors({ ...base(), "databases/one.yaml": appDb(), "databases/two.yaml": appDb("prefix: two_\n") })).toEqual([]);
    expect(errors({ ...base(), "databases/one.yaml": appDb(), "databases/two.yaml": appDb() }).join()).toContain("same server with prefix 'mue_'");
    expect(errors({ ...base(), "databases/x.yaml": appDb().replace("app-admin", "nope") }).join()).toContain("unknown secret 'nope'");
    expect(errors({ ...base(), "databases/x.yaml": appDb().replace("[team:agents]", "[team:ghosts]") }).join()).toContain("unknown team 'ghosts'");
    expect(errors({ ...base(), "databases/Bad.yaml": appDb() }).join()).toContain("databases/<name>.yaml");
    const lite = "engine: sqlite\nconnection: { path: /tmp/x.db }\nroles: { r: { access: read, members: [all] } }\nmask: { columns: [t.c] }\n";
    expect(errors({ ...base(), "databases/lite.yaml": lite }).join()).toContain("sqlite: mask is not available");
    expect(errors({ ...base(), "databases/lite.yaml": lite.replace(/mask:.*\n/, "") })).toEqual([]);
  });
  test("statement kinds for the log", () => {
    expect(statementKind("  -- hi\nSELECT 1")).toBe("read");
    expect(statementKind("/* x */ update t set a = 1")).toBe("write");
    expect(statementKind("DROP TABLE t")).toBe("ddl");
  });
});

describe("postgres", () => {
  test("a dry run changes nothing; a pass makes groups, one user per member, and grants", async () => {
    const dry = await dbs.sync(env.ctx, ada, "app", { dry_run: true });
    expect(dry.actions).toContain("create group mue_g_readers");
    expect(dry.actions.some((a) => a.startsWith("create user mue_codex"))).toBe(true);
    expect(await root`select 1 from pg_roles where rolname = 'mue_g_readers'`).toHaveLength(0);
    expect(dry.statements.join("\n")).not.toMatch(/PASSWORD '(?!…)/);
    const r = await dbs.sync(env.ctx, ada, "app", {});
    expect(r.members).toBe(3);
    const roles = (await root`select rolname from pg_roles where starts_with(rolname, 'mue_') and rolname <> 'mue_admin' order by 1`).map((x) => x["rolname"]);
    expect(roles).toEqual(["mue_ada", "mue_claude", "mue_codex", "mue_g_editors", "mue_g_editors_reveal", "mue_g_readers", "mue_g_readers_reveal"]);
    // Passwords live encrypted in Mue only; a second pass has nothing to change.
    const creds = await env.sql`select ciphertext from db_credentials where database = 'app'`;
    expect(creds).toHaveLength(3);
    const again = await dbs.sync(env.ctx, ada, "app", {});
    expect(again.actions.filter((a) => !a.startsWith("grants") && !a.startsWith("masked views"))).toEqual([]);
    // Members are not handed the password: a wrong one is refused by the engine.
    const guess = postgres({ host: pg.host, port: pg.port, database: "app", username: "mue_codex", password: "guess", max: 1 });
    expect(await guess`select 1`.then(() => "in", (e) => String(e.message))).toContain("password authentication failed");
    // The server closed this refused connection; under Bun its close event is sometimes never seen, and a plain end()
    // then waits out postgres.js's 30 s connect timeout. Nothing to drain: end at once.
    await guess.end({ timeout: 0 });
  });

  test("an agent reads with hidden fields as ****, and the engine refuses the rest", async () => {
    const r = await dbs.query(env.ctx, codex, "app", "select * from users order by id");
    expect(r.masked).toBe(true);
    expect(r.columns).toEqual(["id", "email", "name"]);
    expect(r.rows).toEqual([[1, "****", "Ann"], [2, "****", "Bob"]]);
    // Around the masked view: the engine refuses the hidden column itself, whatever the spelling.
    for (const sql of ["select email from public.users", "select lower(email) as x from public.users", "select * from public.users", "select count(*) from public.users where email like 'a%'"]) {
      expect(await code(dbs.query(env.ctx, codex, "app", sql))).toBe("db_error");
    }
    // Read-only, and a table outside the role is out of reach for writes.
    expect(await code(dbs.query(env.ctx, codex, "app", "update orders set total = 0"))).toBe("db_error");
    expect((await dbs.query(env.ctx, codex, "app", "select body from notes")).rows).toEqual([["hello"]]);
    expect(await code(dbs.editRow(env.ctx, codex, "app", { table: "orders", key: { id: 1 }, set: { total: 1 } }))).toBe("forbidden");
    const page = await dbs.rows(env.ctx, codex, "app", { table: "users", order: "id" });
    expect(page.rows).toEqual([[1, "****", "Ann"], [2, "****", "Bob"]]);
    const schema = await dbs.schema(env.ctx, codex, "app");
    expect(schema.tables.find((t) => t.name === "users")!.columns.find((c) => c.name === "email")!.masked).toBe(true);
  });

  test("a revealed writer sees and edits; one row or nothing", async () => {
    const r = await dbs.query(env.ctx, ada, "app", "select email from users order by id");
    expect(r.masked).toBe(false);
    expect(r.rows).toEqual([["a@x.test"], ["b@x.test"]]);
    expect((await dbs.editRow(env.ctx, ada, "app", { table: "orders", key: { id: 1 }, set: { total: 15 } })).affected).toBe(1);
    expect((await root`select total from orders where id = 1`)[0]!["total"]).toBe(15);
    expect(await code(dbs.editRow(env.ctx, ada, "app", { table: "orders", key: { user_id: 99 }, set: { total: 1 } }))).toBe("not_one_row");
    const w = await dbs.query(env.ctx, ada, "app", "insert into orders (user_id, total) values (1, 5)");
    expect(w.affected).toBe(1);
    // notes is outside the editors' tables, and ada holds no other role.
    expect(await code(dbs.query(env.ctx, ada, "app", "select * from notes"))).toBe("db_error");
  });

  test("every statement is logged by member: reviewers read all, others their own", async () => {
    const all = await dbs.logs(env.ctx, ada, { database: "app", since: "1h" });
    expect(all.some((x) => x["member"] === "codex" && x["status"] === "error" && String(x["statement"]).includes("lower(email)"))).toBe(true);
    expect(all.find((x) => x["via"] === "edit" && x["status"] === "ok")).toMatchObject({ rows_affected: 1, member: "ada" });
    expect(all.find((x) => x["statement"] === "insert into orders (user_id, total) values (1, 5)")).toMatchObject({ kind: "write", rows_affected: 1 });
    expect(all.every((x) => typeof x["duration_ms"] === "number")).toBe(true);
    const mine = await dbs.logs(env.ctx, claude, { database: "app" });
    expect(mine).toEqual([]);
    const own = await dbs.logs(env.ctx, codex, {});
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((x) => x["member"] === "codex")).toBe(true);
    expect(own.some((x) => x["claim_id"] === null && x["session_kind"] === "claim")).toBe(true);
    expect((await dbs.logs(env.ctx, ada, { member: "codex", status: "error" })).every((x) => x["member"] === "codex" && x["status"] === "error")).toBe(true);
  });

  test("an untrusted claim, a suspended member and a member who loses the role are out", async () => {
    expect(await code(dbs.query(env.ctx, { ...codex, untrusted: true }, "app", "select 1"))).toBe("forbidden");
    await people.suspend(env.ctx, ada, "claude", true);
    expect(await code(dbs.query(env.ctx, claude, "app", "select 1"))).toBe("forbidden");
    const r = await dbs.sync(env.ctx, ada, "app", {});
    expect(r.actions).toContain("lock mue_claude");
    expect((await root`select rolcanlogin from pg_roles where rolname = 'mue_claude'`)[0]!["rolcanlogin"]).toBe(false);
    await people.suspend(env.ctx, ada, "claude", false);
    expect((await dbs.sync(env.ctx, ada, "app", {})).actions).toContain("unlock mue_claude");
    // Reveal on: codex now reads the hidden field; the role's groups follow the configuration.
    await apply({ "databases/app.yaml": appDb().replace("reveal: [member:ada]", "reveal: [member:ada, member:codex]") });
    await dbs.sync(env.ctx, ada, "app", {});
    expect((await dbs.query(env.ctx, codex, "app", "select email from users where id = 1")).rows).toEqual([["a@x.test"]]);
    await apply({ "databases/app.yaml": appDb().replace("members: [team:agents]", "members: [member:claude]") });
    const off = await dbs.sync(env.ctx, ada, "app", {});
    expect(off.actions).toContain("lock mue_codex");
    expect(await code(dbs.query(env.ctx, codex, "app", "select 1"))).toBe("forbidden");
  });

  test("rotation mints a new password that works; removing a member rewrites the database file", async () => {
    const before = (await env.sql`select ciphertext from db_credentials where database = 'app' and member_id = ${ada.memberId}`)[0]!["ciphertext"];
    await dbs.sync(env.ctx, ada, "app", { rotate: "ada" });
    const after = (await env.sql`select ciphertext from db_credentials where database = 'app' and member_id = ${ada.memberId}`)[0]!["ciphertext"];
    expect(Buffer.from(after).equals(Buffer.from(before))).toBe(false);
    expect((await dbs.query(env.ctx, ada, "app", "select 1 as one")).rows).toEqual([[1]]);
    await people.remove(env.ctx, ada, "claude");
    const snap = await active(env.ctx);
    expect(snap.files["databases/app.yaml"]).not.toContain("member:claude");
    expect(await code(people.deleteTeam(env.ctx, ada, "agents"))).toBe("ok"); // no database names team:agents any more
  });

  test("the HTTP routes and their caching", async () => {
    const app = buildApp(env.ctx);
    const token = await createSession(env.ctx, ada.memberId, "cli");
    const res = await app.request("/v1/databases/app/query", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": "k1" }, body: JSON.stringify({ sql: "select email from users where id = 2" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()).rows).toEqual([["b@x.test"]]);
    // Query answers are never kept in the request cache.
    expect(await env.sql`select 1 from requests where key = 'k1'`).toHaveLength(0);
    const list = await (await app.request("/v1/databases", { headers: { authorization: `Bearer ${token}` } })).json();
    expect(list[0]).toMatchObject({ name: "app", engine: "postgres", review: true, masked: false });
  });
});

describe("proxy and auto modes", () => {
  const proxyDb = (extra = "") => `engine: postgres
mode: proxy
connection: { host: ${pg.host}, port: ${pg.port}, database: app, ssl: disable, user: reporting, secret: rep-pw }
roles:
  analysts: { members: [member:codex] }
  support: { access: read, user: support_rw, secret: rw-pw, members: [member:ada] }
review: [member:ada]
${extra}`;

  test("configuration: proxy shares logins, so it cannot hide fields or narrow roles", () => {
    const files = { ...env.snap.files, "secrets.yaml": "rep-pw: {}\nrw-pw: {}\n" } as Files;
    const errs = (text: string) => {
      try {
        compile("t", { ...files, "databases/p.yaml": text });
        return "";
      } catch (e) {
        return (e as ConfigError).message;
      }
    };
    expect(errs(proxyDb())).toBe("");
    expect(errs(proxyDb("mask: { columns: [users.email] }"))).toContain("proxy mode cannot enforce hidden fields");
    expect(errs(proxyDb().replace("analysts: { members", "analysts: { tables: [orders], members"))).toContain("cannot narrow a role to tables");
    expect(errs(proxyDb().replace(", user: reporting, secret: rep-pw", ""))).toContain("roles.analysts: proxy mode needs a login");
    expect(errs(proxyDb().replace("mode: proxy", "mode: provision"))).toContain("connection.admin_user is required");
  });

  test("proxy: each member runs as an existing login, whose own grants decide; the log says who", async () => {
    await root.unsafe(`CREATE ROLE reporting LOGIN PASSWORD '${scramVerifier("rep-secret")}'; GRANT SELECT ON orders TO reporting;
      CREATE ROLE support_rw LOGIN PASSWORD '${scramVerifier("rw-secret")}'; GRANT SELECT, UPDATE ON orders TO support_rw;`);
    await apply({ "secrets.yaml": "app-admin:\n  grants: { edit: [member:ada] }\nrep-pw: {}\nrw-pw: {}\n", "databases/legacy.yaml": proxyDb() });
    await setSecret(env.ctx, ada, "rep-pw", "rep-secret");
    await setSecret(env.ctx, ada, "rw-pw", "rw-secret");
    expect((await dbs.sync(env.ctx, ada, "legacy", {})).degraded).toBe(false);
    expect((await dbs.query(env.ctx, codex, "legacy", "select 1 as one from orders limit 1")).rows).toEqual([[1]]);
    expect(await code(dbs.query(env.ctx, codex, "legacy", "update orders set total = 0"))).toBe("db_error");
    expect(await code(dbs.query(env.ctx, codex, "legacy", "select * from users"))).toBe("db_error");
    // The role says read, but its login may update: the login decides.
    expect((await dbs.editRow(env.ctx, ada, "legacy", { table: "orders", key: { id: 2 }, set: { total: 21 } })).affected).toBe(1);
    const log = await dbs.logs(env.ctx, ada, { database: "legacy" });
    expect(log.find((x) => x["member"] === "codex" && x["status"] === "ok")).toMatchObject({ username: "reporting", proxied: true });
    expect(log.find((x) => x["member"] === "ada" && x["via"] === "edit")).toMatchObject({ username: "support_rw", proxied: true, rows_affected: 1 });
    expect((await dbs.list(env.ctx, codex)).find((d) => d.name === "legacy")).toMatchObject({ mode: "proxy", runs_as: "reporting", access: "login" });
    // A pass checks every login can connect.
    await setSecret(env.ctx, ada, "rw-pw", "wrong");
    const r = await dbs.sync(env.ctx, ada, "legacy", {});
    expect(r.degraded).toBe(true);
    expect(r.actions.join()).toContain("! login support_rw");
  });

  test("auto: a partial pass falls back to role logins only, never for hidden fields, until a clean pass", async () => {
    const boot = postgres({ host: pg.host, port: pg.port, database: "postgres", username: pg.root, password: pg.rootPassword, max: 1, onnotice: () => {} });
    await boot.unsafe(`CREATE ROLE weak_admin LOGIN PASSWORD '${scramVerifier("weak-secret")}'`);
    await boot.unsafe("CREATE DATABASE app2 OWNER weak_admin");
    const app2 = postgres({ host: pg.host, port: pg.port, database: "app2", username: "weak_admin", password: "weak-secret", max: 1, onnotice: () => {} });
    await app2.unsafe("CREATE TABLE t (id int primary key, secret text, v text); INSERT INTO t VALUES (1, 's', 'x'); GRANT SELECT ON t TO reporting");
    await apply({
      "secrets.yaml": "app-admin:\n  grants: { edit: [member:ada] }\nrep-pw: {}\nrw-pw: {}\nweak: {}\n",
      "databases/half.yaml": `engine: postgres\nmode: auto\nprefix: au_\nconnection: { host: ${pg.host}, port: ${pg.port}, database: app2, ssl: disable, admin_user: weak_admin, admin_secret: weak }
roles:\n  readers: { access: read, user: reporting, secret: rep-pw, members: [member:codex] }\n  writers: { access: write, members: [member:ada] }\nmask: { columns: [t.secret], reveal: [member:ada, member:codex] }\n`,
    });
    await setSecret(env.ctx, ada, "weak", "weak-secret");
    await setSecret(env.ctx, ada, "rw-pw", "rw-secret");
    // weak_admin may not create roles: the pass goes as far as it can and says what failed.
    const r = await dbs.sync(env.ctx, ada, "half", {});
    expect(r.degraded).toBe(true);
    expect(r.actions.some((a) => a.startsWith("! create group au_g_readers"))).toBe(true);
    // codex falls back to its role's own login; ada's role names none, so ada is refused rather than run as the admin.
    expect((await dbs.query(env.ctx, codex, "half", "select v from t")).rows).toEqual([["x"]]);
    expect((await dbs.logs(env.ctx, ada, { database: "half", member: "codex" }))[0]).toMatchObject({ proxied: true, username: "reporting" });
    expect(await code(dbs.query(env.ctx, ada, "half", "select 1"))).toBe("forbidden");
    // A masked member is refused while the pass is incomplete, whatever login it could fall back to.
    await apply({ "databases/half.yaml": (await active(env.ctx)).files["databases/half.yaml"]!.replace("reveal: [member:ada, member:codex]", "reveal: [member:ada]") });
    expect(await code(dbs.query(env.ctx, codex, "half", "select v from t"))).toBe("forbidden");
    // Given the right, the next pass is clean and members run as their own users again.
    await boot.unsafe("ALTER ROLE weak_admin CREATEROLE");
    const clean = await dbs.sync(env.ctx, ada, "half", {});
    expect(clean.degraded).toBe(false);
    expect((await dbs.query(env.ctx, codex, "half", "select * from t")).rows).toEqual([[1, "****", "x"]]);
    expect((await dbs.logs(env.ctx, ada, { database: "half", member: "codex" }))[0]).toMatchObject({ proxied: false, username: "au_codex" });
    await app2.end();
    await boot.end();
  });
});

describe("sqlite", () => {
  test("whole-file roles: readers cannot write, writers can, safe mode refuses ATTACH", async () => {
    const dir = mkdtempSync(`${tmpdir()}/mue-lite-`);
    const file = `${dir}/lite.db`;
    Bun.spawnSync(["sqlite3", file, "create table t (id integer primary key, v text); insert into t (v) values ('a'), ('b');"]);
    await apply({ "databases/lite.yaml": `engine: sqlite\nconnection: { path: ${file} }\nroles:\n  r: { access: read, members: [member:codex] }\n  w: { access: write, members: [member:ada] }\n` });
    await dbs.sync(env.ctx, ada, "lite", {});
    expect((await dbs.query(env.ctx, codex, "lite", "select v from t order by id")).rows).toEqual([["a"], ["b"]]);
    expect(await code(dbs.query(env.ctx, codex, "lite", "update t set v = 'x'"))).toBe("db_error");
    expect(await code(dbs.query(env.ctx, ada, "lite", `attach '${dir}/other.db' as o`))).toBe("db_error");
    expect(await code(dbs.query(env.ctx, ada, "lite", ".shell echo hi"))).toBe("db_error");
    // Text that starts with a dash is SQL (a comment), never an option of the shell (S4).
    expect((await dbs.query(env.ctx, codex, "lite", "-- by age\nselect v from t order by id")).rows).toEqual([["a"], ["b"]]);
    for (const option of ["-version", "-help", `-Acf ${dir}/out.sqlar ${file}`]) expect(await code(dbs.query(env.ctx, ada, "lite", option))).toBe("db_error");
    expect((await dbs.query(env.ctx, ada, "lite", "update t set v = 'z' where id = 2")).affected).toBe(1);
    expect((await dbs.editRow(env.ctx, ada, "lite", { table: "t", key: { id: 1 }, set: { v: "y" } })).affected).toBe(1);
    expect(await code(dbs.editRow(env.ctx, ada, "lite", { table: "t", key: { id: 9 }, set: { v: "y" } }))).toBe("not_one_row");
    expect((await dbs.rows(env.ctx, codex, "lite", { table: "t", order: "id" })).rows).toEqual([[1, "y"], [2, "z"]]);
    expect((await dbs.schema(env.ctx, codex, "lite")).tables.map((t) => t.name)).toEqual(["t"]);
    Bun.spawnSync(["rm", "-rf", dir]);
  });
});

const myPort = Number(process.env["MUE_TEST_MYSQL_PORT"] ?? 0);
describe.skipIf(!myPort)("mysql", () => {
  test("per-member users with direct grants, hidden columns, locks", async () => {
    const mysql = await import("mysql2/promise");
    const rootPw = process.env["MUE_TEST_MYSQL_ROOT"] ?? "rootpw";
    const c = await mysql.createConnection({ host: "127.0.0.1", port: myPort, user: "root", password: rootPw, multipleStatements: true });
    const name = `app${process.pid}`;
    await c.query(`DROP DATABASE IF EXISTS ${name}; DROP DATABASE IF EXISTS ${name}__masked; CREATE DATABASE ${name};
      CREATE TABLE ${name}.users (id int primary key, email varchar(80), name varchar(80));
      INSERT INTO ${name}.users VALUES (1, 'a@x.test', 'Ann'), (2, 'b@x.test', 'Bob');
      CREATE TABLE ${name}.orders (id int primary key auto_increment, total int); INSERT INTO ${name}.orders (total) VALUES (10);`);
    const [old] = await c.query("select user, host from mysql.user where user like 'my\\_%'");
    for (const u of old as { user: string; host: string }[]) await c.query(`DROP USER '${u.user}'@'${u.host}'`);
    await apply({
      "secrets.yaml": `${(await active(env.ctx)).files["secrets.yaml"]}my-root:\n  grants: { edit: [member:ada] }\n`,
      "databases/my.yaml": `engine: mysql\nconnection: { host: 127.0.0.1, port: ${myPort}, database: ${name}, ssl: disable, admin_user: root, admin_secret: my-root }\nprefix: my_\nroles:\n  readers: { access: read, members: [member:codex] }\n  editors: { access: write, tables: [orders], members: [member:ada] }\nmask: { columns: [users.email], reveal: [member:ada] }\nreview: [member:ada]\n`,
    });
    await setSecret(env.ctx, ada, "my-root", rootPw);
    const r = await dbs.sync(env.ctx, ada, "my", {});
    expect(r.actions.some((a) => a.startsWith("create user my_codex"))).toBe(true);
    expect((await dbs.query(env.ctx, codex, "my", "select * from users order by id")).rows).toEqual([[1, "****", "Ann"], [2, "****", "Bob"]]);
    expect(await code(dbs.query(env.ctx, codex, "my", `select email from ${name}.users`))).toBe("db_error");
    expect(await code(dbs.query(env.ctx, codex, "my", "delete from orders"))).toBe("db_error");
    expect((await dbs.rows(env.ctx, codex, "my", { table: "users", order: "id" })).rows[0]).toEqual([1, "****", "Ann"]);
    expect((await dbs.editRow(env.ctx, ada, "my", { table: "orders", key: { id: 1 }, set: { total: 11 } })).affected).toBe(1);
    expect(await code(dbs.query(env.ctx, ada, "my", "select email from users"))).toBe("db_error"); // ada edits orders only
    await apply({ "databases/my.yaml": (await active(env.ctx)).files["databases/my.yaml"]!.replace("members: [member:codex]", "members: []") });
    expect((await dbs.sync(env.ctx, ada, "my", {})).actions).toContain("lock my_codex");
    const [locked] = await c.query("select account_locked l from mysql.user where user = 'my_codex'");
    expect((locked as { l: string }[])[0]!.l).toBe("Y");
    await c.query(`DROP DATABASE ${name}; DROP DATABASE IF EXISTS ${name}__masked`);
    await c.end();
  });
});
