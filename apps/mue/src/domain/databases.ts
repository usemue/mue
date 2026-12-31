// Databases (ADR 0012): `databases/<name>.yaml` compiled, and who holds what on each. Pure: no engine, no clock.
import net from "node:net"; // the default import: a named one breaks the web app under `vite dev`, which loads this file too
import { DatabaseFile, decode } from "../schema/config.ts";
import { adminActor, matches, type Actor } from "./access.ts";
import type { Files, Snapshot } from "./config.ts";
import { parse as parseYaml, type Borrowed } from "./config-yaml.ts";

export type DbEngine = "postgres" | "mysql" | "sqlite";
/** `login`: proxy mode with no access named: whatever the database login itself may do. */
export type DbAccess = "read" | "write" | "admin" | "login";

export interface DbTableRef { schema: string; table: string }
export interface DbColumnRef extends DbTableRef { column: string }

export interface DbRole {
  name: string;
  access: DbAccess;
  /** Every schema the role reaches (postgres schemas, mysql databases). */
  schemas: string[];
  /** Narrowed to these tables, or every table of `schemas` when null. */
  tables: DbTableRef[] | null;
  members: string[];
  /** proxy, auto: an existing login this role's members run as, and the secret holding its password. */
  login: { user: string; secret: string } | null;
}

export type DbMode = "provision" | "proxy" | "auto";

export interface Database {
  name: string;
  file: string;
  title: string;
  description: string;
  engine: DbEngine;
  mode: DbMode;
  host: string;
  port: number;
  /** postgres, mysql: the database Mue connects to. */
  database: string;
  /** sqlite: the file. */
  path: string;
  ssl: "disable" | "prefer" | "require" | "verify-full";
  adminUser: string;
  adminSecret: string;
  /** proxy: the shared login, when a role names none. */
  login: { user: string; secret: string } | null;
  userHost: string;
  prefix: string;
  roles: DbRole[];
  mask: { columns: DbColumnRef[]; reveal: string[] };
  review: string[];
  statementTimeoutMs: number;
  maxRows: number;
}

const PRINCIPAL = /^(all|member:[a-z0-9-]+|team:[a-z0-9-]+|kind:(human|agent)|role:(owner|admin|member))$/;
/** Engine identifiers Mue writes: plain lower-case words, so quoting never has to carry user text. */
const IDENT = /^[a-z_][a-z0-9_$]*$/;
const ACCESS_RANK: Record<DbAccess, number> = { read: 0, write: 1, admin: 2, login: 3 };

function duration(s: string): number | null {
  const m = /^(\d+)(ms|s|m)$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "ms" ? 1 : m[2] === "s" ? 1000 : 60_000);
}

/** The addresses a connection tries, as its driver reads `host`: postgres.js takes `name[:port]`, comma-separated. */
export function endpointsOf(db: Pick<Database, "engine" | "host" | "port">): { host: string; port: number }[] {
  if (db.engine !== "postgres") return [{ host: db.host, port: db.port }];
  return db.host.split(",").map((h) => {
    const [host = "", port] = h.split(":");
    return { host, port: port ? Number.parseInt(port, 10) : db.port };
  });
}

/** An entry of a host list that is an IPv6 address, in brackets or not. postgres.js cuts a host at its first colon. */
const ipv6 = (h: string) => net.isIPv6(h.trim().replace(/^\[(.*)\](:\d+)?$/, "$1"));

/**
 * Why Mue does not connect to `host`, or null. Never a Unix socket, which postgres.js opens for any host holding a `/`:
 * Mue's bundled Postgres lets this server's OS user in there as a superuser (`checkTarget` in src/server/dbtarget.ts).
 * An empty name is this machine.
 */
export function hostProblem(engine: DbEngine, host: string): string | null {
  if (host.includes("/")) return "connection.host is a host name or address: Mue does not connect through a Unix socket (let the database listen on TCP, 127.0.0.1 is enough)";
  if (engine === "postgres" && host.split(",").some(ipv6)) return "connection.host: IPv6 literals are not supported for Postgres (use 127.0.0.1 or a host name)";
  if (endpointsOf({ engine, host, port: 0 }).some((e) => !e.host.trim())) return "connection.host names no host";
  return null;
}

