// The server side of telemetry in tests: a registered gate signing real requests to the real app, events, policies.
import { createHash } from "node:crypto";
import type { Actor } from "../../src/domain/access.ts";
import { active, createDraft, mergeDraft } from "../../src/server/config.ts";
import type { buildApp } from "../../src/server/http.ts";
import * as telAdmin from "../../src/server/telemetry-admin.ts";
import type { TelemetryEvent } from "../../src/telemetry/event.ts";
import { GATE_CONFIG_PATH, GATE_HEADER, INGEST_PATH, type DropRow, type IngestAnswer, type IngestEvent } from "../../src/telemetry/protocol.ts";
import { signedHeaders } from "../../src/telemetry/sign.ts";
import type { TestEnv } from "../../src/testkit.ts";

export type App = ReturnType<typeof buildApp>;
export interface Gate { id: string; secret: string }

/** A gate for every project (tests make projects after their gate); scoped gates are tested on their own. */
export const newGate = async (env: TestEnv, admin: Actor, body: Record<string, unknown> = { all_projects: true }): Promise<Gate> => telAdmin.gateNew(env.ctx, admin, body);

/** Each project's first public key, by number: `item` sends with it, as a gate does (Mue checks it). */
const keys = new Map<number, string>();

/** A project made another way (the CLI): its key for `item`. */
export const rememberKey = (num: number, key: string): void => void keys.set(num, key);

/** `telemetry project-new`, remembering the project's key for `item`. */
export async function newProject(env: TestEnv, admin: Actor, body: Record<string, unknown>): Promise<Awaited<ReturnType<typeof telAdmin.projectNew>>> {
  const r = await telAdmin.projectNew(env.ctx, admin, body);
  keys.set(r.project.num, r.key.public_key);
  return r;
}

/** A batch signed as the gate signs it (`id` fixes the webhook-id, to replay it). */
export async function ingestRaw(app: App, gate: Gate, body: string, opts: { id?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const headers = { "content-type": "application/json", [GATE_HEADER]: gate.id, ...(await signedHeaders(gate.secret, body, opts.id ? { id: opts.id } : {})), ...opts.headers };
  return app.fetch(new Request(`http://test${INGEST_PATH}`, { method: "POST", headers, body }));
}

export async function ingest(app: App, gate: Gate, events: IngestEvent[], drops: DropRow[] = [], id?: string): Promise<IngestAnswer> {
  const res = await ingestRaw(app, gate, JSON.stringify({ events, drops }), id ? { id } : {});
  if (res.status !== 200) throw new Error(`ingest ${res.status}: ${await res.text()}`);
  return (await res.json()) as IngestAnswer;
}

export async function gateConfig(app: App, gate: Gate, etag?: string): Promise<Response> {
  return app.fetch(new Request(`http://test${GATE_CONFIG_PATH}`, { headers: { [GATE_HEADER]: gate.id, ...(await signedHeaders(gate.secret, "")), ...(etag ? { "if-none-match": etag } : {}) } }));
}

let seq = 0;
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");

/** An error event: `type` groups it (no frames: type + normalised value). */
export function event(o: { type?: string; value?: string; release?: string | null; environment?: string; user?: string; trace?: string; platform?: string } = {}): TelemetryEvent {
  seq++;
  return {
    event_id: hex(16), timestamp: Date.now() / 1000, platform: o.platform ?? "javascript", level: "error", release: o.release === undefined ? "v1" : o.release,
    environment: o.environment ?? "production",
    exception: { values: [{ type: o.type ?? "TypeError", value: o.value ?? `x is undefined (call ${seq})` }] },
    ...(o.user ? { user: { id: o.user } } : {}),
    ...(o.trace ? { contexts: { trace: { trace_id: o.trace, span_id: hex(8) } } } : {}),
  };
}

const hex32 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 32);

/**
 * An event as a gate forwards it: the project's key (from `newProject`), a hex grouping hint (the exception type's,
 * unless given) and the user hash a gate computes (here a plain SHA-256 of the user's id).
 */
export const item = (project: number, e: TelemetryEvent, hint = hex32(e.exception?.values[0]?.type ?? "msg")): IngestEvent => ({
  project, key: keys.get(project) ?? "k".repeat(32), wire: "envelope", fingerprint_hint: hint,
  ...(e.user?.id ? { user_hash: createHash("sha256").update(`user:${e.user.id}`).digest("hex") } : {}), event: e,
});

/** Merge configuration changes as `admin` (policies, channels, members). */
export async function apply(env: TestEnv, admin: Actor, files: Record<string, string | null>): Promise<void> {
  const d = await createDraft(env.ctx, admin.memberId, files, "telemetry test");
  await mergeDraft(env.ctx, admin, d.id, d.version, d.diff_hash);
  env.snap = await active(env.ctx);
}

export const trace = () => hex(16);

/**
 * A stand-in for `pg_stat_statements` (the test cluster cannot preload the library): a table of the view's columns in
 * schema `digest_fake` (`statementRows(…, { schema: "digest_fake" })`), emptied with the stored snapshot. `set` writes a
 * statement's counters, as the view would show them now.
 */
export async function fakeStatements(env: TestEnv): Promise<{ schema: string; set: (queryid: number, calls: number, ms: number, query?: string) => Promise<void> }> {
  await env.sql`create schema if not exists digest_fake`;
  await env.sql`create table if not exists digest_fake.pg_stat_statements (dbid oid, queryid bigint, query text, calls bigint, total_exec_time float8)`;
  await env.sql`truncate digest_fake.pg_stat_statements`;
  await env.tsql`truncate db_statements`;
  return {
    schema: "digest_fake",
    set: async (queryid, calls, ms, query = `select ${queryid}`) => {
      await env.sql`delete from digest_fake.pg_stat_statements where queryid = ${queryid}`;
      await env.sql`insert into digest_fake.pg_stat_statements select oid, ${queryid}, ${query}, ${calls}, ${ms} from pg_database where datname = current_database()`;
    },
  };
}
