// Provenance: Mue's source-map upload route and ingest-time symbolication pass (ADR 0018 "P3").
// The upload body is Mue's own (`{project, release, name, debug_id, min_sha256, map}`, one
// artifact per gzip JSON request); the map is the Source Map v3 format (ECMA-426); the Debug ID convention is the one
// Bun and rolldown write and the MIT `@sentry/core` reads (`debug_meta.images[]`); decoding is
// `src/telemetry/sourcemap.ts`'s own, checked against `@jridgewell/trace-mapping` (MIT) in the tests. No
// `sentry-cli`, Sentry server/Relay, Bugsink or PostHog `ee/` source was read (A12).
//
// Uploads come only through this authenticated route (authority like `telemetry release`): never the gate, never a
// public key. Everything an event names (debug IDs, file names) only proposes: lookups stay inside the event's own
// project, and the frames and context lines they produce are scrubbed here and shown only inside `fenceUntrusted`.
import type { Actor } from "../domain/access.ts";
import { newId } from "../domain/ids.ts";
import { invalid, Problem } from "../domain/problem.ts";
import type { TelemetryEvent } from "../telemetry/event.ts";
import { boundedInflate } from "../telemetry/inflate.ts";
import { defaultPolicy, type TelemetryPolicy } from "../telemetry/protocol.ts";
import { badText, withCutRules } from "../telemetry/normalize.ts";
import { scrubber, type Scrubber } from "../telemetry/scrub.ts";
import {
  debugIdsByFile, eventRefs, frameRef, lookedAt, MapCache, normalizeDebugId, parseMap, SOURCEMAP_LIMITS, symbolicate, validateMap, validName, sha256Hex, type FrameRef, type FramesSym, type ParsedMap, type SymStatus,
  type UploadProblem,
} from "../telemetry/sourcemap.ts";
import { activeFor } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { slidingWindow } from "./ratelimit.ts";
import { mayChangeUntrusted, mayPost, readableProject } from "./telemetry-issues.ts";

/** Uploads per (project, minute) on one node (plan "Edge limits"). */
export const UPLOADS_PER_MINUTE = 600;
/** How long blob reads may hold one ingest batch, all of them together: a map still unread then counts `error` (P3-62). */
export const BLOB_GET_MS = 3_000;
/** A cold parse slower than this writes one log line naming the map (P3-45). */
export const SLOW_PARSE_MS = 250;
/** Past this many bytes, a parsed map's leftovers are collected at once (`load`). */
const GC_MAP_BYTES = 1024 * 1024;
const uploads = slidingWindow(60_000);
/** A batch's frames hold the event loop about this long at a time: between two events, the server's other work runs. */
const YIELD_MS = 20;

/** The parsed-map cache of this process (one per `Ctx`: in a test, a second `Ctx` is another node). */
const caches = new WeakMap<Ctx, MapCache>();
export const mapCache = (ctx: Ctx): MapCache => caches.get(ctx) ?? (caches.set(ctx, new MapCache()), caches.get(ctx)!);
/** Cold loads in flight per process, by (project, debug ID, blob): concurrent batches naming one map load it once (P3-52). */
const flights = new WeakMap<Ctx, Map<string, Promise<ParsedMap | "error">>>();

const HOUR = "date_trunc('hour', now())";

/** One refusal counted in `ingest_drops` (category `sourcemap`, source `mue`): `telemetry drops` shows it. */
async function countRefusal(ctx: Ctx, projectId: string, reason: UploadProblem): Promise<void> {
  await ctx.tsql`
    insert into telemetry.ingest_drops (project_id, hour, category, reason, source, count) values (${projectId}, ${ctx.tsql.unsafe(HOUR)}, 'sourcemap', ${reason}, 'mue', 1)
    on conflict (project_id, hour, category, reason, source) do update set count = ingest_drops.count + 1`;
}

const STATUS: Record<UploadProblem, number> = {
  too_large: 413, bad_map: 422, bad_name: 422, bad_debug_id: 422, debug_id_mismatch: 422, debug_id_conflict: 409, release_cap: 422, storage_cap: 422, rate_limited: 429,
};

