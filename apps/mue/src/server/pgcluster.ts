// A throwaway or persistent Postgres cluster run by the current OS user, Unix socket only.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

export interface Cluster {
  dir: string;
  socketDir: string;
  port: number;
  stop(): Promise<void>;
}

const own = new Set<Cluster>();
/** The clusters this process runs: never a database Mue manages for its members (`dbtarget.ts`). */
export const ownClusters = (): readonly Cluster[] => [...own];

async function run(cmd: string[], quiet = true): Promise<void> {
  const p = Bun.spawn(cmd, { stdout: quiet ? "ignore" : "inherit", stderr: "pipe" });
  const code = await p.exited;
  if (code !== 0) throw new Error(`${cmd[0]} failed (${code}): ${await new Response(p.stderr).text()}`);
}

let user: string | undefined;
/** The OS user this process runs as, which `peer` compares. Asked of `id`: Bun's `os.userInfo()` answers with `$USER`. */
export function osUser(): string {
  if (user) return user;
  const p = Bun.spawnSync(["id", "-un"]);
  if (p.exitCode !== 0) throw new Error(`id -un failed (${p.exitCode}): ${p.stderr}`);
  return (user = p.stdout.toString().trim());
}

/**
 * Refuses a cluster made for another superuser, before anything in it changes: `peer` would let nobody in. Stopped, it
 * is asked its superusers directly; one left running is asked over its socket, as `owner` or as who made it (`$USER`).
 */
function checkSuperuser(data: string, socketDir: string, port: number, owner: string, running: boolean): void {
  const query = "select rolname from pg_authid where rolsuper and rolcanlogin order by oid";
  let names: string[] = [];
  if (running) {
    for (const as of [owner, process.env["USER"] ?? "postgres"]) {
      const p = Bun.spawnSync(["psql", "-w", "-X", "-h", socketDir, "-p", String(port), "-U", as, "-d", "postgres", "-Atc", query]);
      if (p.exitCode !== 0) continue;
      names = p.stdout.toString().split("\n").filter(Boolean);
      break;
    }
  } else {
    const p = Bun.spawnSync(["postgres", "--single", "-D", data, "postgres"], { stdin: Buffer.from(`${query}\n`) });
    if (p.exitCode !== 0) throw new Error(`postgres --single failed (${p.exitCode}): ${p.stderr}`);
    names = [...p.stdout.toString().matchAll(/rolname = "(.*)"\t/g)].map((m) => m[1]!);
  }
  if (names.includes(owner)) return;
  const stop = `pg_ctl -D ${data} -m fast stop`;
  throw new Error(`the Postgres cluster in ${data} has ${names.length ? `the superuser "${names[0]}"` : `another superuser (to see which: ${stop}, then start again)`}, but this server runs as the OS user "${owner}". `
    + `To keep its data, stop it (${stop}) and add yours: echo 'create role "${owner}" superuser login' | postgres --single -D ${data} postgres`);
}

/**
 * Start the cluster in `dir`, or take the one running there. Only its OS user reaches it: the folders are 0700 and the
 * superuser signs in as that user (`peer`); any other role gives its password. Both are put right at every start, for
 * clusters made before. `throwaway` (the testkit's) trades crash safety for speed, and runs no autovacuum: the
 * transaction of its analyze would hold events back from a test that reads them once (`tail`, events.ts).
 */
export async function startCluster(dir: string, port = 5432, opts: { throwaway?: boolean } = {}): Promise<Cluster> {
  const data = `${dir}/data`;
  const socketDir = `${dir}/sock`;
  const owner = osUser();
  mkdirSync(socketDir, { recursive: true });
  for (const d of [dir, socketDir]) chmodSync(d, 0o700);
  const made = existsSync(`${data}/PG_VERSION`);
  if (!made) {
    await run(["initdb", "-D", data, "-A", "peer", "-E", "UTF8", ...(opts.throwaway ? ["--no-sync"] : []), "-U", owner]);
  }
  const hba = `local all "${owner.replaceAll('"', '""')}" peer\nlocal all all scram-sha-256\n`;
  const rewritten = readFileSync(`${data}/pg_hba.conf`, "utf8") !== hba;
  // A crash or power loss leaves postmaster.pid behind. pg_isready exits 2 only when nothing answers on the socket.
  const pid = `${data}/postmaster.pid`;
  if (existsSync(pid) && Bun.spawnSync(["pg_isready", "-q", "-h", socketDir, "-p", String(port)]).exitCode === 2) rmSync(pid);
  if (rewritten) {
    if (made) checkSuperuser(data, socketDir, port, owner, existsSync(pid));
    writeFileSync(`${data}/pg_hba.conf`, hba, { mode: 0o600 });
  }
  if (!existsSync(pid)) {
    await run([
      "pg_ctl", "-D", data, "-l", `${dir}/pg.log`, "-w", "-o",
      `-c listen_addresses='' -c unix_socket_directories='${socketDir}' -p ${port}${opts.throwaway ? " -c fsync=off -c autovacuum=off" : ""} -c max_prepared_transactions=0`,
      "start",
    ]);
  } else if (rewritten) {
    // Already running: new connections follow the new rules at once. Its `fsync` is the command line's, until it restarts.
    await run(["pg_ctl", "-D", data, "reload"]);
  }
  const cluster: Cluster = {
    dir,
    socketDir,
    port,
    stop: async () => {
      await run(["pg_ctl", "-D", data, "-m", "fast", "-w", "stop"]);
      own.delete(cluster);
    },
  };
  own.add(cluster);
  return cluster;
}

export async function ensureDatabase(cluster: Cluster, name: string, template?: string): Promise<void> {
  const args = ["createdb", "-w", "-U", osUser(), "-h", cluster.socketDir, "-p", String(cluster.port)];
  if (template) args.push("-T", template);
  const p = Bun.spawn([...args, name], { stdout: "ignore", stderr: "pipe" });
  const code = await p.exited;
  const err = await new Response(p.stderr).text();
  if (code !== 0 && !err.includes("already exists")) throw new Error(`createdb ${name}: ${err}`);
}
