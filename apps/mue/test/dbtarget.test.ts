// A managed database (ADR 0012) is never Mue's own bundled Postgres, which lets the server's OS user in over its Unix
// socket as a superuser: an installation admin who could name it would write Mue's rows as a superuser and become an owner. The cluster here is
// the one Mue runs for this test (startCluster), so without the refusals these entries do connect.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import type { Actor } from "../src/domain/access.ts";
import type { Files } from "../src/domain/config.ts";
import type { Database } from "../src/domain/databases.ts";
import { newId } from "../src/domain/ids.ts";
import { Problem } from "../src/domain/problem.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import * as dbs from "../src/server/databases.ts";
import { checkTarget } from "../src/server/dbtarget.ts";
import { ownClusters } from "../src/server/pgcluster.ts";
import { setSecret } from "../src/server/secrets.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

let env: TestEnv;
let ada: Actor;
let own: { sock: string; port: number; dir: string; database: string };
let links = "";
const SECRETS = "own-pw:\n  grants: { edit: [member:ada] }\n";

const entry = (host: string, port: number, mode = "proxy", engine = "postgres") => `engine: ${engine}
mode: ${mode}
connection: { host: ${JSON.stringify(host)}, port: ${port}, database: ${own.database}, ssl: disable, ${mode === "proxy" ? "user" : "admin_user"}: ${userInfo().username}, ${mode === "proxy" ? "secret" : "admin_secret"}: own-pw }
roles:
  r: { access: write, members: [member:ada] }
`;
const lite = (path: string) => `engine: sqlite\nconnection: { path: ${path} }\nroles: { r: { access: read, members: [member:ada] } }\n`;

/** What validating a draft of these files says: "" when it is accepted. */
async function refusal(files: Record<string, string>): Promise<string> {
  try {
    await createDraft(env.ctx, ada.memberId, { "secrets.yaml": SECRETS, ...files }, "databases");
    return "";
  } catch (e) {
    if (!(e instanceof Problem)) throw e;
    return JSON.stringify(e.extra["invalid"]);
  }
}
const refused = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof Problem ? `${e.code}: ${e.message}` : String(e)));

/** Makes `changes` the active revision as an earlier release stored it, past today's validation. */
async function stored(changes: Files): Promise<void> {
  const now = await active(env.ctx);
  const id = newId("cf");
  await env.sql`insert into config_revisions (id, parent_id, files, content_hash) values (${id}, ${now.rev}, ${env.sql.json({ ...now.files, ...changes })}, ${id})`;
  await env.sql`update config_active set revision_id = ${id}`;
}

beforeAll(async () => {
  env = await testEnv();
  ada = env.actor("ada");
  const { host, port, database } = env.sql.options;
  own = { sock: String(host[0]), port: Number(port[0]), database: String(database), dir: ownClusters()[0]!.dir };
  links = mkdtempSync(`${tmpdir()}/mue-links-`);
  symlinkSync(own.dir, `${links}/pg`);
});

afterAll(async () => {
  rmSync(links, { recursive: true, force: true });
  await env.close();
});