/** A refusal: counted, then thrown as the named problem. */
async function refuse(ctx: Ctx, projectId: string, problem: UploadProblem, title: string, extra: Record<string, unknown> = {}): Promise<never> {
  await countRefusal(ctx, projectId, problem);
  throw new Problem(STATUS[problem], problem, title, extra);
}

/** Who may upload or delete: installation admins and those who may post in the issues channel; never an untrusted claim. */
async function writableProject(ctx: Ctx, actor: Actor, slug: string) {
  const p = await readableProject(ctx, await activeFor(ctx, actor), actor, slug);
  mayPost(p.access, p.slug);
  await mayChangeUntrusted(ctx, actor, null, "upload or delete source maps");
  return p;
}

/**
 * `POST /v1/telemetry/projects/:slug/sourcemaps`: one artifact, a gzip JSON body read under the caps (8 MB on the wire,
 * 16 MB inflated). Authority first (a caller who may not post learns nothing and nothing is counted), then the rate,
 * the body, the map, the Debug ID, then the cap check and the row in one transaction on the project row. Identical
 * bytes are `same`: the blob is kept and the row becomes this deploy's (`sameRow`); every refusal is counted.
 */
export async function uploadSourcemap(ctx: Ctx, actor: Actor, slug: string, body: ReadableStream<Uint8Array> | null, declared: string | undefined, encoding: string | undefined) {
  const p = await writableProject(ctx, actor, slug);
  const snap = await activeFor(ctx, actor);
  const pol = snap.telemetry.get(p.slug)?.sourcemaps ?? defaultPolicy(p.slug).sourcemaps;
  if (uploads.record(p.id) > UPLOADS_PER_MINUTE) await refuse(ctx, p.id, "rate_limited", `at most ${UPLOADS_PER_MINUTE} uploads a minute per project`, { retry_after: 60 });
  if (Number(declared ?? 0) > SOURCEMAP_LIMITS.gzipBytes) {
    await body?.cancel().catch(() => {});
    await refuse(ctx, p.id, "too_large", `an upload is at most ${SOURCEMAP_LIMITS.gzipBytes} bytes gzipped`);
  }
  // The inflate bomb guard (P2): at most 8 MB read, at most 16 MB (+ the fields' few bytes) inflated.
  const inflated = body
    ? await boundedInflate(body, encoding === "gzip" ? ["gzip"] : [], SOURCEMAP_LIMITS.mapBytes + 64 * 1024, SOURCEMAP_LIMITS.gzipBytes)
    : { bytes: new Uint8Array() };
  if ("error" in inflated) await refuse(ctx, p.id, inflated.error === "too_large" ? "too_large" : "bad_map", inflated.error === "too_large" ? `an upload is at most ${SOURCEMAP_LIMITS.gzipBytes} bytes gzipped and ${SOURCEMAP_LIMITS.mapBytes} inflated` : "the body is not gzip");
  let b: Record<string, unknown>;
  try {
    const v = JSON.parse(new TextDecoder().decode((inflated as { bytes: Uint8Array }).bytes)) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    b = v as Record<string, unknown>;
  } catch {
    return refuse(ctx, p.id, "bad_map", "the body is a gzip JSON object {release, name, debug_id, min_sha256, map}");
  }
  const release = typeof b["release"] === "string" ? b["release"].trim() : "";
  if (!release || release.length > 200) throw invalid("missing_field", "release is required (at most 200 characters)", { missing: ["release"] });
  if (b["project"] !== undefined && b["project"] !== p.slug) throw invalid("bad_field", `the body names project ${String(b["project"]).slice(0, 64)}, the route ${p.slug}`);
  const name = b["name"];
  if (!validName(name)) return refuse(ctx, p.id, "bad_name", "name is the minified file's path relative to the build directory: letters, digits, ._~/@+- only, no '..', at most 300 characters");
  const debugId = normalizeDebugId(b["debug_id"]);
  if (!debugId) return refuse(ctx, p.id, "bad_debug_id", "debug_id is a UUID or 32 hex characters");
  const minSha = typeof b["min_sha256"] === "string" && /^[0-9a-f]{64}$/.test(b["min_sha256"]) ? b["min_sha256"] : null;
  if (!minSha) throw invalid("bad_field", "min_sha256 is the minified file's SHA-256 (64 hex)");
  const text = b["map"];
  if (typeof text !== "string") return refuse(ctx, p.id, "bad_map", "map is the map file's text");
  const v = validateMap(text);
  if (!v.ok) return refuse(ctx, p.id, v.problem, v.detail);
  if (v.debugId && v.debugId !== debugId) return refuse(ctx, p.id, "debug_id_mismatch", `the map's debugId ${v.debugId} is not the file's ${debugId}`);
  const bytes = new TextEncoder().encode(text);
  const mapSha = await sha256Hex(bytes);
  const answer = (status: "stored" | "same") => ({ project: p.slug, release, name, debug_id: debugId, bytes: bytes.byteLength, status });
  /** The live row's blob key once `sameRow` found these bytes stored. */
  let sameKey = "";
  /** The answer for a `same` row: its blob is checked, never read (P4-7), and a lost one is written again from these identical bytes (P3-53). */
  const same = async () => {
    if (!(await ctx.files.exists(sameKey).catch(() => false))) await ctx.files.put(sameKey, bytes, "application/json");
    return answer("same");
  };

  type Existing = { min_sha256: string; map_sha256: string; retired_at: Date | null; release: string; file_key: string };
  /** The release's caps, then the project's whole store (the blobs share the host's disk). */
  const capCheck = async (q: typeof ctx.tsql): Promise<"release_cap" | "storage_cap" | null> => {
    const [cap] = await q<{ n: number; bytes: string; total: string }[]>`
      select count(*) filter (where release = ${release})::int as n, coalesce(sum(map_bytes) filter (where release = ${release}), 0)::text as bytes,
             coalesce(sum(map_bytes), 0)::text as total
      from telemetry.sourcemaps where project_id = ${p.id} and retired_at is null`;
    if (cap!.n + 1 > pol.max_artifacts || Number(cap!.bytes) + bytes.byteLength > pol.max_release_bytes) return "release_cap";
    return Number(cap!.total) + bytes.byteLength > pol.max_total_bytes ? "storage_cap" : null;
  };
  /** The Debug ID's row, locked, after the project's: concurrent uploads to one project queue here, so two cannot both pass a cap. */
  const lockRow = async (t: typeof ctx.tsql): Promise<Existing | undefined> => {
    await t`select 1 from telemetry.projects where id = ${p.id} for no key update`;
    const [ex] = await t<Existing[]>`
      select min_sha256, map_sha256, retired_at, release, file_key from telemetry.sourcemaps where project_id = ${p.id} and debug_id = ${debugId}::uuid for update`;
    return ex;
  };
  /**
   * A live, locked row uploaded again. Identical bytes are a deploy of this map: the row takes this upload's release and
   * name, and `uploaded_at` restarts the retention clock. A move into another release is under that release's caps.
   */
  const sameRow = async (t: typeof ctx.tsql, ex: Existing): Promise<"same" | "debug_id_conflict" | "release_cap"> => {
    if (ex.min_sha256 !== minSha || ex.map_sha256 !== mapSha) return "debug_id_conflict";
    // The project's total does not change, so `storage_cap` never refuses a move.
    if (ex.release !== release && (await capCheck(t)) === "release_cap") return "release_cap";
    await t`update telemetry.sourcemaps set release = ${release}, name = ${name}, uploaded_at = now() where project_id = ${p.id} and debug_id = ${debugId}::uuid`;
    sameKey = ex.file_key;
    return "same";
  };
  const capped = {
    release_cap: `at most ${pol.max_artifacts} artifacts and ${pol.max_release_bytes} map bytes per release (sourcemaps.max_artifacts, sourcemaps.max_release_bytes)`,
    storage_cap: `at most ${pol.max_total_bytes} map bytes stored for ${p.slug} (sourcemaps.max_total_bytes): delete old releases' maps with \`mue telemetry sourcemaps delete --project ${p.slug} --release <v>\``,
  };
  const conflict = `debug ID ${debugId} is already stored for ${p.slug} with other bytes (the first upload wins)`;
  const [pre] = await ctx.tsql<Existing[]>`
    select min_sha256, map_sha256, retired_at, release, file_key from telemetry.sourcemaps where project_id = ${p.id} and debug_id = ${debugId}::uuid`;
  if (pre && !pre.retired_at) {
    // Null when the row was retired or deleted since that read: then this is a first upload, stored below.
    const again = await tx(ctx.tsql, async (t) => {
      const ex = await lockRow(t as never);
      return ex && !ex.retired_at ? sameRow(t as never, ex) : null;
    });
    if (again === "same") return same();
    if (again) return refuse(ctx, p.id, again, again === "debug_id_conflict" ? conflict : capped[again]);
  }
  // A cheap refusal before the blob is written; the locked re-check below decides.
  const early = await capCheck(ctx.tsql);
  if (early) return refuse(ctx, p.id, early, capped[early]);
  // The blob first, under a fresh key; the row commits after it, and a refused or failed row deletes it. A crash in
  // between leaves an orphan blob under a key no row names: bytes only, never a wrong frame (`FileStore` has no list).
  const key = newId("fl");
  await ctx.files.put(key, bytes, "application/json");
  let outcome: "stored" | "same" | "debug_id_conflict" | keyof typeof capped;
  try {
    outcome = await tx(ctx.tsql, async (t): Promise<typeof outcome> => {
      const ex = await lockRow(t as never);
      if (ex && !ex.retired_at) return sameRow(t as never, ex);
      const over = await capCheck(t as never);
      if (over) return over;
      // A retired row (retention, `delete`) is the only record of a blob not deleted yet: it steps aside under a random
      // debug ID, still retired, so the hourly job deletes that blob. Lookups never see a retired row.
      if (ex) await t`update telemetry.sourcemaps set debug_id = gen_random_uuid() where project_id = ${p.id} and debug_id = ${debugId}::uuid`;
      await t`
        insert into telemetry.sourcemaps (project_id, debug_id, release, name, map_bytes, min_sha256, map_sha256, file_key, uploaded_by)
        values (${p.id}, ${debugId}::uuid, ${release}, ${name}, ${bytes.byteLength}, ${minSha}, ${mapSha}, ${key}, ${actor.memberId || null})`;
      return "stored";
    });
  } catch (e) {
    await ctx.files.delete(key).catch(() => {});
    throw e;
  }
  if (outcome !== "stored") {
    await ctx.files.delete(key).catch(() => {});
    if (outcome === "same") return same();
    return refuse(ctx, p.id, outcome, outcome === "debug_id_conflict" ? conflict : capped[outcome]);
  }
  return answer("stored");
}

