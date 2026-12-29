import postgres from "postgres";
import { osUser } from "./pgcluster.ts";

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;

export interface DbOptions {
  url?: string;
  host?: string;
  port?: number;
  database?: string;
  max?: number;
}

export function connect(opts: DbOptions, searchPath?: string, appName = "mue-work"): Sql {
  const common = {
    max: opts.max ?? 12,
    onnotice: () => {},
    transform: { undefined: null },
    // `application_name` names the pool in `pg_stat_activity`: Mue's own pool metrics group by it (P2, A10).
    connection: { statement_timeout: 5000, lock_timeout: 2000, idle_in_transaction_session_timeout: 10000, application_name: appName, ...(searchPath ? { search_path: searchPath } : {}) },
  } as const;
  if (opts.url) return postgres(opts.url, common);
  return postgres({ ...common, host: opts.host, port: opts.port, database: opts.database ?? "mue", username: osUser() });
}

/**
 * The telemetry pool (ADR 0018, D8): the same database and timeouts, `search_path telemetry`. Ingest runs only here, so
 * a crash loop can exhaust this pool and never the work pool. 4 connections for ingest and the leader's statements,
 * plus 1 the telemetry leader's lease holds for a whole run (`telemetryLeader`, on the node that leads). Ingest keeps
 * to 4 batches at once whether or not the lease is held (`ingestSlot`).
 */
export function connectTelemetry(opts: DbOptions): Sql {
  return connect({ ...opts, max: 5 }, "telemetry", "mue-telemetry");
}

/** Retried codes (exported so a test can make a deadlock fail loudly instead of being absorbed). */
export const RETRYABLE = new Set(["40001", "40P01"]);

const AFTER = Symbol("afterCommit");

/** Runs `fn` once `t`'s transaction commits (never when it rolls back); at once outside `tx`. */
export function afterCommit(t: Tx, fn: () => void): void {
  const after = (t as unknown as { [AFTER]?: (() => void)[] })[AFTER];
  if (after) after.push(fn);
  else fn();
}

/**
 * Whole-transaction retry including COMMIT on serialization failures and deadlocks. `timeoutMs`: this transaction's
 * `statement_timeout` (`set local`), for background work the pools' 5 s would cut short; `lock_timeout` stays.
 */
export async function tx<T>(sql: Sql, body: (t: Tx) => Promise<T>, opts: { serializable?: boolean; timeoutMs?: number } = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const after: (() => void)[] = [];
      const wrapped = async (t: Tx) => {
        (t as unknown as { [AFTER]?: (() => void)[] })[AFTER] = after;
        if (opts.timeoutMs) await t`select set_config('statement_timeout', ${String(Math.round(opts.timeoutMs))}, true)`;
        return body(t);
      };
      const run = opts.serializable ? sql.begin("isolation level serializable", wrapped) : sql.begin(wrapped);
      const out = (await run) as T;
      for (const fn of after) fn();
      return out;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code && RETRYABLE.has(code) && attempt < 3) {
        await Bun.sleep(10 + Math.random() * 40 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

export async function migrate(sql: Sql, dir = new URL("../../migrations/", import.meta.url).pathname): Promise<void> {
  await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
  const done = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name));
  const files = [...new Bun.Glob("*.sql").scanSync(dir)].sort();
  // Views over Mue's own tables (a `databases/` file on this database, ADR 0012) make Postgres refuse a migration that
  // drops or retypes a column they show. The provisioning pass after the start makes them again.
  if (files.some((f) => !done.has(f))) {
    const masked = await sql<{ n: string }[]>`
      select nspname as n from pg_namespace where nspname like '%\\_\\_masked' and obj_description(oid, 'pg_namespace') like 'mue:%' and pg_has_role(nspowner, 'USAGE')`;
    for (const { n } of masked) await sql`drop schema ${sql(n)} cascade`;
  }
  for (const f of files) {
    if (done.has(f)) continue;
    const text = await Bun.file(`${dir}/${f}`).text();
    await sql.begin(async (t) => {
      await t.unsafe(text);
      await t`insert into schema_migrations (name) values (${f}) on conflict do nothing`;
    });
  }
}