/**
 * `fresh`: new configuration being accepted, against `prior`, the revision it would replace: a host Mue does not connect
 * to is refused unless `prior` has it. Stored revisions still compile; connecting is what refuses theirs.
 */
export function compileDatabases(files: Files, byHandle: ReadonlyMap<string, string>, teams: ReadonlyMap<string, unknown>, secrets: ReadonlyMap<string, unknown>, invalid: { path: string; message: string }[], fresh: { prior: Snapshot | undefined } | null = null, borrowed?: Borrowed): Map<string, Database> {
  const out = new Map<string, Database>();
  for (const file of Object.keys(files).sort()) {
    if (!file.startsWith("databases/")) continue;
    const m = /^databases\/([a-z0-9][a-z0-9-]*)\.yaml$/.exec(file);
    const bad = (message: string) => invalid.push({ path: file, message });
    if (!m) {
      bad("a database file is databases/<name>.yaml, the name in lower-case words and dashes");
      continue;
    }
    let f: DatabaseFile;
    try {
      f = decode(DatabaseFile, parseYaml(files[file]!, borrowed));
    } catch (e) {
      bad(e instanceof Error ? e.message.replace(/^SchemaError\(|\)$/g, "") : String(e));
      continue;
    }
    const name = m[1]!;
    const c = f.connection;
    const engine = f.engine;
    const mode = f.mode ?? "provision";
    const principals = (where: string, list: readonly string[]) => {
      for (const p of list) {
        if (!PRINCIPAL.test(p)) bad(`${where}: invalid principal '${p}'`);
        else if (p.startsWith("member:") && !byHandle.has(p.slice(7))) bad(`${where}: unknown member '${p.slice(7)}'`);
        else if (p.startsWith("team:") && !teams.has(p.slice(5))) bad(`${where}: unknown team '${p.slice(5)}'`);
      }
    };
    if (engine === "sqlite") {
      if (!c.path || !c.path.startsWith("/") || c.path.includes("..")) bad("sqlite: connection.path is the file's absolute path on the Mue server");
      for (const k of ["host", "port", "database", "admin_user", "admin_secret", "user_host", "ssl"] as const) if (c[k] !== undefined) bad(`sqlite: connection.${k} does not apply (SQLite has no server and no users)`);
      // No users: Mue alone enforces a SQLite file, so it offers only what it can enforce whole.
      if (f.mask) bad("sqlite: mask is not available (SQLite has no users, so hidden fields cannot be enforced by the engine)");
      for (const [r, role] of Object.entries(f.roles)) if (role.tables || role.schemas || role.user || role.secret) bad(`roles.${r}: sqlite roles cover the whole file (no tables, schemas or logins)`);
      if (f.mode) bad("sqlite: mode does not apply (Mue opens the file itself)");
      if (c.user !== undefined || c.secret !== undefined) bad("sqlite: connection.user and secret do not apply");
    } else {
      if (!c.host) bad("connection.host is required");
      else if (fresh && fresh.prior?.databases.get(name)?.host !== c.host) {
        const problem = hostProblem(engine, c.host);
        if (problem) bad(problem);
      }
      if (!c.database || !/^[A-Za-z0-9_$-]+$/.test(c.database)) bad("connection.database is required (letters, digits, _ $ -)");
      if (c.path !== undefined) bad("connection.path is for sqlite");
      const secret = (where: string, name: string | undefined) => {
        if (name !== undefined && !secrets.has(name)) bad(`${where}: unknown secret '${name}' (define it in secrets.yaml)`);
      };
      if (mode === "proxy") {
        // Nothing is provisioned: every role needs a login to run as, its own or the connection's.
        if (c.admin_user !== undefined || c.admin_secret !== undefined) bad("proxy mode provisions nothing: use connection.user and connection.secret (or a role's user and secret), not admin_user");
        if ((c.user === undefined) !== (c.secret === undefined)) bad("connection.user and connection.secret go together");
        for (const [r, role] of Object.entries(f.roles)) {
          if ((role.user === undefined) !== (role.secret === undefined)) bad(`roles.${r}: user and secret go together`);
          if (!role.user && !c.user) bad(`roles.${r}: proxy mode needs a login: give the role a user and secret, or set connection.user and connection.secret`);
          if (role.tables) bad(`roles.${r}: proxy mode cannot narrow a role to tables (one login serves every member): grant that login only those tables`);
        }
        if (f.mask) bad("proxy mode cannot enforce hidden fields (members share a login): use provision or auto, or give the role a login that cannot read those columns");
      } else {
        if (!c.admin_user) bad("connection.admin_user is required: the user Mue provisions with");
        if (!c.admin_secret) bad("connection.admin_secret is required: the secrets.yaml entry holding the admin password");
        if (c.user !== undefined || c.secret !== undefined) bad(`connection.user and connection.secret are for proxy mode (${mode} proxies with admin_user, or a role's own user)`);
        for (const [r, role] of Object.entries(f.roles)) {
          if (mode === "provision" && (role.user || role.secret)) bad(`roles.${r}: a role's user and secret are for proxy and auto modes`);
          if ((role.user === undefined) !== (role.secret === undefined)) bad(`roles.${r}: user and secret go together`);
        }
      }
      secret("connection.admin_secret", c.admin_secret);
      secret("connection.secret", c.secret);
      for (const [r, role] of Object.entries(f.roles)) secret(`roles.${r}.secret`, role.secret);
      if (c.user_host !== undefined && engine !== "mysql") bad("connection.user_host is for mysql");
      if (c.user_host !== undefined && !/^[A-Za-z0-9.%_:-]+$/.test(c.user_host)) bad("connection.user_host: a host or pattern like % or 10.0.%");
    }
    const prefix = f.prefix ?? "mue_";
    if (!IDENT.test(prefix) || prefix.length > 12) bad(`prefix '${prefix}': lower-case letters, digits and _, at most 12`);
    const defaultSchema = engine === "postgres" ? "public" : engine === "mysql" ? (c.database ?? "") : "main";
    const roles: DbRole[] = [];
    if (!Object.keys(f.roles).length) bad("roles: at least one role");
    for (const [r, role] of Object.entries(f.roles)) {
      if (!IDENT.test(r) || r.length > 24) bad(`role '${r}': lower-case letters, digits and _, at most 24`);
      principals(`roles.${r}.members`, role.members);
      const tables = role.tables?.map((t) => {
        const parts = t.split(".");
        if (parts.length > 2 || parts.some((p) => !/^[A-Za-z0-9_$]+$/.test(p))) bad(`roles.${r}.tables: '${t}' is table or schema.table`);
        return parts.length === 2 ? { schema: parts[0]!, table: parts[1]! } : { schema: role.schemas?.[0] ?? defaultSchema, table: parts[0]! };
      }) ?? null;
      for (const s of role.schemas ?? []) if (!/^[A-Za-z0-9_$]+$/.test(s)) bad(`roles.${r}.schemas: '${s}' is not a plain name`);
      const schemas = [...new Set([...(role.schemas ?? (tables ? [] : [defaultSchema])), ...(tables ?? []).map((t) => t.schema)])];
      if (!role.access && mode !== "proxy") bad(`roles.${r}.access is required (read, write or admin)`);
      roles.push({ name: r, access: role.access ?? "login", schemas, tables, members: [...role.members], login: role.user && role.secret ? { user: role.user, secret: role.secret } : null });
    }
    const columns = (f.mask?.columns ?? []).map((col) => {
      const parts = col.split(".");
      if (parts.length < 2 || parts.length > 3 || parts.some((p) => !/^[A-Za-z0-9_$]+$/.test(p))) bad(`mask.columns: '${col}' is table.column or schema.table.column`);
      return parts.length === 3 ? { schema: parts[0]!, table: parts[1]!, column: parts[2]! } : { schema: defaultSchema, table: parts[0] ?? "", column: parts[1] ?? "" };
    });
    principals("mask.reveal", f.mask?.reveal ?? []);
    principals("review", f.review ?? []);
    const timeout = f.limits?.statement_timeout ? duration(f.limits.statement_timeout) : 30_000;
    if (timeout === null || timeout < 100 || timeout > 600_000) bad("limits.statement_timeout: 100ms to 10m, like 30s");
    const maxRows = f.limits?.max_rows ?? 1000;
    if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 50_000) bad("limits.max_rows: 1 to 50000");
    out.set(name, {
      name, file, title: f.title ?? name, description: f.description ?? "", engine, mode,
      login: c.user && c.secret ? { user: c.user, secret: c.secret } : null,
      host: c.host ?? "", port: c.port ?? (engine === "mysql" ? 3306 : 5432), database: c.database ?? "", path: c.path ?? "",
      ssl: c.ssl ?? "prefer", adminUser: c.admin_user ?? "", adminSecret: c.admin_secret ?? "", userHost: c.user_host ?? "%",
      prefix, roles, mask: { columns, reveal: [...(f.mask?.reveal ?? [])] }, review: [...(f.review ?? [])],
      statementTimeoutMs: timeout ?? 30_000, maxRows,
    });
  }
  // Engine users and groups are server-wide: two files on one server must not manage the same names.
  const seen = new Map<string, string>();
  for (const db of out.values()) {
    if (db.engine === "sqlite" || db.mode === "proxy") continue;
    const key = `${db.engine}://${db.host}:${db.port}/${db.prefix}`;
    const other = seen.get(key);
    if (other) invalid.push({ path: db.file, message: `${other} manages the same server with prefix '${db.prefix}': give one of them its own prefix` });
    seen.set(key, db.file);
  }
  return out;
}