/** `GET …/sourcemaps`: artifacts (newest first, at most 500), totals of the 50 releases uploaded last (`more_releases`: how many others have maps), and the last 24 h's unresolved builds. */
export async function listSourcemaps(ctx: Ctx, actor: Actor, slug: string, release?: string) {
  const p = await readableProject(ctx, await activeFor(ctx, actor), actor, slug);
  const rel = release?.trim() || null;
  const artifacts = await ctx.tsql<{ release: string; name: string; debug_id: string; map_bytes: number; uploaded_at: Date; last_used_at: Date | null }[]>`
    select release, name, debug_id::text, map_bytes, uploaded_at, last_used_at from telemetry.sourcemaps
    where project_id = ${p.id} and retired_at is null and (${rel}::text is null or release = ${rel}) order by uploaded_at desc, name limit 500`;
  const releases = await ctx.tsql<{ release: string; artifacts: number; bytes: string; total: number }[]>`
    select release, count(*)::int as artifacts, sum(map_bytes)::text as bytes, (count(*) over ())::int as total from telemetry.sourcemaps where project_id = ${p.id} and retired_at is null
    group by release order by max(uploaded_at) desc, release limit 50`;
  const drops = await ctx.tsql<{ category: string; reason: string; count: string }[]>`
    select category, reason, sum(count)::text as count from telemetry.ingest_drops
    where project_id = ${p.id} and category in ('symbolicate', 'sourcemap') and hour >= now() - interval '24 hours' group by 1, 2 order by 1, 2`;
  return {
    project: p.slug, artifacts, releases: releases.map(({ total: _, ...r }) => ({ ...r, bytes: Number(r.bytes) })),
    more_releases: (releases[0]?.total ?? 0) - releases.length,
    last_24h: Object.fromEntries(drops.map((d) => [`${d.category}.${d.reason}`, Number(d.count)])),
  };
}

