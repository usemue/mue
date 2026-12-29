// Testkit: one throwaway Postgres cluster per run, a migrated template database,
// one clone per test file. Never mock the database.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Actor } from "./domain/access.ts";
import type { Files, Snapshot } from "./domain/config.ts";
import { active, bootstrap } from "./server/config.ts";
import { makeCtx, type Ctx } from "./server/context.ts";
import { connect, connectTelemetry, migrate, type Sql } from "./server/db.ts";
import { ensureDatabase, startCluster, type Cluster } from "./server/pgcluster.ts";
import { seedFiles } from "./server/seed.ts";
import { reconcileProjects } from "./server/content.ts";

let clusterP: Promise<Cluster> | null = null;
let n = 0;
const dataDirs: string[] = [];
let stopCluster: (() => void) | null = null;

/** Stop the run's cluster and remove its temp dirs (called once, after every test file). */
export function stopTestCluster(): void {
  stopCluster?.();
  stopCluster = null;
  // `bun test --rerun-each N` runs the global afterAll after each pass: the next pass starts a fresh cluster.
  clusterP = null;
  dataDirs.length = 0;
}

async function cluster(): Promise<Cluster> {
  clusterP ??= (async () => {
    const dir = mkdtempSync(`${tmpdir()}/mue-test-`);
    const c = await startCluster(dir, 20000 + Math.floor(Math.random() * 20000), { throwaway: true });
    await ensureDatabase(c, "mue_template");
    const sql = connect({ host: c.socketDir, port: c.port, database: "mue_template", max: 1 });
    await migrate(sql);
    await sql.end();
    // bun test fires no exit events: test/setup.ts calls stopTestCluster() from a global afterAll.
    stopCluster = () => {
      Bun.spawnSync(["pg_ctl", "-D", `${dir}/data`, "-m", "immediate", "stop"]);
      Bun.spawnSync(["rm", "-rf", dir, ...dataDirs]);
    };
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => {
      stopCluster?.();
      process.exit(130);
    });
    return c;
  })();
  return clusterP;
}

export interface TestEnv {
  ctx: Ctx;
  sql: Sql;
  /** The telemetry pool on the same database (ADR 0018, D8): `ctx.tsql`. */
  tsql: Sql;
  snap: Snapshot;
  actor: (handle: string) => Actor;
  close: () => Promise<void>;
}

/**
 * The seed's project-lead starters: its lead templates, lead channels, `leads:` and the agent that leads the
 * example meta project. Most lead tests build their own lead setup on a seed without them, so `testEnv` leaves
 * them out unless asked (`starters: true`); `test/lead-starters.test.ts` checks the seed with them.
 */
function withoutStarters(files: Files): Files {
  const out: Files = {};
  for (const [path, text] of Object.entries(files)) {
    if (/^(policies\/leads\/|channels\/leads\/|channels\/dev\/leads\/)/.test(path) || path === "people/members/foreman.yaml") continue;
    out[path] = path === "ops/installation.yaml" ? text.replace(/^leads: .*\n?/m, "") : text;
  }
  return out;
}

export async function testEnv(owner = "ada", opts: { starters?: boolean } = {}): Promise<TestEnv> {
  const c = await cluster();
  const db = `mue_t${process.pid}_${n++}`;
  await ensureDatabase(c, db, "mue_template");
  const sql = connect({ host: c.socketDir, port: c.port, database: db, max: 24 });
  const tsql = connectTelemetry({ host: c.socketDir, port: c.port, database: db });
  const dataDir = mkdtempSync(`${tmpdir()}/mue-data-`);
  dataDirs.push(dataDir);
  const ctx = makeCtx(sql, dataDir, "http://test", undefined, tsql);
  const seed = await seedFiles({ handle: owner, name: "Ada" });
  await bootstrap(ctx, opts.starters ? seed : withoutStarters(seed));
  await reconcileProjects(ctx);
  const snap = await active(ctx);
  return {
    ctx, sql, tsql, snap,
    actor: (handle) => {
      const id = snap.byHandle.get(handle);
      if (!id) throw new Error(`no member ${handle}`);
      return { memberId: id, sessionKind: "cli" };
    },
    close: async () => {
      await tsql.end();
      await sql.end();
    },
  };
}
