// Database engines (ADR 0012): provisioning as the admin user, queries as a member's own user.
// Provisioning is plan-then-apply: introspect, work out the statements, run them (a dry run stops before).
// Identifiers Mue writes come from the compiled configuration and the engine's own catalogue, and are always quoted.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import postgres from "postgres";
import { maskedColumns, maskedSchema, type Database, type DbAccess, type DbRole, type DbTableRef } from "../domain/databases.ts";
import { checkTarget } from "./dbtarget.ts";

export interface Login { user: string; password: string }

/** One member as provisioning wants it: `password` is the one Mue holds; `fresh` when it was just minted or rotated. */
export interface MemberPlan {
  memberId: string;
  handle: string;
  user: string;
  password: string;
  fresh: boolean;
  roles: DbRole[];
  masked: boolean;
}

export interface Plan {
  db: Database;
  members: MemberPlan[];
  /** Engine users Mue created for this database before (its credentials), live or not. */
  known: Set<string>;
}

/** One change. `quiet` ones (re-applied every pass) are reported only when they fail; `error` is set by a best-effort pass. */
export interface Action { summary: string; statements: string[]; quiet?: boolean; error?: string }

export interface Column { name: string; type: string; masked: boolean; pk: boolean }
export interface TableInfo { schema: string; name: string; kind: "table" | "view"; columns: Column[] }

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  /** Rows a write changed, when the engine says. */
  affected: number | null;
  truncated: boolean;
  command: string | null;
}

export interface QueryOpts { timeoutMs: number; maxRows: number; masked: boolean; app: string; readOnly: boolean }

export interface Engine {
  /** `bestEffort` (auto mode): a failing change is recorded on its action and the pass goes on. */
  sync(plan: Plan, admin: Login, dryRun: boolean, bestEffort?: boolean): Promise<Action[]>;
  query(db: Database, login: Login, sql: string, opts: QueryOpts, params?: unknown[]): Promise<QueryResult>;
  tables(db: Database, login: Login, masked: boolean): Promise<TableInfo[]>;
  /** One row by key, changed in a transaction that commits only when exactly one row changed. */
  updateRow(db: Database, login: Login, table: DbTableRef, key: Record<string, unknown>, set: Record<string, unknown>, opts: QueryOpts): Promise<{ statement: string; params: unknown[]; affected: number }>;
  /** A page of one table: the masked view when the member is masked and the table hides columns. */
  rowsStatement(db: Database, table: DbTableRef, masked: boolean, order: { column: string; desc: boolean } | null, limit: number, offset: number): string;
}

export const MASK = "****";

/** A random password: 32 bytes, base64url (no quoting or SASLprep concerns). */
export function newPassword(): string {
  return randomBytes(32).toString("base64url");
}

/** A JSON-safe cell: dates as ISO text, bytes as \x hex, big integers as text. */
export function cell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return `\\x${Buffer.from(v).toString("hex")}`;
  return v;
}

/**
 * Defence in depth on top of the engine's grants: in a masked member's result, a column named like any hidden column
 * reads ****. The engine already refuses the hidden columns themselves; this catches a misconfigured grant.
 */
