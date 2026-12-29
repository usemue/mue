// Databases (ADR 0012): Mue as credential custodian. Each member holding a role on a database gets its own engine user,
// whose password is minted and encrypted here and never leaves the server; every query a member runs (web, CLI, agent)
// runs as that user, so the engine's grants decide, and lands in the query log first.
import { adminActor, refuse, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { accessOf, canReview, dbUser, maskedColumns, maskedFor, rolesOf, statementKind, type Database } from "../domain/databases.ts";
import { forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { engineFor, maskResult, newPassword, type Login, type MemberPlan, type QueryResult } from "./dbengines.ts";
import { emit } from "./events.ts";
import { openForServer, sealForServer, serverSecret } from "./secrets.ts";

const credAad = (db: string, memberId: string, user: string) => `db:${db}:${memberId}:${user}`;

function database(snap: Snapshot, name: string): Database {
  const db = snap.databases.get(name);
  if (!db) throw notFound("database");
  return db;
}

async function disabledMembers(ctx: Ctx): Promise<Set<string>> {
  return new Set((await ctx.sql<{ id: string }[]>`select id from members where disabled_at is not null`).map((r) => r.id));
}

async function secretLogin(ctx: Ctx, user: string, secret: string): Promise<Login> {
  const password = await serverSecret(ctx, secret);
  if (password === null) throw invalid("secret_unset", `the secret '${secret}' (the password of ${user}) has no value yet`, { try: `mue secret-set ${secret} < password-file` });
  return { user, password };
}

async function adminLogin(ctx: Ctx, db: Database): Promise<Login> {
  if (db.engine === "sqlite") return { user: "", password: "" };
  return secretLogin(ctx, db.adminUser, db.adminSecret);
}

/** The login a proxied member runs as: their first role (in file order) that names one, else the connection's. */
function proxyLoginOf(snap: Snapshot, db: Database, memberId: string): { user: string; secret: string } | null {
  return rolesOf(snap, db, memberId).find((r) => r.login)?.login ?? db.login;
}

/** The last real pass on a database: whether auto mode may trust each member's own user. */
async function lastPass(ctx: Ctx, name: string) {
  const [r] = await ctx.sql<{ status: string; degraded: boolean }[]>`
    select status, degraded from db_syncs where database = ${name} and not dry_run and status <> 'running' order by started_at desc limit 1`;
  return r ?? null;
}

/** A member's stored login on a database, or null before its first provisioning pass. */
async function memberLogin(ctx: Ctx, db: Database, memberId: string): Promise<Login | null> {
  if (db.engine === "sqlite") return { user: "", password: "" };
  const [c] = await ctx.sql<{ username: string; ciphertext: Uint8Array; nonce: Uint8Array; wrapped_key: Uint8Array; key_nonce: Uint8Array }[]>`
    select username, ciphertext, nonce, wrapped_key, key_nonce from db_credentials where database = ${db.name} and member_id = ${memberId}`;
  return c ? { user: c.username, password: openForServer(ctx, c, credAad(db.name, memberId, c.username)) } : null;
}

const running = new Map<string, Promise<unknown>>();

/**
 * One provisioning pass (ADR 0012): the engine's users, groups and grants brought to what the configuration says.
 * Members holding a role (and not suspended) get a user and a password minted here; anyone else Mue made a user for is
 * locked. `rotate` mints new passwords (a handle, or every member). A dry run reports the changes and applies nothing.
 * Passes on one database never overlap.
 */
export async function syncDatabase(ctx: Ctx, actorId: string | null, name: string, opts: { dryRun?: boolean; rotate?: string } = {}) {
  const prev = running.get(name);
  if (prev) await prev.catch(() => {});
  const p = syncOnce(ctx, actorId, name, opts);
  running.set(name, p);
  try {
    return await p;
  } finally {
    if (running.get(name) === p) running.delete(name);
  }
}

async function syncOnce(ctx: Ctx, actorId: string | null, name: string, opts: { dryRun?: boolean; rotate?: string }) {
  const snap = await active(ctx);
  const db = database(snap, name);
  const dryRun = !!opts.dryRun;
  const [row] = await ctx.sql<{ id: string }[]>`insert into db_syncs (database, actor_id, dry_run) values (${name}, ${actorId}, ${dryRun}) returning id::text`;
  const id = row!.id;
  try {
    if (db.mode === "proxy") return await checkLogins(ctx, actorId, db, id, dryRun);
    const off = await disabledMembers(ctx);
    const creds = await ctx.sql<{ member_id: string; username: string }[]>`select member_id, username from db_credentials where database = ${name}`;
    const members: MemberPlan[] = [];
    for (const m of snap.members.values()) {
      const roles = rolesOf(snap, db, m.id);
      if (!roles.length || off.has(m.id)) continue;
      const user = dbUser(db, m.handle);
      const had = creds.find((c) => c.member_id === m.id);
      // A new password: none yet, the handle (so the user) changed, or a rotation asked for. Otherwise the one Mue holds,
      // which also creates a user a failed pass left missing.
      const mint = db.engine !== "sqlite" && (!had || had.username !== user || opts.rotate === "all" || opts.rotate === m.handle);
      const held = mint || db.engine === "sqlite" ? null : (await memberLogin(ctx, db, m.id))?.password ?? null;
      members.push({ memberId: m.id, handle: m.handle, user, password: held ?? newPassword(), fresh: mint, roles, masked: maskedFor(snap, db, m.id) });
    }
    if (!dryRun) {
      // Credentials are stored before the engine changes: a pass that fails half-way is finished by the next one.
      await tx(ctx.sql, async (t) => {
        for (const m of members) {
          if (!m.fresh) continue;
          const sealed = sealForServer(ctx, m.password, credAad(name, m.memberId, m.user));
          const fresh = !creds.some((c) => c.member_id === m.memberId);
          await t`insert into db_credentials (database, member_id, username, ciphertext, nonce, wrapped_key, key_nonce)
                  values (${name}, ${m.memberId}, ${m.user}, ${sealed.ciphertext}, ${sealed.nonce}, ${sealed.wrapped_key}, ${sealed.key_nonce})
                  on conflict (database, member_id) do update set username = excluded.username, ciphertext = excluded.ciphertext, nonce = excluded.nonce,
                    wrapped_key = excluded.wrapped_key, key_nonce = excluded.key_nonce, rotated_at = now()`;
          await emit(t, { kind: fresh ? "db.credential.created" : "db.credential.rotated", actor_id: actorId, payload: { database: name, member_id: m.memberId } });
        }
      });
    }
    const known = new Set([...creds.map((c) => c.username), ...(dryRun ? [] : members.filter((m) => m.fresh).map((m) => m.user))]);
    const actions = await engineFor(db).sync({ db, members, known }, await adminLogin(ctx, db), dryRun, db.mode === "auto");
    const degraded = actions.some((a) => a.error);
    await tx(ctx.sql, async (t) => {
      await t`update db_syncs set status = 'ok', finished_at = now(), degraded = ${degraded}, actions = ${t.json(actions as never)} where id = ${id}`;
      if (!dryRun) await emit(t, { kind: "db.synced", actor_id: actorId, payload: { database: name, changes: actions.length } });
    });
    return { id, database: name, mode: db.mode, dry_run: dryRun, degraded, members: members.length, actions: actions.map((a) => (a.error ? `! ${a.summary}: ${a.error}` : a.summary)), statements: actions.flatMap((a) => a.statements) };
  } catch (e) {
    const message = e instanceof Problem ? e.message : String((e as Error).message ?? e);
    await ctx.sql`update db_syncs set status = 'error', finished_at = now(), degraded = ${db.mode === "auto"}, error = ${message} where id = ${id}`;
    if (e instanceof Problem) throw e;
    throw new Problem(502, "db_sync_failed", `provisioning ${name} failed: ${message}`);
  }
}

/** Proxy mode provisions nothing: a pass checks that every login members run as can connect. */
async function checkLogins(ctx: Ctx, actorId: string | null, db: Database, id: string, dryRun: boolean) {
  const logins = [...new Map([db.login, ...db.roles.map((r) => r.login)].filter((l) => !!l).map((l) => [`${l!.user}\u0000${l!.secret}`, l!])).values()];
  const actions: { summary: string; statements: string[]; error?: string }[] = [];
  for (const l of logins) {
    try {
      await engineFor(db).query(db, await secretLogin(ctx, l.user, l.secret), "SELECT 1", { timeoutMs: 10_000, maxRows: 1, masked: false, app: "mue login check", readOnly: true });
    } catch (e) {
      actions.push({ summary: `login ${l.user}`, statements: [], error: e instanceof Problem ? e.message : String((e as Error).message ?? e) });
    }
  }
  const degraded = actions.length > 0;
  await tx(ctx.sql, async (t) => {
    await t`update db_syncs set status = 'ok', finished_at = now(), degraded = ${degraded}, actions = ${t.json(actions as never)} where id = ${id}`;
    if (!dryRun) await emit(t, { kind: "db.synced", actor_id: actorId, payload: { database: db.name, changes: 0 } });
  });
  return { id, database: db.name, mode: db.mode, dry_run: dryRun, degraded, members: 0, actions: actions.map((a) => `! ${a.summary}: ${a.error}`), statements: [] as string[] };
}

/** Every database, after a configuration change, a suspension or on the timer. Failures are kept in db_syncs. */
export async function syncAll(ctx: Ctx): Promise<void> {
  const snap = await active(ctx);
  for (const name of snap.databases.keys()) {
    await syncDatabase(ctx, null, name).catch((e) => console.error(`db sync ${name}:`, (e as Error).message));
  }
}

/** Who may use a database through Mue: a member holding a role, not suspended, never an untrusted claim. */
async function admit(ctx: Ctx, actor: Actor, name: string) {
  const snap = await active(ctx);
  const db = database(snap, name);
  if (actor.untrusted) throw forbidden("an untrusted thread's claim does not reach databases");
  const access = accessOf(snap, db, actor.memberId);
  if (!access) throw forbidden(`you hold no role on ${name}`);
  // The member's engine user holds every role its member holds. A claim whose role is capped (ADR 0013) uses it only
  // when the role it acts with holds the same roles and the same mask: an admin's `role:` grant is not its to use here.
  if (rolesOf(snap, db, actor).length !== rolesOf(snap, db, actor.memberId).length || maskedFor(snap, db, actor) !== maskedFor(snap, db, actor.memberId)) {
    throw refuse(snap, actor, `you hold no role on ${name}`);
  }
  const [m] = await ctx.sql`select 1 from members where id = ${actor.memberId} and disabled_at is not null`;
  if (m) throw forbidden("member suspended");
  const masked = maskedFor(snap, db, actor.memberId);
  const handle = snap.members.get(actor.memberId)!.handle;
  const fallback = proxyLoginOf(snap, db, actor.memberId);
  // Proxy mode: the member runs as an existing login, with exactly what that login may do; Mue attributes and logs.
  if (db.mode === "proxy") return { snap, db, access, login: await secretLogin(ctx, fallback!.user, fallback!.secret), masked, handle, proxied: true };
  let login = await memberLogin(ctx, db, actor.memberId);
  let pass = db.mode === "auto" ? await lastPass(ctx, name) : null;
  // A member who just got a role is provisioned on first use rather than waiting for the timer.
  if (!login && !pass?.degraded) {
    await syncDatabase(ctx, null, name).catch((e) => {
      if (db.mode !== "auto") throw e;
    });
    login = await memberLogin(ctx, db, actor.memberId);
    if (db.mode === "auto") pass = await lastPass(ctx, name);
  }
  // Auto mode trusts a member's own user only after a complete pass. Otherwise it falls back to the role's own login,
  // never to the admin's, and never for a member whose hidden fields the engine might not be hiding.
  if (db.mode === "auto" && !(login && pass?.status === "ok" && !pass.degraded)) {
    const own = rolesOf(snap, db, actor.memberId).find((r) => r.login)?.login;
    if (masked) throw forbidden(`${name} is not fully provisioned, so its hidden fields cannot be guaranteed: try again after an admin fixes it (mue db-syncs ${name})`);
    if (!own) throw forbidden(`${name} is not fully provisioned and your role names no login of its own to run as (mue db-syncs ${name} shows why)`);
    return { snap, db, access, login: await secretLogin(ctx, own.user, own.secret), masked, handle, proxied: true };
  }
  if (!login) throw new Problem(409, "not_provisioned", `your user on ${name} could not be provisioned`, { hint: "an admin can see why: mue db-sync <database> --dry-run" });
  return { snap, db, access, login, masked, handle, proxied: false };
}

type Via = "query" | "rows" | "edit";

/** The query log row is written before the statement runs: an attempt is on record even if Mue stops mid-way. */
type Admitted = Awaited<ReturnType<typeof admit>>;

async function logged<T extends { result?: QueryResult; affected?: number }>(ctx: Ctx, actor: Actor, a: Admitted, via: Via, statement: string, params: unknown[] | null, run: () => Promise<T>): Promise<T & { query_id: string; duration_ms: number }> {
  const [row] = await ctx.sql<{ id: string }[]>`
    insert into db_queries (database, member_id, username, claim_id, session_kind, via, statement, params, kind, status, masked, proxied)
    values (${a.db.name}, ${actor.memberId}, ${a.login.user || null}, ${actor.claimId ?? null}, ${actor.sessionKind}, ${via}, ${statement},
            ${params ? ctx.sql.json(params as never) : null}, ${statementKind(statement)}, 'running', ${a.masked}, ${a.proxied})
    returning id::text`;
  const masked = a.masked;
  const started = performance.now();
  try {
    const out = await run();
    const r = out.result;
    const ms = Math.round(performance.now() - started);
    await ctx.sql`update db_queries set status = 'ok', duration_ms = ${ms},
                    rows_returned = ${r ? r.rows.length : null}, rows_affected = ${r ? r.affected : out.affected ?? null} where id = ${row!.id}`;
    return { ...out, query_id: row!.id, duration_ms: ms };
  } catch (e) {
    const err = e as Error & { code?: string };
    const message = String(err.message ?? e).slice(0, 2000);
    await ctx.sql`update db_queries set status = 'error', duration_ms = ${Math.round(performance.now() - started)}, error = ${message} where id = ${row!.id}`;
    if (e instanceof Problem) throw e;
    throw new Problem(422, err.code === "not_one_row" ? "not_one_row" : "db_error", message, { query_id: row!.id, ...(masked && /permission denied|command denied|denied for column/i.test(message) ? { hint: "some columns are hidden from you and the database refuses them: use unqualified table names (they read hidden columns as ****) or name only the columns you may read" } : {}) });
  }
}

// A proxied member's login decides what it may do, whatever its role is called.
const opts = (a: Admitted, via: Via) => ({ timeoutMs: a.db.statementTimeoutMs, maxRows: a.db.maxRows, masked: a.masked, app: `mue/${a.handle}/${via}`, readOnly: a.access === "read" && !a.proxied });

/** Run SQL as the member's own engine user (`mue db-query`). */
export async function query(ctx: Ctx, actor: Actor, name: string, sql: string) {
  if (!sql.trim()) throw invalid("missing_sql", "sql is required", { missing: ["sql"] });
  if (sql.length > 100_000) throw invalid("sql_too_long", "sql is at most 100 000 characters");
  const a = await admit(ctx, actor, name);
  const out = await logged(ctx, actor, a, "query", sql, null, async () => ({ result: await engineFor(a.db).query(a.db, a.login, sql, opts(a, "query")) }));
  const result = a.masked ? maskResult(a.db, out.result) : out.result;
  return { query_id: out.query_id, duration_ms: out.duration_ms, database: name, masked: a.masked, ...result };
}

/** Tables and columns the member reaches, hidden columns marked. */
export async function schema(ctx: Ctx, actor: Actor, name: string) {
  const a = await admit(ctx, actor, name);
  const tables = await engineFor(a.db).tables(a.db, a.login, a.masked);
  return { database: name, engine: a.db.engine, access: a.access, masked: a.masked, tables };
}

function tableRef(db: Database, table: string) {
  const parts = table.split(".");
  if (parts.length > 2 || parts.some((p) => !p)) throw invalid("bad_table", "table is table or schema.table");
  const fallback = db.engine === "postgres" ? "public" : db.engine === "mysql" ? db.database : "main";
  return parts.length === 2 ? { schema: parts[0]!, table: parts[1]! } : { schema: fallback, table: parts[0]! };
}

/** A page of one table, as the phpMyAdmin-style browser shows it: hidden columns read ****. */
export async function rows(ctx: Ctx, actor: Actor, name: string, q: Record<string, string>) {
  const a = await admit(ctx, actor, name);
  const t = tableRef(a.db, q["table"] ?? "");
  const tables = await engineFor(a.db).tables(a.db, a.login, a.masked);
  const info = tables.find((x) => x.schema === t.schema && x.name === t.table);
  if (!info) throw notFound("table (or you hold no privilege on it)");
  const limit = Math.min(Math.max(Number(q["limit"] ?? 50) || 50, 1), Math.min(500, a.db.maxRows));
  const offset = Math.max(Number(q["offset"] ?? 0) || 0, 0);
  // A stable page: the chosen column, else the key (an unordered table moves an edited row to its end).
  const key = info.columns.find((c) => c.pk);
  const order = q["order"] && info.columns.some((c) => c.name === q["order"]) ? { column: q["order"], desc: q["dir"] === "desc" } : key ? { column: key.name, desc: false } : null;
  const statement = engineFor(a.db).rowsStatement(a.db, t, a.masked, order, limit, offset);
  const out = await logged(ctx, actor, a, "rows", statement, null, async () => ({ result: await engineFor(a.db).query(a.db, a.login, statement, { ...opts(a, "rows"), maxRows: limit }) }));
  const result = a.masked ? maskResult(a.db, out.result) : out.result;
  return { query_id: out.query_id, duration_ms: out.duration_ms, table: info, limit, offset, masked: a.masked, access: a.access, ...result };
}

/** Change one row by its key (the browser's inline edit): exactly one row or nothing. Hidden columns cannot be set by a masked member. */
export async function editRow(ctx: Ctx, actor: Actor, name: string, body: Record<string, unknown>) {
  const a = await admit(ctx, actor, name);
  // A proxied member's login decides what it may change; a provisioned one's roles already say.
  if (a.access === "read" && !a.proxied) throw forbidden(`your roles on ${name} are read-only`);
  const t = tableRef(a.db, typeof body["table"] === "string" ? body["table"] : "");
  const key = body["key"], set = body["set"];
  const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0;
  if (!isRecord(key) || !isRecord(set)) throw invalid("bad_edit", "key and set are non-empty objects of column: value");
  const tables = await engineFor(a.db).tables(a.db, a.login, a.masked);
  const info = tables.find((x) => x.schema === t.schema && x.name === t.table);
  if (!info) throw notFound("table (or you hold no privilege on it)");
  for (const c of [...Object.keys(key), ...Object.keys(set)]) if (!info.columns.some((x) => x.name === c)) throw invalid("bad_column", `no column '${c}' on ${t.table}`);
  if (a.masked) {
    const hidden = maskedColumns(a.db, t.schema, t.table);
    const touched = [...Object.keys(set), ...Object.keys(key)].filter((c) => hidden.includes(c));
    if (touched.length) throw forbidden(`${touched.join(", ")} ${touched.length > 1 ? "are" : "is"} hidden from you`);
  }
  for (const v of [...Object.values(key), ...Object.values(set)]) {
    if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw invalid("bad_value", "values are text, numbers, booleans or null");
  }
  const preview = `UPDATE ${t.schema}.${t.table} SET ${Object.keys(set).join(", ")} WHERE ${Object.keys(key).join(", ")}`;
  const out = await logged(ctx, actor, a, "edit", preview, [key, set], async () => {
    const r = await engineFor(a.db).updateRow(a.db, a.login, t, key, set, opts(a, "edit"));
    return { affected: r.affected, statement: r.statement };
  });
  await ctx.sql`update db_queries set statement = ${out.statement} where id = ${out.query_id}`;
  return { query_id: out.query_id, affected: out.affected };
}

/** Databases you may use or review, with your roles and whether hidden fields are hidden from you. */
export async function list(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const last = await ctx.sql<{ database: string; status: string; degraded: boolean; finished_at: Date | null; error: string | null; actions: unknown }[]>`
    select distinct on (database) database, status, degraded, finished_at, error, actions from db_syncs where not dry_run and status <> 'running' order by database, started_at desc`;
  return [...snap.databases.values()].flatMap((db) => {
    const roles = actor.untrusted ? [] : rolesOf(snap, db, actor);
    const review = canReview(snap, actor, db);
    if (!roles.length && !review) return [];
    const sync = last.find((s) => s.database === db.name);
    return [{
      name: db.name, title: db.title, description: db.description, engine: db.engine, mode: db.mode, degraded: !!sync?.degraded || sync?.status === "error",
      access: accessOf(snap, db, actor.memberId),
      // Proxy mode: the login you run as (the user name only), whose own grants decide.
      ...(db.mode === "proxy" && roles.length ? { runs_as: proxyLoginOf(snap, db, actor.memberId)?.user ?? null } : {}),
      roles: roles.map((r) => ({ name: r.name, access: r.access, schemas: r.schemas, tables: r.tables?.map((t) => `${t.schema}.${t.table}`) ?? null })),
      masked: roles.length ? maskedFor(snap, db, actor.memberId) : null, hidden_columns: db.mask.columns.length, review,
      ...(review ? {
        target: db.engine === "sqlite" ? db.path : `${db.host}:${db.port}/${db.database}`,
        all_roles: db.roles.map((r) => ({ name: r.name, access: r.access, login: r.login?.user ?? db.login?.user ?? null, members: r.members, schemas: r.schemas, tables: r.tables?.map((t) => `${t.schema}.${t.table}`) ?? null })),
        mask: { columns: db.mask.columns.map((c) => `${c.schema}.${c.table}.${c.column}`), reveal: db.mask.reveal },
        last_sync: sync ?? null,
      } : {}),
    }];
  });
}

/**
 * The query log: a reviewer (installation admins and the database's `review`) reads everyone's; anyone else only
 * their own. Newest first; `since` is a duration (`1h`, `30m`, `7d`) or a timestamp.
 */
export async function logs(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const snap = await active(ctx);
  if (actor.untrusted) throw forbidden("an untrusted thread's claim does not read the query log");
  const names = q["database"] ? [database(snap, q["database"]).name] : [...snap.databases.keys()];
  const reviewed = names.filter((n) => canReview(snap, actor, snap.databases.get(n)!));
  let member: string | null = null;
  if (q["member"]) {
    member = snap.byHandle.get(q["member"].replace(/^@/, "")) ?? null;
    if (!member) throw notFound("member");
  }
  const since = sinceOf(q["since"]);
  const limit = Math.min(Math.max(Number(q["limit"] ?? 100) || 100, 1), 1000);
  const status = q["status"] ?? null, kind = q["kind"] ?? null;
  const rows = await ctx.sql<Record<string, unknown>[]>`
    select q.id::text, q.database, q.member_id, q.username, q.claim_id, q.session_kind, q.via, q.statement, q.params, q.kind, q.status, q.error,
           q.rows_returned, q.rows_affected, q.duration_ms, q.masked, q.proxied, q.started_at
    from db_queries q
    where q.database = any(${names})
      and (q.database = any(${reviewed}) or q.member_id = ${actor.memberId})
      and (${member}::text is null or q.member_id = ${member})
      and (${since}::timestamptz is null or q.started_at >= ${since})
      and (${status}::text is null or q.status = ${status})
      and (${kind}::text is null or q.kind = ${kind})
    order by q.started_at desc, q.id desc limit ${limit}`;
  return rows.map((r): Record<string, unknown> => ({ ...r, member: snap.members.get(String(r["member_id"]))?.handle ?? null }));
}

function sinceOf(s: string | undefined): Date | null {
  if (!s) return null;
  const m = /^(\d+)(m|h|d)$/.exec(s);
  if (m) return new Date(Date.now() - Number(m[1]) * (m[2] === "m" ? 60_000 : m[2] === "h" ? 3_600_000 : 86_400_000));
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw invalid("bad_since", "since is a duration like 1h, 30m, 7d, or a timestamp");
  return d;
}

/** A provisioning pass on demand (installation admins): `--dry-run` shows what it would change, `--rotate <handle|all>` mints new passwords. */
export async function sync(ctx: Ctx, actor: Actor, name: string, body: Record<string, unknown>) {
  const snap = await active(ctx);
  database(snap, name);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "installation admins provision databases");
  const rotate = typeof body["rotate"] === "string" ? body["rotate"] : undefined;
  if (rotate && rotate !== "all" && !snap.byHandle.has(rotate.replace(/^@/, ""))) throw notFound("member");
  return syncDatabase(ctx, actor.memberId, name, { dryRun: body["dry_run"] === true, ...(rotate ? { rotate: rotate.replace(/^@/, "") } : {}) });
}

/** Recent provisioning passes (reviewers): what each changed or why it failed. */
export async function syncs(ctx: Ctx, actor: Actor, name: string) {
  const snap = await active(ctx);
  const db = database(snap, name);
  if (!canReview(snap, actor, db)) throw forbidden("reviewers of this database read its provisioning history");
  return ctx.sql`select id::text, actor_id, dry_run, started_at, finished_at, status, degraded, actions, error from db_syncs where database = ${name} order by started_at desc limit 50`;
}