/** Retired rows' blobs deleted, then the rows (only those still naming that blob: a re-upload moves a retired row to another debug ID). */
async function purgeRetired(ctx: Ctx, projectId: string | null, limit = 1000): Promise<number> {
  const rows = await ctx.tsql<{ project_id: string; debug_id: string; file_key: string }[]>`
    select project_id, debug_id::text, file_key from telemetry.sourcemaps where retired_at is not null and (${projectId}::text is null or project_id = ${projectId}) limit ${limit}`;
  let done = 0;
  for (const r of rows) {
    try {
      await ctx.files.delete(r.file_key);
    } catch (e) {
      console.error(`telemetry sourcemaps: blob ${r.file_key} not deleted (retried next hour):`, e instanceof Error ? e.message : e);
      continue;
    }
    const d = await ctx.tsql`delete from telemetry.sourcemaps where project_id = ${r.project_id} and debug_id = ${r.debug_id}::uuid and file_key = ${r.file_key} and retired_at is not null returning 1`;
    done += d.length;
  }
  return done;
}

/** `POST …/sourcemaps/delete`: a release's artifacts retired, then their blobs and rows deleted. */
export async function deleteSourcemaps(ctx: Ctx, actor: Actor, slug: string, body: Record<string, unknown>) {
  const p = await writableProject(ctx, actor, slug);
  const release = typeof body["release"] === "string" ? body["release"].trim() : "";
  if (!release) throw invalid("missing_field", "release is required", { missing: ["release"] });
  const retired = await ctx.tsql`update telemetry.sourcemaps set retired_at = now() where project_id = ${p.id} and release = ${release} and retired_at is null returning 1`;
  const deleted = await purgeRetired(ctx, p.id);
  return { project: p.slug, release, retired: retired.length, deleted };
}