export function maskResult(db: Database, r: QueryResult): QueryResult {
  const hidden = new Set(db.mask.columns.map((c) => c.column.toLowerCase()));
  const idx = r.columns.map((c, i) => (hidden.has(c.toLowerCase()) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return r;
  return { ...r, rows: r.rows.map((row) => row.map((v, i) => (idx.includes(i) && v !== null ? MASK : v))) };
}

// `login` roles exist only in proxy mode, which provisions nothing.
const ACCESS_PRIVS: Record<DbAccess, string[]> = {
  read: ["SELECT"],
  write: ["SELECT", "INSERT", "UPDATE", "DELETE"],
  admin: ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"],
  login: [],
};

// ---------------------------------------------------------------------------------------------------------- Postgres

const pq = (s: string) => `"${s.replace(/"/g, '""')}"`;
const pl = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** A SCRAM-SHA-256 verifier: Postgres stores it as given, so the password itself never reaches its logs. */
export function scramVerifier(password: string, salt = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/**
 * The name a user logs in with. PlanetScale's router wants `<role>.<branch id>` while the role itself is `<role>`, so
 * what follows the dot in `admin_user` goes on every user Mue made.
 */
function pgLoginName(db: Database, user: string): string {
  return user.includes(".") ? user : user + (/\.[^.]+$/.exec(db.adminUser)?.[0] ?? "");
}

async function pgConnect(db: Database, login: Login, opts: { app: string; timeoutMs?: number; database?: string }) {
  await checkTarget(db);
  const ssl = db.ssl === "disable" ? false : db.ssl;
  return postgres({
    host: db.host, port: db.port, database: opts.database ?? db.database, username: pgLoginName(db, login.user), password: login.password,
    ssl: ssl as "prefer", max: 1, connect_timeout: 10, idle_timeout: 5, onnotice: () => {},
    connection: { application_name: opts.app.slice(0, 63), ...(opts.timeoutMs ? { statement_timeout: opts.timeoutMs } : {}) },
  });
}

interface PgRel { schema: string; name: string; kind: string; oid: number; columns: { name: string; type: string; pk: boolean }[] }

/** Partitions are left out: they are read through their table, whose hidden columns a grant on the partition would show. */
async function pgRelations(sql: postgres.Sql, schemas: string[]): Promise<PgRel[]> {
  if (!schemas.length) return [];
  const rows = await sql<{ schema: string; name: string; kind: string; oid: number; col: string | null; type: string | null; pk: boolean | null }[]>`
    select n.nspname as schema, c.relname as name, c.relkind as kind, c.oid::int as oid, a.attname as col, format_type(a.atttypid, a.atttypmod) as type,
           exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisprimary and a.attnum = any(i.indkey)) as pk
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    left join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where n.nspname = any(${schemas}) and c.relkind in ('r', 'p', 'v', 'm', 'f') and not c.relispartition
    order by n.nspname, c.relname, a.attnum`;
  const out = new Map<string, PgRel>();
  for (const r of rows) {
    const k = `${r.schema}.${r.name}`;
    if (!out.has(k)) out.set(k, { schema: r.schema, name: r.name, kind: r.kind, oid: r.oid, columns: [] });
    if (r.col) out.get(k)!.columns.push({ name: r.col, type: r.type ?? "", pk: !!r.pk });
  }
  return [...out.values()];
}

/** The relations a role reaches: its tables, or every relation of its schemas. */
function inScope(role: DbRole, rels: PgRel[]): PgRel[] {
  return rels.filter((r) => role.schemas.includes(r.schema) && (!role.tables || role.tables.some((t) => t.schema === r.schema && t.table === r.name)));
}

/** Privileges a role's access gives on one relation: views and the like take what applies to them. */
function relPrivs(access: DbAccess, kind: string): string[] {
  const p = ACCESS_PRIVS[access];
  return kind === "m" ? ["SELECT"] : kind === "v" || kind === "f" ? p.filter((x) => ["SELECT", "INSERT", "UPDATE", "DELETE"].includes(x)) : p;
}

async function pgRun(sql: postgres.Sql | postgres.TransactionSql, text: string, opts: QueryOpts, params?: unknown[]): Promise<QueryResult> {
  // A single read streams through a cursor, so a large table never lands whole in the server.
  if (!params && opts.maxRows && /^\s*(select|with|table|values)\b/i.test(text) && !/;\s*\S/.test(text.replace(/;\s*$/, ""))) {
    try {
      let rows: unknown[][] = [];
      let columns: string[] = [];
      for await (const batch of sql.unsafe(text).values().cursor(opts.maxRows + 1)) {
        rows = batch as unknown[][];
        columns = ((batch as unknown as { columns?: { name: string }[] }).columns ?? []).map((c) => c.name);
        break;
      }
      return { columns, rows: rows.slice(0, opts.maxRows).map((r) => r.map(cell)), affected: null, truncated: rows.length > opts.maxRows, command: "SELECT" };
    } catch (e) {
      // A read with a side effect (or one the cursor protocol refuses) runs plainly below.
      if (opts.readOnly || !/cursor|portal|DECLARE/i.test(String((e as Error).message))) throw e;
    }
  }
  const res = params ? await sql.unsafe(text, params as postgres.ParameterOrJSON<never>[]).values() : await sql.unsafe(text, [], { simple: !opts.readOnly } as postgres.UnsafeQueryOptions).values();
  // Several statements answer with one result each (each carrying its command): the last one is the answer.
  const multi = (res as { command?: string }).command === undefined && res.length > 0 && (res[0] as { command?: string }).command !== undefined;
  const last = (multi ? (res as unknown as postgres.RowList<unknown[][]>[]).at(-1)! : res) as postgres.RowList<unknown[][]>;
  const columns = (last.columns ?? []).map((c) => c.name);
  const rows = columns.length ? [...last] : [];
  return { columns, rows: rows.slice(0, opts.maxRows).map((r) => r.map(cell)), affected: columns.length ? null : last.count ?? null, truncated: rows.length > opts.maxRows, command: last.command ?? null };
}

const postgresEngine: Engine = {
  async sync(plan, admin, dryRun, bestEffort = false) {
    const { db } = plan;
    const marker = `mue:${db.name}`;
    const sql = await pgConnect(db, admin, { app: "mue provisioning" });
    try {
      const actions: Action[] = [];
      const act = (summary: string, ...statements: string[]) => actions.push({ summary, statements });
      const [{ v } = { v: 0 }] = await sql<{ v: number }[]>`select current_setting('server_version_num')::int as v`;
      const roles = await sql<{ name: string; login: boolean; note: string | null; oid: number }[]>`
        select rolname as name, rolcanlogin as login, shobj_description(oid, 'pg_authid') as note, oid::int as oid from pg_roles where starts_with(rolname, ${db.prefix})`;
      const byName = new Map(roles.map((r) => [r.name, r]));
      const ours = (n: string) => byName.get(n)?.note === marker;
      const schemas = [...new Set(db.roles.flatMap((r) => r.schemas))];
      const rels = await pgRelations(sql, schemas);
      const present = new Set((await sql<{ n: string }[]>`select nspname as n from pg_namespace where nspname = any(${[...schemas, ...schemas.map(maskedSchema)]})`).map((r) => r.n));
      const masking = db.mask.columns.length > 0;
      for (const c of db.mask.columns) {
        const rel = rels.find((r) => r.schema === c.schema && r.name === c.table);
        if (rel && !rel.columns.some((x) => x.name === c.column)) act(`! hidden column ${c.schema}.${c.table}.${c.column} does not exist`);
      }
      const named = db.roles.flatMap((r) => (r.tables ?? []).map((t) => ({ role: r.name, table: `${t.schema}.${t.table}` })));
      const partitions = new Set((await sql<{ t: string }[]>`
        select n.nspname || '.' || c.relname as t from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relispartition and n.nspname = any(${schemas}) and n.nspname || '.' || c.relname = any(${named.map((x) => x.table)})`).map((r) => r.t));
      for (const x of named) if (partitions.has(x.table)) act(`! role ${x.role}: ${x.table} is a partition and is not granted: name its table`);

      // Groups: one per role, and its _reveal companion holding the hidden columns of its tables.
      const groups = db.roles.flatMap((r) => [{ role: r, name: dbGroupName(db, r.name, false) }, ...(masking ? [{ role: r, name: dbGroupName(db, r.name, true) }] : [])]);
      const wanted = new Set(groups.map((g) => g.name));
      for (const g of groups) {
        if (!byName.has(g.name)) act(`create group ${g.name}`, `CREATE ROLE ${pq(g.name)} NOLOGIN`, `COMMENT ON ROLE ${pq(g.name)} IS ${pl(marker)}`);
        else if (!ours(g.name)) throw new Error(`role ${g.name} exists and is not Mue's (no '${marker}' comment): rename it or choose another prefix`);
      }

      // Masked views: <schema>__masked.<table> with the hidden columns as ****; the member's own grants decide (security_invoker).
      const views: { rel: PgRel; hidden: string[] }[] = [];
      if (masking) {
        for (const rel of rels) {
          const hidden = maskedColumns(db, rel.schema, rel.name).filter((c) => rel.columns.some((x) => x.name === c));
          if (hidden.length && groups.some((g) => inScope(g.role, [rel]).length)) views.push({ rel, hidden });
        }
        const mschemas = [...new Set(views.map((x) => maskedSchema(x.rel.schema)))];
        for (const s of mschemas) {
          if (!present.has(s)) act(`create schema ${s}`, `CREATE SCHEMA ${pq(s)}`, `COMMENT ON SCHEMA ${pq(s)} IS ${pl(marker)}`);
        }
      }
      const existingMaskedViews = present.size ? await sql<{ schema: string; name: string; note: string | null }[]>`
        select n.nspname as schema, c.relname as name, obj_description(n.oid, 'pg_namespace') as note from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = any(${schemas.map(maskedSchema)}) and c.relkind = 'v'` : [];
      const viewStatements: string[] = [];
      for (const ev of existingMaskedViews) {
        if (ev.note !== marker) throw new Error(`schema ${ev.schema} exists and is not Mue's: rename it`);
        viewStatements.push(`DROP VIEW IF EXISTS ${pq(ev.schema)}.${pq(ev.name)}`);
      }
      for (const { rel, hidden } of views) {
        const cols = rel.columns.map((c) => (hidden.includes(c.name) ? `${pl(MASK)}::text AS ${pq(c.name)}` : pq(c.name))).join(", ");
        viewStatements.push(`CREATE VIEW ${pq(maskedSchema(rel.schema))}.${pq(rel.name)}${v >= 150000 ? " WITH (security_invoker = true)" : ""} AS SELECT ${cols} FROM ${pq(rel.schema)}.${pq(rel.name)}`);
      }
      const keptViews = new Set(views.map((x) => `${maskedSchema(x.rel.schema)}.${x.rel.name}`));
      const dropped = existingMaskedViews.filter((x) => !keptViews.has(`${x.schema}.${x.name}`));
      const created = views.filter((x) => !existingMaskedViews.some((e) => e.schema === maskedSchema(x.rel.schema) && e.name === x.rel.name));
      actions.push({ quiet: !created.length && !dropped.length, summary: `masked views: ${views.length}${created.length ? `, new ${created.map((x) => `${maskedSchema(x.rel.schema)}.${x.rel.name}`).join(", ")}` : ""}${dropped.length ? `, dropped ${dropped.map((x) => `${x.schema}.${x.name}`).join(", ")}` : ""}`, statements: viewStatements });

      // Grants: every group's privileges are revoked and granted again from the configuration, in this transaction.
      const grantStatements: string[] = [];
      for (const g of groups) {
        const held = byName.get(g.name);
        // Only what the group holds is revoked: an admin that is granted some tables may not name the others, even to revoke.
        const old = held ? await sql<{ s: string; n: string | null; seq: boolean }[]>`
          select n.nspname as s, c.relname as n, c.relkind = 'S' as seq from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where exists (select 1 from aclexplode(c.relacl) a where a.grantee = ${held.oid}::oid)
             or exists (select 1 from pg_attribute at, aclexplode(at.attacl) b where at.attrelid = c.oid and b.grantee = ${held.oid}::oid)
          union all select nspname, null, false from pg_namespace where exists (select 1 from aclexplode(nspacl) a where a.grantee = ${held.oid}::oid)` : [];
        // Masked views are gone already (dropped above, and their grants with them).
        for (const o of old) {
          if (o.n === null) grantStatements.push(`REVOKE ALL ON SCHEMA ${pq(o.s)} FROM ${pq(g.name)}`);
          else if (!existingMaskedViews.some((x) => x.schema === o.s && x.name === o.n)) grantStatements.push(`REVOKE ALL ON ${o.seq ? "SEQUENCE" : "TABLE"} ${pq(o.s)}.${pq(o.n)} FROM ${pq(g.name)}`);
        }
        const scope = inScope(g.role, rels);
        const reveal = g.name.endsWith("_reveal");
        for (const s of new Set(scope.map((r) => r.schema))) {
          grantStatements.push(`GRANT USAGE${g.role.access === "admin" && !reveal ? ", CREATE" : ""} ON SCHEMA ${pq(s)} TO ${pq(g.name)}`);
        }
        for (const rel of scope) {
          const hidden = maskedColumns(db, rel.schema, rel.name).filter((c) => rel.columns.some((x) => x.name === c));
          const target = `${pq(rel.schema)}.${pq(rel.name)}`;
          if (reveal) {
            if (hidden.length) grantStatements.push(`GRANT SELECT (${hidden.map(pq).join(", ")}) ON ${target} TO ${pq(g.name)}`);
            continue;
          }
          const privs = relPrivs(g.role.access, rel.kind);
          if (!hidden.length) {
            grantStatements.push(`GRANT ${privs.join(", ")} ON ${target} TO ${pq(g.name)}`);
          } else {
            const rest = privs.filter((p) => p !== "SELECT");
            if (rest.length) grantStatements.push(`GRANT ${rest.join(", ")} ON ${target} TO ${pq(g.name)}`);
            const shown = rel.columns.filter((c) => !hidden.includes(c.name)).map((c) => pq(c.name));
            if (shown.length) grantStatements.push(`GRANT SELECT (${shown.join(", ")}) ON ${target} TO ${pq(g.name)}`);
            const vprivs = privs.filter((p) => ["SELECT", "INSERT", "UPDATE", "DELETE"].includes(p));
            grantStatements.push(`GRANT USAGE ON SCHEMA ${pq(maskedSchema(rel.schema))} TO ${pq(g.name)}`, `GRANT ${vprivs.join(", ")} ON ${pq(maskedSchema(rel.schema))}.${pq(rel.name)} TO ${pq(g.name)}`);
          }
          if (g.role.access !== "read") {
            const seqs = await sql<{ s: string; n: string }[]>`
              select sn.nspname as s, sc.relname as n from pg_depend d join pg_class sc on sc.oid = d.objid and sc.relkind = 'S'
              join pg_namespace sn on sn.oid = sc.relnamespace where d.refobjid = ${rel.oid}::oid and d.deptype in ('a', 'i')`;
            for (const q of seqs) grantStatements.push(`GRANT USAGE, SELECT ON SEQUENCE ${pq(q.s)}.${pq(q.n)} TO ${pq(g.name)}`);
          }
        }
      }
      actions.push({ quiet: true, summary: `grants: ${groups.length} groups over ${new Set(groups.flatMap((g) => inScope(g.role, rels).map((r) => r.oid))).size} relations`, statements: grantStatements });

      // Members: one login per member holding a role; its groups, and where unqualified names resolve.
      const memberships = await sql<{ member: string; grp: string }[]>`
        select u.rolname as member, g.rolname as grp from pg_auth_members m join pg_roles u on u.oid = m.member join pg_roles g on g.oid = m.roleid
        where starts_with(u.rolname, ${db.prefix}) and starts_with(g.rolname, ${db.prefix})`;
      const desiredUsers = new Set(plan.members.map((m) => m.user));
      for (const m of plan.members) {
        const ex = byName.get(m.user);
        if (ex && !ours(m.user)) {
          act(`! skipped @${m.handle}: role ${m.user} exists and is not Mue's`);
          continue;
        }
        if (!ex) {
          act(`create user ${m.user} for @${m.handle}`, `CREATE ROLE ${pq(m.user)} LOGIN PASSWORD ${pl(scramVerifier(m.password))}`, `COMMENT ON ROLE ${pq(m.user)} IS ${pl(marker)}`);
        } else {
          if (!ex.login) act(`unlock ${m.user}`, `ALTER ROLE ${pq(m.user)} LOGIN`);
          if (m.fresh) act(`set password of ${m.user}`, `ALTER ROLE ${pq(m.user)} PASSWORD ${pl(scramVerifier(m.password))}`);
        }
        const want = new Set(m.roles.flatMap((r) => [dbGroupName(db, r.name, false), ...(masking && !m.masked ? [dbGroupName(db, r.name, true)] : [])]));
        const have = new Set(memberships.filter((x) => x.member === m.user && (wanted.has(x.grp) || ours(x.grp))).map((x) => x.grp));
        for (const g of want) if (!have.has(g)) act(`grant ${g} to ${m.user}`, `GRANT ${pq(g)} TO ${pq(m.user)}`);
        for (const g of have) if (!want.has(g)) act(`revoke ${g} from ${m.user}`, `REVOKE ${pq(g)} FROM ${pq(m.user)}`);
        const path = [...new Set(m.roles.flatMap((r) => r.schemas))].flatMap((s) => (m.masked && views.some((x) => x.rel.schema === s) ? [maskedSchema(s), s] : [s]));
        // search_path is set again every pass; not a change worth reporting.
        actions.push({ quiet: true, summary: `search path of ${m.user}`, statements: [`ALTER ROLE ${pq(m.user)} IN DATABASE ${pq(db.database)} SET search_path = ${path.map(pq).join(", ") || "public"}`] });
      }
      // Users no longer wanted (role taken away, member suspended or removed): locked and out of every group, kept for the logs.
      // Before the groups no role needs: a dropped group can no longer be revoked from anyone.
      const unwanted = roles.filter((r) => !wanted.has(r.name) && !desiredUsers.has(r.name) && r.note === marker);
      for (const r of [...unwanted.filter((x) => plan.known.has(x.name)), ...unwanted.filter((x) => !plan.known.has(x.name))]) {
        // A user Mue made (it holds its credential) is locked; any other role of Mue's is a group no role needs now.
        if (!plan.known.has(r.name)) {
          // DROP OWNED wants the role's privileges, which a CREATEROLE admin of Postgres 16+ only gets by granting it to itself.
          act(`drop group ${r.name}`, `GRANT ${pq(r.name)} TO CURRENT_USER`, `DROP OWNED BY ${pq(r.name)}`, `DROP ROLE ${pq(r.name)}`);
          continue;
        }
        if (r.login) act(`lock ${r.name}`, `ALTER ROLE ${pq(r.name)} NOLOGIN`);
        for (const x of memberships.filter((y) => y.member === r.name)) act(`revoke ${x.grp} from ${r.name}`, `REVOKE ${pq(x.grp)} FROM ${pq(r.name)}`);
      }
      if (!dryRun) {
        await sql.begin(async (t) => {
          for (const a of actions) {
            if (!bestEffort) {
              for (const s of a.statements) await t.unsafe(s);
              continue;
            }
            // Best effort: each change in its own savepoint, so one the admin may not make leaves the rest standing.
            await t.savepoint(async (sp) => {
              for (const s of a.statements) await sp.unsafe(s);
            }).catch((e: Error) => {
              a.error = e.message;
            });
          }
        });
      }
      return report(actions);
    } finally {
      await sql.end({ timeout: 1 });
    }
  },

  async query(db, login, text, opts, params) {
    const sql = await pgConnect(db, login, { app: opts.app, timeoutMs: opts.timeoutMs });
    try {
      // A read role runs one statement in a read-only transaction: grants alone leave it what Postgres gives everyone,
      // large objects and temporary tables, and one statement cannot switch the transaction or its timeout off first.
      if (opts.readOnly) return await sql.begin("read only", (t) => pgRun(t, text, opts, params)) as QueryResult;
      return await pgRun(sql, text, opts, params);
    } finally {
      await sql.end({ timeout: 1 });
    }
  },

  async tables(db, login, masked) {
    const sql = await pgConnect(db, login, { app: "mue schema", timeoutMs: 10_000 });
    try {
      const schemas = [...new Set(db.roles.flatMap((r) => r.schemas))];
      const rels = await pgRelations(sql, schemas);
      // What this member may read: relations it holds any privilege on (its own engine user decides).
      const mine = new Set((await sql<{ oid: number }[]>`
        select c.oid::int as oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = any(${schemas}) and (has_table_privilege(c.oid, 'SELECT') or has_any_column_privilege(c.oid, 'SELECT') or has_table_privilege(c.oid, 'UPDATE'))`).map((r) => r.oid));
      return rels.filter((r) => mine.has(r.oid)).map((r) => {
        const hidden = maskedColumns(db, r.schema, r.name);
        return { schema: r.schema, name: r.name, kind: r.kind === "v" || r.kind === "m" ? "view" as const : "table" as const, columns: r.columns.map((c) => ({ name: c.name, type: c.type, pk: c.pk, masked: masked && hidden.includes(c.name) })) };
      });
    } finally {
      await sql.end({ timeout: 1 });
    }
  },

  async updateRow(db, login, table, key, set, opts) {
    const cols = Object.keys(set);
    const keys = Object.keys(key);
    const params = [...cols.map((c) => set[c]), ...keys.map((k) => key[k])];
    const statement = `UPDATE ${pq(table.schema)}.${pq(table.table)} SET ${cols.map((c, i) => `${pq(c)} = $${i + 1}`).join(", ")} WHERE ${keys.map((k, i) => `${pq(k)} IS NOT DISTINCT FROM $${cols.length + i + 1}`).join(" AND ")}`;
    const sql = await pgConnect(db, login, { app: opts.app, timeoutMs: opts.timeoutMs });
    try {
      const affected = await sql.begin(async (t) => {
        const r = await t.unsafe(statement, params as postgres.ParameterOrJSON<never>[]);
        if (r.count !== 1) throw Object.assign(new Error(`the key matches ${r.count} rows, not one: nothing changed`), { code: "not_one_row" });
        return r.count;
      });
      return { statement, params, affected };
    } finally {
      await sql.end({ timeout: 1 });
    }
  },

  rowsStatement(db, table, masked, order, limit, offset) {
    const viaMask = masked && maskedColumns(db, table.schema, table.table).length > 0;
    const from = `${pq(viaMask ? maskedSchema(table.schema) : table.schema)}.${pq(table.table)}`;
    return `SELECT * FROM ${from}${order ? ` ORDER BY ${pq(order.column)} ${order.desc ? "DESC" : "ASC"}` : ""} LIMIT ${limit} OFFSET ${offset}`;
  },
};

/** What a pass tells: every change it made or would make, every failure, never a password. */
function report(actions: Action[]): Action[] {
  return actions.filter((a) => !a.quiet || a.error).map((a) => ({ summary: a.summary, statements: a.statements.map(redactPassword), ...(a.error ? { error: a.error } : {}) }));
}

function dbGroupName(db: Database, role: string, reveal: boolean): string {
  return `${db.prefix}g_${role}${reveal ? "_reveal" : ""}`;
}

/** Passwords and verifiers never leave the engine call: action statements are shown with them cut. */
function redactPassword(s: string): string {
  return s.replace(/(PASSWORD|IDENTIFIED BY) '[^']*'/g, "$1 '…'");
}

// ------------------------------------------------------------------------------------------------------------- MySQL

const mq = (s: string) => `\`${s.replace(/`/g, "``")}\``;
const ml = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;

async function myConnect(db: Database, login: Login, opts: { database?: string | null; timeoutMs?: number }) {
  await checkTarget(db);
  const mysql = await import("mysql2/promise");
  const conn = await mysql.createConnection({
    host: db.host, port: db.port, user: login.user, password: login.password, ...(opts.database === null ? {} : { database: opts.database ?? db.database }),
    connectTimeout: 10_000, multipleStatements: false, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
    ...(db.ssl === "disable" || db.ssl === "prefer" ? {} : { ssl: { rejectUnauthorized: db.ssl === "verify-full" } }),
  });
  if (opts.timeoutMs) await conn.query(`SET SESSION max_execution_time = ${Math.floor(opts.timeoutMs)}`).catch(() => {});
  return conn;
}

interface MyRel { schema: string; name: string; kind: "table" | "view"; columns: { name: string; type: string; pk: boolean }[] }

async function myRelations(conn: import("mysql2/promise").Connection, schemas: string[]): Promise<MyRel[]> {
  if (!schemas.length) return [];
  const [rows] = await conn.query(
    `select c.table_schema s, c.table_name t, t.table_type k, c.column_name col, c.column_type type, c.column_key ck
     from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
     where c.table_schema in (?) order by c.table_schema, c.table_name, c.ordinal_position`, [schemas]);
  const out = new Map<string, MyRel>();
  for (const r of rows as { s: string; t: string; k: string; col: string; type: string; ck: string }[]) {
    const k = `${r.s}.${r.t}`;
    if (!out.has(k)) out.set(k, { schema: r.s, name: r.t, kind: r.k === "VIEW" ? "view" : "table", columns: [] });
    out.get(k)!.columns.push({ name: r.col, type: r.type, pk: r.ck === "PRI" });
  }
  return [...out.values()];
}

const myMaskedDb = (db: Database, schema: string) => maskedSchema(schema);

const mysqlEngine: Engine = {
  async sync(plan, admin, dryRun, bestEffort = false) {
    const { db } = plan;
    const conn = await myConnect(db, admin, { database: null });
    try {
      const actions: Action[] = [];
      const act = (summary: string, ...statements: string[]) => actions.push({ summary, statements });
      const schemas = [...new Set(db.roles.flatMap((r) => r.schemas))];
      const rels = (await myRelations(conn, schemas)).filter((r) => !r.schema.endsWith("__masked"));
      const [users] = await conn.query("select user u, host h, account_locked l from mysql.user where left(user, ?) = ?", [db.prefix.length, db.prefix]);
      const existing = new Map((users as { u: string; h: string; l: string }[]).filter((u) => u.h === db.userHost).map((u) => [u.u, u.l === "Y"]));
      const masking = db.mask.columns.length > 0;
      const account = (u: string) => `${ml(u)}@${ml(db.userHost)}`;
      const scope = (role: DbRole) => rels.filter((r) => role.schemas.includes(r.schema) && (!role.tables || role.tables.some((t) => t.schema === r.schema && t.table === r.name)));
      const hiddenOf = (r: MyRel) => maskedColumns(db, r.schema, r.name).filter((c) => r.columns.some((x) => x.name === c));

      // Masked databases: <db>__masked holds a view of every table a role reaches, hidden columns as ****, so a masked
      // member's unqualified names land on them. SQL SECURITY INVOKER: the member's own grants still decide.
      const reach = [...new Map(db.roles.flatMap(scope).map((r) => [`${r.schema}.${r.name}`, r])).values()];
      const maskedDbs = masking ? [...new Set(reach.map((r) => r.schema))].filter((s) => reach.some((r) => r.schema === s && hiddenOf(r).length)) : [];
      for (const s of maskedDbs) {
        const md = myMaskedDb(db, s);
        const [have] = await conn.query("select table_name n from information_schema.views where table_schema = ?", [md]);
        const want = reach.filter((r) => r.schema === s);
        const stmts = [`CREATE DATABASE IF NOT EXISTS ${mq(md)}`];
        for (const h of have as { n: string }[]) if (!want.some((w) => w.name === h.n)) stmts.push(`DROP VIEW IF EXISTS ${mq(md)}.${mq(h.n)}`);
        for (const r of want) {
          const hidden = hiddenOf(r);
          const cols = r.columns.map((c) => (hidden.includes(c.name) ? `${ml(MASK)} AS ${mq(c.name)}` : mq(c.name))).join(", ");
          stmts.push(`CREATE OR REPLACE SQL SECURITY INVOKER VIEW ${mq(md)}.${mq(r.name)} AS SELECT ${cols} FROM ${mq(r.schema)}.${mq(r.name)}`);
        }
        actions.push({ quiet: true, summary: `masked database ${md}: ${want.length} views`, statements: stmts });
      }

      // Members: MySQL and MariaDB activate roles differently, so each user holds its grants directly, worked out here.
      const desired = new Set(plan.members.map((m) => m.user));
      for (const m of plan.members) {
        if (existing.has(m.user) && !plan.known.has(m.user)) {
          act(`! skipped @${m.handle}: user ${m.user} exists and is not Mue's`);
          continue;
        }
        if (!existing.has(m.user)) act(`create user ${m.user} for @${m.handle}`, `CREATE USER ${account(m.user)} IDENTIFIED BY ${ml(m.password)}`);
        else {
          if (existing.get(m.user)) act(`unlock ${m.user}`, `ALTER USER ${account(m.user)} ACCOUNT UNLOCK`);
          if (m.fresh) act(`set password of ${m.user}`, `ALTER USER ${account(m.user)} IDENTIFIED BY ${ml(m.password)}`);
        }
        const grants = [`REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${account(m.user)}`];
        for (const role of m.roles) {
          const privs = role.access === "admin" ? ["ALL PRIVILEGES"] : ACCESS_PRIVS[role.access];
          for (const s of role.schemas) {
            const masks = m.masked && rels.some((r) => r.schema === s && hiddenOf(r).length);
            if (!role.tables && !masks) {
              grants.push(`GRANT ${privs.join(", ")} ON ${mq(s)}.* TO ${account(m.user)}`);
              continue;
            }
            for (const r of scope(role).filter((x) => x.schema === s)) {
              const hidden = m.masked ? hiddenOf(r) : [];
              const target = `${mq(r.schema)}.${mq(r.name)}`;
              const tablePrivs = (role.access === "admin" ? ["SELECT", "INSERT", "UPDATE", "DELETE", "ALTER", "INDEX", "DROP", "TRIGGER", "REFERENCES"] : ACCESS_PRIVS[role.access]).filter((p) => r.kind === "table" || ["SELECT", "INSERT", "UPDATE", "DELETE"].includes(p));
              if (!hidden.length) grants.push(`GRANT ${tablePrivs.join(", ")} ON ${target} TO ${account(m.user)}`);
              else {
                const rest = tablePrivs.filter((p) => p !== "SELECT");
                if (rest.length) grants.push(`GRANT ${rest.join(", ")} ON ${target} TO ${account(m.user)}`);
                const shown = r.columns.filter((c) => !hidden.includes(c.name)).map((c) => mq(c.name));
                if (shown.length) grants.push(`GRANT SELECT (${shown.join(", ")}) ON ${target} TO ${account(m.user)}`);
              }
              if (maskedDbs.includes(r.schema)) {
                grants.push(`GRANT ${tablePrivs.filter((p) => ["SELECT", "INSERT", "UPDATE", "DELETE"].includes(p)).join(", ")} ON ${mq(myMaskedDb(db, r.schema))}.${mq(r.name)} TO ${account(m.user)}`);
              }
            }
          }
        }
        actions.push({ quiet: true, summary: `grants of ${m.user}`, statements: grants });
      }
      for (const [u, locked] of existing) {
        if (desired.has(u) || !plan.known.has(u)) continue;
        // Locked and stripped every pass; reported only when it was still open.
        actions.push({ quiet: locked, summary: `lock ${u}`, statements: [`REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${account(u)}`, ...(locked ? [] : [`ALTER USER ${account(u)} ACCOUNT LOCK`])] });
      }
      if (!dryRun) {
        for (const a of actions) {
          try {
            for (const s of a.statements) await conn.query(s);
          } catch (e) {
            if (!bestEffort) throw e;
            a.error = (e as Error).message;
          }
        }
      }
      return report(actions);
    } finally {
      await conn.end().catch(() => {});
    }
  },

  async query(db, login, text, opts, params) {
    const masks = opts.masked && db.mask.columns.some((c) => c.schema === db.database);
    const conn = await myConnect(db, login, { database: masks ? myMaskedDb(db, db.database) : db.database, timeoutMs: opts.timeoutMs });
    try {
      const [res, fields] = await conn.query({ sql: text, rowsAsArray: true, timeout: opts.timeoutMs + 1000 }, params ?? []);
      if (!Array.isArray(res)) {
        const h = res as { affectedRows?: number };
        return { columns: [], rows: [], affected: h.affectedRows ?? null, truncated: false, command: null };
      }
      const rows = res as unknown[][];
      return { columns: (fields ?? []).map((f) => f.name), rows: rows.slice(0, opts.maxRows).map((r) => r.map(cell)), affected: null, truncated: rows.length > opts.maxRows, command: "SELECT" };
    } finally {
      await conn.end().catch(() => {});
    }
  },

  async tables(db, login, masked) {
    const conn = await myConnect(db, login, { database: null, timeoutMs: 10_000 });
    try {
      // information_schema shows a user only what it holds a privilege on.
      const rels = (await myRelations(conn, [...new Set(db.roles.flatMap((r) => r.schemas))]));
      return rels.map((r) => {
        const hidden = maskedColumns(db, r.schema, r.name);
        return { schema: r.schema, name: r.name, kind: r.kind, columns: r.columns.map((c) => ({ name: c.name, type: c.type, pk: c.pk, masked: masked && hidden.includes(c.name) })) };
      });
    } finally {
      await conn.end().catch(() => {});
    }
  },

  async updateRow(db, login, table, key, set, opts) {
    const cols = Object.keys(set);
    const keys = Object.keys(key);
    const params = [...cols.map((c) => set[c]), ...keys.map((k) => key[k])];
    const statement = `UPDATE ${mq(table.schema)}.${mq(table.table)} SET ${cols.map((c) => `${mq(c)} = ?`).join(", ")} WHERE ${keys.map((k) => `${mq(k)} <=> ?`).join(" AND ")}`;
    const conn = await myConnect(db, login, { timeoutMs: opts.timeoutMs });
    try {
      await conn.beginTransaction();
      const [r] = await conn.query(statement, params);
      const affected = (r as { affectedRows: number }).affectedRows;
      if (affected !== 1) {
        await conn.rollback();
        throw Object.assign(new Error(`the key matches ${affected} rows, not one: nothing changed`), { code: "not_one_row" });
      }
      await conn.commit();
      return { statement, params, affected };
    } finally {
      await conn.end().catch(() => {});
    }
  },

  rowsStatement(db, table, masked, order, limit, offset) {
    const viaMask = masked && maskedColumns(db, table.schema, table.table).length > 0;
    return `SELECT * FROM ${mq(viaMask ? myMaskedDb(db, table.schema) : table.schema)}.${mq(table.table)}${order ? ` ORDER BY ${mq(order.column)} ${order.desc ? "DESC" : "ASC"}` : ""} LIMIT ${limit} OFFSET ${offset}`;
  },
};

// ------------------------------------------------------------------------------------------------------------ SQLite

/**
 * SQLite has no server and no users: Mue runs the `sqlite3` shell in safe mode (no ATTACH, VACUUM INTO, extensions or
 * file-writing commands) on the configured file, read-only unless the member holds write. Whole-file access only.
 */
async function sqliteRun(db: Database, sql: string, opts: { readOnly: boolean; timeoutMs: number }): Promise<string> {
  await checkTarget(db);
  if (/^\s*\./.test(sql)) throw Object.assign(new Error("SQL only: shell dot-commands are not run"), { code: "dot_command" });
  // The shell takes an argument that starts with `-` as an option wherever it stands (`-A` writes archives): SQL never does.
  const args = ["sqlite3", "-safe", "-json", "-bail", ...(opts.readOnly ? ["-readonly"] : []), "-cmd", ".timeout 2000", db.path, `\n${sql}`];
  const p = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), opts.timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  if (p.signalCode) throw Object.assign(new Error(`statement timed out after ${opts.timeoutMs} ms`), { code: "timeout" });
  if (code !== 0) throw Object.assign(new Error(err.trim().replace(/^(Parse )?error[^:]*:\s*/i, "") || `sqlite3 exited ${code}`), { code: "sqlite_error" });
  return out;
}