/** The engine name of a member's user: `<prefix><handle>`, dashes as underscores (mysql caps it at 32). */
export function dbUser(db: Database, handle: string): string {
  return `${db.prefix}${handle.replace(/-/g, "_")}`.slice(0, 32);
}

/** The engine group (postgres) a role becomes; `_reveal` holds the hidden columns of its tables. */
export function dbGroup(db: Database, role: string, reveal = false): string {
  return `${db.prefix}g_${role}${reveal ? "_reveal" : ""}`;
}

/** The roles a member holds (provisioning: its own engine user's), or an actor acts with (`role:` by its acting role). */
export function rolesOf(snap: Snapshot, db: Database, who: string | Actor): DbRole[] {
  return db.roles.filter((r) => matches(snap, who, r.members));
}

/** Whether hidden fields read as **** for this member or actor: everyone but `mask.reveal`, when the database hides any. */
export function maskedFor(snap: Snapshot, db: Database, who: string | Actor): boolean {
  return db.mask.columns.length > 0 && !matches(snap, who, db.mask.reveal);
}

/** The strongest access a member holds anywhere on the database, or null. */
export function accessOf(snap: Snapshot, db: Database, memberId: string): DbAccess | null {
  let best: DbAccess | null = null;
  for (const r of rolesOf(snap, db, memberId)) if (!best || ACCESS_RANK[r.access] > ACCESS_RANK[best]) best = r.access;
  return best;
}