describe("configuration refuses", () => {
  test("a Unix socket, however the driver can be handed one, in every mode and for both servers", async () => {
    const hosts = [own.sock, `${own.sock}/`, "/var/run/postgresql", "./sock", "sock/", `127.0.0.1,${own.sock}`, `${own.sock},127.0.0.1`, ` ${own.sock}`];
    for (const host of hosts) {
      for (const mode of ["proxy", "auto", "provision"]) {
        expect({ host, mode, said: await refusal({ "databases/x.yaml": entry(host, own.port, mode) }) }).toEqual({ host, mode, said: expect.stringContaining("Unix socket") });
      }
      expect(await refusal({ "databases/x.yaml": entry(host, 3306, "proxy", "mysql") })).toContain("Unix socket");
    }
  });

  test("a host that names nothing", async () => {
    expect(await refusal({ "databases/x.yaml": entry("", 5432) })).toContain("connection.host is required");
    for (const host of [" ", ",", "db.internal,", ":5432"]) expect({ host, said: await refusal({ "databases/x.yaml": entry(host, 5432) }) }).toEqual({ host, said: expect.stringContaining("names no host") });
  });

  test("an IPv6 literal for Postgres, saying what to use instead", async () => {
    for (const host of ["::1", "[::1]", "[::1]:5432", "2001:db8::1", "db.internal,::1"]) {
      expect({ host, said: await refusal({ "databases/x.yaml": entry(host, 5432) }) }).toEqual({ host, said: expect.stringMatching(/IPv6 literals are not supported for Postgres.*127\.0\.0\.1 or a host name/) });
    }
  });

  test("this machine at the bundled Postgres's port, and its folder as a SQLite file", async () => {
    for (const [host, port] of [["127.0.0.1", own.port], ["localhost", own.port], ["LOCALHOST", own.port], ["0.0.0.0", own.port], [`127.0.0.1:${own.port}`, 5432], [`db.internal,localhost:${own.port}`, 5432]] as const) {
      expect({ host, said: await refusal({ "databases/x.yaml": entry(host, port) }) }).toEqual({ host, said: expect.stringContaining("bundled Postgres") });
    }
    for (const path of [`${own.dir}/data/base/1/1259`, `${own.dir}/new.db`, `${links}/pg/data/PG_VERSION`]) {
      expect({ path, said: await refusal({ "databases/x.yaml": lite(path) }) }).toEqual({ path, said: expect.stringContaining("bundled Postgres") });
    }
  });

  test("nothing else: servers on TCP, lists of them, the same port elsewhere, other files", async () => {
    for (const [host, port] of [["db.internal", 5432], ["127.0.0.1", 5432], ["a.internal:5433,b.internal", 5432], ["db.internal", own.port]] as const) expect(await refusal({ "databases/x.yaml": entry(host, port) })).toBe("");
    expect(await refusal({ "databases/x.yaml": entry("::1", 3306, "proxy", "mysql") })).toBe("");
    for (const path of ["/srv/data/app.db", `${own.dir}-other/app.db`]) expect(await refusal({ "databases/x.yaml": lite(path) })).toBe("");
  });
});