/** The shell's JSON mode writes each result set as `[{…},\n{…}]`, one row per line. */
function sqliteSets(out: string): Record<string, unknown>[][] {
  const sets: Record<string, unknown>[][] = [];
  for (const raw of out.split("\n")) {
    if (!raw) continue;
    if (raw.startsWith("[")) sets.push([]);
    const line = raw.replace(/^\[/, "").replace(/[,\]]$/, "");
    if (line) sets.at(-1)?.push(JSON.parse(line));
  }
  return sets;
}

const sq = (s: string) => `"${s.replace(/"/g, '""')}"`;
const sl = (v: unknown) => (v === null || v === undefined ? "NULL" : typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "boolean" ? (v ? "1" : "0") : `'${String(v).replace(/'/g, "''")}'`);

const sqliteEngine: Engine = {
  async sync(plan) {
    await checkTarget(plan.db);
    const f = Bun.file(plan.db.path);
    if (!(await f.exists())) throw new Error(`${plan.db.path} does not exist on the Mue server`);
    return [];
  },

  async query(db, _login, text, opts) {
    const out = await sqliteRun(db, `${text.replace(/;\s*$/, "")};\nSELECT changes() AS "__mue_changes";`, opts);
    const sets = sqliteSets(out);
    const changes = Number(sets.pop()?.[0]?.["__mue_changes"] ?? 0);
    const last = sets.at(-1) ?? [];
    const columns = last.length ? Object.keys(last[0]!) : [];
    return { columns, rows: last.slice(0, opts.maxRows).map((r) => columns.map((c) => cell(r[c]))), affected: last.length ? null : changes, truncated: last.length > opts.maxRows, command: null };
  },

  async tables(db) {
    const out = await sqliteRun(db, `SELECT m.name AS t, m.type AS k, p.name AS c, p.type AS ty, p.pk AS pk FROM sqlite_schema m, pragma_table_info(m.name) p WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%' ORDER BY m.name, p.cid`, { readOnly: true, timeoutMs: 10_000 });
    const map = new Map<string, TableInfo>();
    for (const r of sqliteSets(out)[0] ?? []) {
      const t = String(r["t"]);
      if (!map.has(t)) map.set(t, { schema: "main", name: t, kind: r["k"] === "view" ? "view" : "table", columns: [] });
      map.get(t)!.columns.push({ name: String(r["c"]), type: String(r["ty"] ?? ""), pk: Number(r["pk"]) > 0, masked: false });
    }
    return [...map.values()];
  },

  async updateRow(db, _login, table, key, set, opts) {
    const cols = Object.keys(set);
    const keys = Object.keys(key);
    const statement = `UPDATE ${sq(table.table)} SET ${cols.map((c) => `${sq(c)} = ${sl(set[c])}`).join(", ")} WHERE ${keys.map((k) => `${sq(k)} IS ${sl(key[k])}`).join(" AND ")}`;
    // One transaction: the update, then a guard that fails (rolling it back) unless exactly one row changed.
    const guarded = `BEGIN; ${statement}; SELECT CASE WHEN changes() = 1 THEN 1 ELSE json_extract('not one row', '$') END AS ok; COMMIT;`;
    try {
      await sqliteRun(db, guarded, opts);
    } catch (e) {
      if (/malformed JSON|not one row/i.test(String((e as Error).message))) throw Object.assign(new Error("the key does not match exactly one row: nothing changed"), { code: "not_one_row" });
      throw e;
    }
    return { statement, params: [], affected: 1 };
  },

  rowsStatement(_db, table, _masked, order, limit, offset) {
    return `SELECT * FROM ${sq(table.table)}${order ? ` ORDER BY ${sq(order.column)} ${order.desc ? "DESC" : "ASC"}` : ""} LIMIT ${limit} OFFSET ${offset}`;
  },
};

export function engineFor(db: Database): Engine {
  return db.engine === "postgres" ? postgresEngine : db.engine === "mysql" ? mysqlEngine : sqliteEngine;
}