/** Reviewers read the whole query log: installation admins and `review`. Never an untrusted claim. */
export function canReview(snap: Snapshot, actor: Actor, db: Database): boolean {
  if (actor.untrusted) return false;
  return adminActor(snap, actor) || matches(snap, actor, db.review);
}

/** Hidden columns of one table. */
export function maskedColumns(db: Database, schema: string, table: string): string[] {
  return db.mask.columns.filter((c) => c.schema === schema && c.table === table).map((c) => c.column);
}

/** The schema holding a schema's masked views: `<schema>__masked`. */
export const maskedSchema = (schema: string) => `${schema}__masked`;

/** read | write | ddl | other, by the statement's first keyword (for the log, never for enforcement). */
export function statementKind(sql: string): "read" | "write" | "ddl" | "other" {
  const word = sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/, "").split(/[\s(;]/, 1)[0]!.toLowerCase();
  if (["select", "with", "show", "explain", "describe", "desc", "values", "table", "pragma"].includes(word)) return "read";
  if (["insert", "update", "delete", "merge", "replace", "upsert", "copy"].includes(word)) return "write";
  if (["create", "alter", "drop", "truncate", "grant", "revoke", "comment", "rename", "vacuum", "reindex", "analyze"].includes(word)) return "ddl";
  return "other";
}