/**
 * The hourly retention job on the telemetry leader: artifacts neither used nor re-uploaded (`same`) for their project's
 * `sourcemaps.retention_days` retired, then retired blobs and rows deleted. A blob delete that fails leaves its row retired: the next hour retries.
 */
export async function sourcemapRetention(ctx: Ctx, policies: Map<string, TelemetryPolicy>): Promise<number> {
  const projects = await ctx.tsql<{ id: string; slug: string }[]>`select id, slug from telemetry.projects`;
  const ids = projects.map((p) => p.id);
  const days = projects.map((p) => policies.get(p.slug)?.sourcemaps.retention_days ?? 90);
  if (ids.length) {
    await ctx.tsql`
      update telemetry.sourcemaps s set retired_at = now() from unnest(${ids}::text[], ${days}::int[]) as r(project_id, days)
      where s.project_id = r.project_id and s.retired_at is null and greatest(s.last_used_at, s.uploaded_at) < now() - make_interval(days => r.days)`;
  }
  return purgeRetired(ctx, null);
}

/**
 * Every minute on each process (never on the ingest path): the artifacts its cache used since the last call get
 * `last_used_at`, which retention reads.
 */
export async function stampMapsUsed(ctx: Ctx): Promise<number> {
  const used = mapCache(ctx).takeUsed();
  if (!used.length) return 0;
  const r = await ctx.tsql`
    update telemetry.sourcemaps s set last_used_at = now() from unnest(${used.map((u) => u.project)}::text[], ${used.map((u) => u.debugId)}::uuid[]) as u(project_id, debug_id)
    where s.project_id = u.project_id and s.debug_id = u.debug_id and s.retired_at is null`;
  return r.count;
}

// ---- ingest: the symbolication pass (plan "Concurrency": before the fingerprint, outside any transaction) -----------------

interface Artifact { project_id: string; debug_id: string; name: string; release: string; file_key: string; map_bytes: number; uploaded_at: Date }

export interface SymResult {
  frames: FramesSym | null;
  status: SymStatus | null;
}