describe("a stored entry from before the rule", () => {
  test("loads, and never connects: not to query, to edit, nor to provision", async () => {
    await stored({ "secrets.yaml": SECRETS, "databases/old.yaml": entry(own.sock, own.port), "databases/older.yaml": entry(own.sock, own.port, "provision"), "databases/local.yaml": entry("127.1", own.port) });
    expect((await active(env.ctx)).databases.get("old")?.host).toBe(own.sock);
    await setSecret(env.ctx, ada, "own-pw", "anything");
    const roles = await env.sql`select rolname from pg_roles order by 1`;
    const promote = "update members set disabled_at = now() returning id";
    for (const name of ["old", "local"]) {
      expect(await refused(dbs.query(env.ctx, ada, name, promote))).toMatch(/^db_target_refused: /);
      expect(await refused(dbs.schema(env.ctx, ada, name))).toMatch(/^db_target_refused: /);
      expect(await refused(dbs.editRow(env.ctx, ada, name, { table: "members", key: { id: ada.memberId }, set: { disabled_at: null } }))).toMatch(/^db_target_refused: /);
      const pass = await dbs.sync(env.ctx, ada, name, {});
      expect(pass.degraded).toBe(true);
      expect(pass.actions.join()).toMatch(/Unix socket|bundled Postgres/);
    }
    expect(await refused(dbs.sync(env.ctx, ada, "older", {}))).toMatch(/^db_target_refused: .*Unix socket/);
    expect(await env.sql`select 1 from members where disabled_at is not null`).toHaveLength(0);
    expect(await env.sql`select rolname from pg_roles order by 1`).toEqual(roles); // the cluster is shared with other test files
  });

  // One test per check in dbengines.ts: each engine's connection, and a SQLite pass, which opens nothing.
  test("a MySQL entry is refused before it connects", async () => {
    await stored({ "secrets.yaml": SECRETS, "databases/my.yaml": entry(own.sock, 3306, "proxy", "mysql"), "databases/my-local.yaml": entry("127.0.0.1", own.port, "proxy", "mysql") });
    await setSecret(env.ctx, ada, "own-pw", "anything");
    for (const [name, why] of [["my", "Unix socket"], ["my-local", "bundled Postgres"]] as const) {
      const said = expect.stringMatching(new RegExp(`^db_target_refused: .*${why}`));
      expect(await refused(dbs.query(env.ctx, ada, name, "select 1"))).toEqual(said);
      expect(await refused(dbs.schema(env.ctx, ada, name))).toEqual(said);
    }
  });

  const inside = () => {
    const path = `${own.dir}/data/PG_VERSION`;
    expect(existsSync(path)).toBe(true); // so only the check can refuse it
    return stored({ "databases/lite.yaml": lite(path) });
  };

  test("a SQLite file in the bundled folder is not read", async () => {
    await inside();
    expect(await refused(dbs.query(env.ctx, ada, "lite", "select 1"))).toMatch(/^db_target_refused: .*bundled Postgres/);
    expect(await refused(dbs.schema(env.ctx, ada, "lite"))).toMatch(/^db_target_refused: .*bundled Postgres/);
  });

  test("a SQLite file in the bundled folder fails its pass", async () => {
    await inside();
    expect(await refused(dbs.sync(env.ctx, ada, "lite", {}))).toMatch(/^db_target_refused: .*bundled Postgres/);
  });

  test("Postgres at an IPv6 literal is refused, saying what to use instead", async () => {
    await stored({ "secrets.yaml": SECRETS, "databases/six.yaml": entry("::1", 5432) });
    await setSecret(env.ctx, ada, "own-pw", "anything");
    expect(await refused(dbs.query(env.ctx, ada, "six", "select 1"))).toMatch(/^db_target_refused: .*IPv6 literals are not supported for Postgres.*127\.0\.0\.1 or a host name/);
  });

  test("does not block other changes, its own members included; its host may only change to one Mue connects to", async () => {
    const files = (await active(env.ctx)).files;
    expect(await refusal({ "policies/other.md": "Unrelated.\n" })).toBe("");
    expect(await refusal({ "databases/old.yaml": files["databases/old.yaml"]!.replace("[member:ada]", "[]") })).toBe("");
    expect(await refusal({ "databases/old.yaml": entry(`${own.sock}/`, own.port) })).toContain("Unix socket");
    expect(await refusal({ "databases/new.yaml": files["databases/old.yaml"]! })).toContain("Unix socket");
    const d = await createDraft(env.ctx, ada.memberId, { "databases/old.yaml": entry("db.internal", 5432) }, "to TCP");
    await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
    expect((await active(env.ctx)).databases.get("old")?.host).toBe("db.internal");
  });
});

test("connecting resolves names at the bundled port: one that is this machine's is refused, another machine's is not", async () => {
  const names: Record<string, string[]> = { "here.internal": ["10.9.9.9", "127.0.0.1"], "here6.internal": ["::1"], "mapped.internal": ["::ffff:127.0.0.1"], "db.internal": ["10.9.9.9"] };
  const at = (host: string, port = own.port) => refused(checkTarget({ name: "x", engine: "postgres", host, port } as Database, async (h) => names[h] ?? []));
  for (const host of ["here.internal", "here6.internal", "mapped.internal", "127.1", "localhost.", `db.internal,here.internal:${own.port}`]) expect({ host, said: await at(host) }).toEqual({ host, said: expect.stringContaining("bundled Postgres") });
  for (const host of ["db.internal", "unknown.internal"]) expect({ host, said: await at(host) }).toEqual({ host, said: "ok" });
  expect(await at("here.internal", own.port + 1)).toBe("ok");
});
