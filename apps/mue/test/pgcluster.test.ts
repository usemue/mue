// The bundled cluster (pgcluster.ts): only its OS user reaches it, and it is as safe over a crash as Postgres is.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect } from "../src/server/db.ts";
import { ensureDatabase, osUser, startCluster } from "../src/server/pgcluster.ts";

// A crash or power loss leaves postmaster.pid behind: the next start must not trust it.
test("startCluster starts Postgres over a stale postmaster.pid", async () => {
  const dir = mkdtempSync(`${tmpdir()}/mue-pgcluster-`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const first = await startCluster(dir, port);
  const pid = readFileSync(`${dir}/data/postmaster.pid`, "utf8");
  await first.stop();
  // What a hard reset leaves: the lock file of a postmaster that no longer runs.
  writeFileSync(`${dir}/data/postmaster.pid`, pid.replace(/^\d+/, "999999999"));
  const second = await startCluster(dir, port);
  try {
    await ensureDatabase(second, "mue");
  } finally {
    await second.stop();
    Bun.spawnSync(["rm", "-rf", dir]);
  }
}, 30_000);

const HBA = `local all "${osUser()}" peer\nlocal all all scram-sha-256\n`;
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const psql = (sock: string, port: number, user: string, query: string) => {
  const p = Bun.spawnSync(["psql", "-w", "-X", "-h", sock, "-p", String(port), "-U", user, "-d", "postgres", "-Atc", query], { env: { PATH: process.env["PATH"] ?? "" } });
  return { ok: p.exitCode === 0, out: p.stdout.toString().trim() };
};

test("a new cluster: 0700 folders, peer and SCRAM only, fsync on unless it is a throwaway one", async () => {
  const dir = mkdtempSync(`${tmpdir()}/mue-pgcluster-`);
  chmodSync(dir, 0o755);
  const cluster = await startCluster(dir, 20000 + Math.floor(Math.random() * 20000));
  try {
    expect([mode(dir), mode(cluster.socketDir)]).toEqual(["700", "700"]);
    expect(readFileSync(`${dir}/data/pg_hba.conf`, "utf8")).toBe(HBA);
    // Through the server's own connection, which gives no password.
    const sql = connect({ host: cluster.socketDir, port: cluster.port, database: "postgres", max: 1 });
    expect((await sql`show fsync`)[0]!["fsync"]).toBe("on");
    await sql`create role plain login`;
    await sql.end();
    // Another role on the socket is asked for its password.
    expect(psql(cluster.socketDir, cluster.port, "plain", "select 1").ok).toBe(false);
  } finally {
    await cluster.stop();
    Bun.spawnSync(["rm", "-rf", dir]);
  }
}, 30_000);

test("a cluster made before (trust, open folders, fsync off) is put right at the next start, running or stopped", async () => {
  const dir = mkdtempSync(`${tmpdir()}/mue-pgcluster-`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const user = osUser();
  const trust = "local all all trust\n";
  mkdirSync(`${dir}/sock`);
  expect(Bun.spawnSync(["initdb", "-D", `${dir}/data`, "-A", "trust", "-E", "UTF8", "--no-sync", "-U", user]).exitCode).toBe(0);
  writeFileSync(`${dir}/data/pg_hba.conf`, trust);
  expect(Bun.spawnSync(["pg_ctl", "-D", `${dir}/data`, "-l", `${dir}/pg.log`, "-w", "-o", `-c listen_addresses='' -c unix_socket_directories='${dir}/sock' -p ${port} -c fsync=off`, "start"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
  for (const d of [dir, `${dir}/sock`]) chmodSync(d, 0o755);
  expect(psql(`${dir}/sock`, port, user, "create role plain login")).toMatchObject({ ok: true });
  expect(psql(`${dir}/sock`, port, "plain", "select 1").ok).toBe(true);
  // Still running, as after a deploy: the rules and the folders change at once, `fsync` with the next restart.
  const running = await startCluster(dir, port);
  try {
    expect([mode(dir), mode(`${dir}/sock`)]).toEqual(["700", "700"]);
    expect(readFileSync(`${dir}/data/pg_hba.conf`, "utf8")).toBe(HBA);
    for (let i = 0; i < 100 && psql(`${dir}/sock`, port, "plain", "select 1").ok; i++) await Bun.sleep(50); // a reload is asynchronous
    expect(psql(`${dir}/sock`, port, "plain", "select 1").ok).toBe(false);
    expect(psql(`${dir}/sock`, port, user, "show fsync")).toEqual({ ok: true, out: "off" });
    await running.stop();
    writeFileSync(`${dir}/data/pg_hba.conf`, trust);
    const again = await startCluster(dir, port);
    expect(psql(`${dir}/sock`, port, user, "show fsync")).toEqual({ ok: true, out: "on" });
    expect(psql(`${dir}/sock`, port, "plain", "select 1").ok).toBe(false);
    await again.stop();
  } finally {
    Bun.spawnSync(["pg_ctl", "-D", `${dir}/data`, "-m", "immediate", "stop"]);
    Bun.spawnSync(["rm", "-rf", dir]);
  }
}, 60_000);

/** The server's start on the data in `home`, with this `$USER` and nobody at a terminal. `admin setup` opens the database as `serve` does, then ends. */
async function start(home: string, port: number, user: string | undefined) {
  const { USER: _user, PGUSER: _pguser, ...rest } = process.env;
  const p = Bun.spawn(["bun", `${import.meta.dir}/../src/server/main.ts`, "admin", "setup", "--owner", "ada"], {
    env: { ...rest, ...(user ? { USER: user } : {}), MUE_HOME: home, MUE_PG_PORT: String(port), MUE_DATABASE_URL: "" }, stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 25_000,
  });
  return { code: await p.exited, err: await new Response(p.stderr).text() };
}

test("the server starts whatever $USER says, or without one: the superuser is the OS user", async () => {
  const home = mkdtempSync(`${tmpdir()}/mue-pgcluster-`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  try {
    for (const user of [undefined, "mueapp"]) expect(await start(home, port, user)).toEqual({ code: 0, err: "" });
    expect(readFileSync(`${home}/pg/data/pg_hba.conf`, "utf8")).toBe(HBA);
  } finally {
    Bun.spawnSync(["pg_ctl", "-D", `${home}/pg/data`, "-m", "immediate", "stop"]);
    Bun.spawnSync(["rm", "-rf", home]);
  }
}, 60_000);

test("a cluster made for another superuser stops the server with both names, stopped or running, its rules untouched; adding the OS user's role lets it start", async () => {
  const home = mkdtempSync(`${tmpdir()}/mue-pgcluster-`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const data = `${home}/pg/data`, sock = `${home}/pg/sock`;
  mkdirSync(sock, { recursive: true });
  expect(Bun.spawnSync(["initdb", "-D", data, "-A", "trust", "-E", "UTF8", "--no-sync", "-U", "mueapp"]).exitCode).toBe(0);
  const rules = readFileSync(`${data}/pg_hba.conf`, "utf8");
  const refused = async () => {
    const r = await start(home, port, "mueapp");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`has the superuser "mueapp", but this server runs as the OS user "${osUser()}"`);
    expect(readFileSync(`${data}/pg_hba.conf`, "utf8")).toBe(rules);
  };
  try {
    await refused();
    expect(Bun.spawnSync(["pg_ctl", "-D", data, "-l", `${home}/pg/pg.log`, "-w", "-o", `-c listen_addresses='' -c unix_socket_directories='${sock}' -p ${port}`, "start"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0);
    await refused();
    // What the message says to do.
    expect(Bun.spawnSync(["pg_ctl", "-D", data, "-m", "fast", "-w", "stop"]).exitCode).toBe(0);
    expect(Bun.spawnSync(["postgres", "--single", "-D", data, "postgres"], { stdin: Buffer.from(`create role "${osUser()}" superuser login\n`) }).exitCode).toBe(0);
    expect(await start(home, port, undefined)).toEqual({ code: 0, err: "" });
  } finally {
    Bun.spawnSync(["pg_ctl", "-D", data, "-m", "immediate", "stop"]);
    Bun.spawnSync(["rm", "-rf", home]);
  }
}, 60_000);