/** Every string a map produced, through the project's scrubber (S3: context lines can hold a secret). */
function scrubFrames(frames: FramesSym, s: Scrubber): FramesSym {
  return frames.map((x) => ({
    frames: x.frames.map((f) => {
      if (!f.mapped) return f;
      const out = { ...f, filename: s.text(f.filename) };
      if (f.function !== undefined) out.function = s.text(f.function);
      if (f.raw !== undefined) out.raw = s.text(f.raw);
      if (f.context_line !== undefined) {
        // The window's lines together (P3-50): a project's pattern may span them. (`symbolicate` took private keys out.)
        const pre = f.pre_context ?? [];
        const post = f.post_context ?? [];
        const w = s.lines([...pre, f.context_line, ...post]);
        Object.assign(out, { pre_context: w.slice(0, pre.length), context_line: w[pre.length]!, post_context: w.slice(pre.length + 1) });
      }
      return out;
    }),
  }));
}

/** A string in the frames Postgres would refuse in jsonb (NUL, lone surrogate): `symbolicate` cuts every one, so none. */
function unstorable(frames: FramesSym): boolean {
  const bad = (v: string | undefined) => v !== undefined && badText(v);
  return frames.some((x) => x.frames.some((f) => bad(f.filename) || bad(f.function) || bad(f.raw) || bad(f.context_line) || !!f.pre_context?.some(bad) || !!f.post_context?.some(bad)));
}

/** A blob read bounded by what is left of the batch's `BLOB_GET_MS`: past it, the map counts `error`. */
async function getBlob(ctx: Ctx, key: string, ms: number): Promise<Uint8Array | null> {
  if (ms <= 0) throw new Error(`blob ${key} not read: the batch's ${BLOB_GET_MS} ms for blob reads is spent`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([ctx.files.get(key), new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`blob ${key} not read within ${ms} ms`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The batch's events symbolicated: one read by debug ID and one by name for the whole batch (at most
 * `lookupsPerBatch` distinct keys per project, so one project's names never spend another's; the rest resolve as
 * `budget`; at most `rowsPerName` rows per name), blobs fetched (all within one `blobMs` per batch) and parsed on a
 * cache miss within each project's cold budget (a parse over `slowParseMs` logs one line), frames mapped, new strings
 * scrubbed. Never throws: a failure is the event's `error` status.
 */
export async function symbolicateBatch(ctx: Ctx, items: { projectId: string; pol: TelemetryPolicy; e: TelemetryEvent }[], blobMs: number = BLOB_GET_MS, slowParseMs: number = SLOW_PARSE_MS): Promise<SymResult[]> {
  const none = { debugIds: [] as string[], names: [] as string[] };
  let refs = items.map((it) => eventRefs(it.e));
  // Only a project that has uploaded maps symbolicates (and counts `no_map`): elsewhere script frames are left as sent.
  const asking = [...new Set(items.filter((_, i) => refs[i]!.debugIds.length || refs[i]!.names.length).map((it) => it.projectId))];
  if (!asking.length) return items.map(() => ({ frames: null, status: null }));
  let withMaps: Set<string>;
  try {
    withMaps = new Set((await ctx.tsql<{ p: string }[]>`
      select p from unnest(${asking}::text[]) as p where exists (select 1 from telemetry.sourcemaps s where s.project_id = p and s.retired_at is null)`).map((r) => r.p));
  } catch (e) {
    console.error("telemetry symbolicate lookup:", e instanceof Error ? e.message : e);
    return items.map((it, i) => (refs[i]!.debugIds.length || refs[i]!.names.length ? symbolicate(it.e, () => "error") : { frames: null, status: null }));
  }
  refs = refs.map((r, i) => (withMaps.has(items[i]!.projectId) ? r : none));
  const wantIds = new Map<string, { project: string; id: string }>();
  const wantNames = new Map<string, { project: string; name: string }>();
  /** Keys past their project's `lookupsPerBatch`, not looked up: their frames are `budget`, not `no_map`. */
  const skipped = new Set<string>();
  const lookups = new Map<string, number>();
  const want = <T extends { project: string }>(m: Map<string, T>, k: string, v: T) => {
    if (m.has(k) || skipped.has(k)) return;
    const n = lookups.get(v.project) ?? 0;
    if (n < SOURCEMAP_LIMITS.lookupsPerBatch) {
      m.set(k, v);
      lookups.set(v.project, n + 1);
    } else skipped.add(k);
  };
  for (const [i, r] of refs.entries()) {
    const project = items[i]!.projectId;
    for (const id of r.debugIds) want(wantIds, `${project}\n${id}`, { project, id });
    for (const name of r.names) want(wantNames, `${project}\n${name}`, { project, name });
  }
  if (!wantIds.size && !wantNames.size) return items.map((it, i) => (refs[i]!.debugIds.length || refs[i]!.names.length ? symbolicate(it.e, () => "budget") : { frames: null, status: null }));
  let byId = new Map<string, Artifact>();
  const byName = new Map<string, Artifact[]>();
  try {
    const ids = [...wantIds.values()];
    if (ids.length) {
      byId = new Map((await ctx.tsql<Artifact[]>`
        select s.project_id, s.debug_id::text, s.name, s.release, s.file_key, s.map_bytes, s.uploaded_at from telemetry.sourcemaps s
        join unnest(${ids.map((x) => x.project)}::text[], ${ids.map((x) => x.id)}::uuid[]) as w(p, d) on s.project_id = w.p and s.debug_id = w.d
        where s.retired_at is null`).map((a) => [`${a.project_id}\n${a.debug_id}`, a]));
    }
    const names = [...wantNames.values()];
    if (names.length) {
      for (const a of await ctx.tsql<Artifact[]>`
        select s.project_id, s.debug_id::text, s.name, s.release, s.file_key, s.map_bytes, s.uploaded_at
        from unnest(${names.map((x) => x.project)}::text[], ${names.map((x) => x.name)}::text[]) as w(p, n)
        cross join lateral (select * from telemetry.sourcemaps s where s.project_id = w.p and s.name = w.n and s.retired_at is null
          order by s.uploaded_at desc limit ${SOURCEMAP_LIMITS.rowsPerName}) s order by s.uploaded_at desc`) {
        const k = `${a.project_id}\n${a.name}`;
        (byName.get(k) ?? byName.set(k, []).get(k)!).push(a);
      }
    }
  } catch (e) {
    console.error("telemetry symbolicate lookup:", e instanceof Error ? e.message : e);
    return items.map((it) => symbolicate(it.e, () => "error"));
  }
  const cache = mapCache(ctx);
  /** One deadline for every blob read of this batch (P3-62), set at the first read. */
  let blobDeadline = 0;
  /** Maps loaded in this batch (and failures), so one blob is fetched and parsed once per batch. */
  const loaded = new Map<string, ParsedMap | "budget" | "error">();
  const load = async (a: Artifact, pol: TelemetryPolicy): Promise<ParsedMap | "budget" | "error"> => {
    const k = `${a.project_id}\n${a.debug_id}`;
    const warm = cache.get(a.project_id, a.debug_id);
    // A warm map parsed from another blob is a deleted map's: the row was revived with new bytes (P3-35). `put` drops it.
    const hit = loaded.get(k) ?? (warm?.fileKey === a.file_key ? warm : undefined);
    if (hit) return hit;
    // Another batch already loading this map: wait on its load, which spends no cold budget of this batch's.
    const inflight = flights.get(ctx) ?? flights.set(ctx, new Map()).get(ctx)!;
    const fk = `${k}\n${a.file_key}`;
    const pending = inflight.get(fk);
    if (!pending && !cache.admit(a.project_id, pol.sourcemaps.cold_parses_per_minute)) {
      loaded.set(k, "budget");
      return "budget";
    }
    blobDeadline ||= performance.now() + blobMs;
    const flight = pending ?? (async (): Promise<ParsedMap | "error"> => {
      try {
        const bytes = await getBlob(ctx, a.file_key, blobDeadline - performance.now());
        if (!bytes) throw new Error(`blob ${a.file_key} missing`);
        const t = performance.now();
        const map = parseMap(new TextDecoder().decode(bytes), a.debug_id, a.file_key);
        const ms = performance.now() - t;
        if (ms > slowParseMs) console.warn(`telemetry symbolicate: cold parse of ${a.debug_id} (${bytes.byteLength} bytes) took ${Math.round(ms)} ms`);
        cache.put(a.project_id, map);
        // The blob, its text and the encoded mappings, ~3 bytes per byte of map, are garbage once it is parsed. Left to the
        // engine, a minute's cold parses pile up as resident memory before it collects (P4-14: +135 MB against +83).
        // After this turn, so the server's other work goes first. Its cost grows with the live heap:
        // 16 ms at 40 MB, 50 ms at 198 MB.
        if (bytes.byteLength > GC_MAP_BYTES) setImmediate(() => Bun.gc(true));
        return map;
      } catch (e) {
        console.error("telemetry symbolicate load:", e instanceof Error ? e.message : e);
        return "error";
      } finally {
        inflight.delete(fk);
      }
    })();
    if (!pending) inflight.set(fk, flight);
    const out = await flight;
    loaded.set(k, out);
    return out;
  };
  /**
   * The artifact a frame proposes, inside the event's project only: its debug ID, else the longest stored name among its
   * candidates (the one name rule, `nameCandidates`). Within that name, the row of the event's release, else the only
   * row stored under it, else `no_map`. `budget` when the key was past `lookupsPerBatch`.
   */
  const pick = (project: string, release: string | null, ref: FrameRef): Artifact | "budget" | null => {
    if (ref.debugId) {
      const k = `${project}\n${ref.debugId}`;
      return skipped.has(k) ? "budget" : (byId.get(k) ?? null);
    }
    let over = false;
    for (const n of ref.names) {
      const k = `${project}\n${n}`;
      if (skipped.has(k)) over = true;
      const rows = byName.get(k);
      if (rows?.length) return rows.find((r) => r.release === release) ?? (rows.length === 1 ? rows[0]! : null);
    }
    return over ? "budget" : null;
  };
  /** One scrubber per project in the batch. */
  const scrubbers = new Map<string, Scrubber>();
  const scrubberOf = (projectId: string, pol: TelemetryPolicy) =>
    scrubbers.get(projectId) ?? scrubbers.set(projectId, scrubber({ keys: pol.scrub.keys, patterns: pol.scrub.patterns })).get(projectId)!;
  const out: SymResult[] = [];
  let since = performance.now();
  for (const [i, it] of items.entries()) {
    if (performance.now() - since > YIELD_MS) {
      await new Promise<void>((go) => void setImmediate(go));
      since = performance.now();
    }
    if (!refs[i]!.debugIds.length && !refs[i]!.names.length) {
      out.push({ frames: null, status: null });
      continue;
    }
    // Each frame's map, loaded before the synchronous pass.
    const need = new Map<string, Artifact>();
    const frameKey = (ref: FrameRef) => ref.debugId ?? ref.names.join("|");
    const refOf = new Map<string, Artifact | "budget" | null>();
    const fileIds = debugIdsByFile(it.e.debug_meta);
    for (const f of lookedAt(it.e)) {
      const ref = frameRef(f, fileIds);
      if (!ref || refOf.has(frameKey(ref))) continue;
      const a = pick(it.projectId, it.e.release, ref);
      refOf.set(frameKey(ref), a);
      if (a && a !== "budget") need.set(`${a.project_id}\n${a.debug_id}`, a);
    }
    const maps = new Map<string, ParsedMap | "budget" | "error">();
    for (const [k, a] of need) maps.set(k, await load(a, it.pol));
    let r: SymResult;
    try {
      // The project's rules at every cut of a map's string, as at Mue's other cuts (shape B, `withCutRules`): a project
      // token on a long source line, straddling the cut, leaves no prefix for `scrubFrames` to miss.
      r = withCutRules(scrubberOf(it.projectId, it.pol), () => symbolicate(it.e, (_f, ref) => {
        const a = refOf.get(frameKey(ref));
        if (!a || a === "budget") return a ?? "no_map";
        return maps.get(`${a.project_id}\n${a.debug_id}`) ?? "no_map";
      }, it.pol.sourcemaps.context_lines));
    } catch (e) {
      console.error("telemetry symbolicate:", e instanceof Error ? e.message : e);
      r = { frames: null, status: "error" };
    }
    const frames = r.frames && scrubFrames(r.frames, scrubberOf(it.projectId, it.pol));
    // jsonb refuses NUL and lone surrogates, and one refused row would fail the whole batch: never stored.
    out.push(frames && unstorable(frames) ? { frames: null, status: "error" } : { frames, status: r.status });
  }
  cache.settle();
  return out;
}
