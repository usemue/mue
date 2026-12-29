// Telemetry P2 reads and verbs (ADR 0018 "P2", plan telemetry-p2 "Who may do what", step 8): analytics presets, flags,
// metrics and feedback. A project is judged by its issues channel as in P1 (`projectAccess`): readers read, posters
// change flags; installation admins do both. Every read runs on the telemetry pool.
import type { Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound } from "../domain/problem.ts";
import { evaluateAll, FlagError, MAX_FLAGS_PER_PROJECT, validateFlag, type FlagDef } from "../telemetry/flags.ts";
import { percentile } from "../telemetry/metrics.ts";
import { activeFor } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { policyOf } from "./telemetry-ingest.ts";
import { boundedRead, projectAccess, readableProject, sinceFilter, textFilter } from "./telemetry-issues.ts";
import { MUE_PROJECT, statementsReadable } from "./telemetry-self-metrics.ts";

const whole = (v: string | undefined, d: number, min: number, max: number, name: string): number => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  if (!/^\d+$/.test(v) || n < min || n > max) throw invalid(`bad_${name}`, `${name} is a whole number from ${min} to ${max}`);
  return n;
};

async function readable(ctx: Ctx, actor: Actor, slug: string | undefined) {
  if (!slug) throw invalid("missing_field", "project is required", { missing: ["project"] });
  const snap = await activeFor(ctx, actor);
  return { snap, p: await readableProject(ctx, snap, actor, slug) };
}

// ---- analytics (A8): preset queries on the rollups; the funnel on raw events ----------------------------------------

/** `mue analytics events`: event names by volume over `days` (default 7), from the hourly rollup. */
export async function analyticsEvents(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const days = whole(q["days"], 7, 1, 730, "days");
  const rows = await ctx.tsql<{ event: string; events: number; releases: number }[]>`
    select event, round(sum(events))::float8 as events, count(distinct release)::int as releases from telemetry.analytics_hourly
    where project_id = ${p.id} and hour >= now() - make_interval(days => ${days}) group by 1 order by 2 desc, 1 limit 100`;
  return { project: p.slug, days, events: rows };
}

/**
 * `mue analytics dau`: daily active actors over `days` (default 30), from the leader's per-(project, day, environment)
 * counts (`analytics_dau`, summed over environments) only. WAU is `analyticsWau`, asked for on its own (P4 C7): its
 * distinct count over the actors is the slow part, and the day counts never wait for it.
 */
export async function analyticsDau(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const days = whole(q["days"], 30, 1, 400, "days");
  const rows = await ctx.tsql<{ day: string; dau: number }[]>`
    select day::text as day, sum(actors)::int as dau from telemetry.analytics_dau
    where project_id = ${p.id} and day > (now() at time zone 'UTC')::date - ${days}::int group by 1 order by 1`;
  return { project: p.slug, days, dau: rows };
}

/** `mue analytics dau --wau`, the web's WAU fact: the last 7 days' distinct actors, from `analytics_actors_daily`. */
export async function analyticsWau(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const [w] = await ctx.tsql<{ wau: number }[]>`
    select count(distinct distinct_hash)::int as wau from telemetry.analytics_actors_daily where project_id = ${p.id} and day > (now() at time zone 'UTC')::date - 7`;
  return { project: p.slug, wau: w!.wau };
}

/**
 * `mue analytics adoption <event> --by release`: the event's volume by release over `days` (default 30), each with its
 * share, and the actors who first did the event on each release within those days (their earliest occurrence of it,
 * kept by the leader in `analytics_actors_first`).
 */
export async function analyticsAdoption(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const event = q["event"];
  if (!event) throw invalid("missing_field", "event is required", { missing: ["event"] });
  if ((q["by"] ?? "release") !== "release") throw invalid("bad_by", "adoption is by release");
  const days = whole(q["days"], 30, 1, 730, "days");
  const rows = await ctx.tsql<{ release: string; events: number }[]>`
    select release, round(sum(events))::float8 as events from telemetry.analytics_hourly
    where project_id = ${p.id} and event = ${event} and hour >= now() - make_interval(days => ${days}) group by 1 order by 2 desc, 1 limit 100`;
  const actors = await ctx.tsql<{ release: string; actors: number }[]>`
    select release, count(*)::int as actors from telemetry.analytics_actors_first
    where project_id = ${p.id} and event = ${event} and occurred_at >= now() - make_interval(days => ${days}) group by 1`;
  const total = rows.reduce((n, r) => n + r.events, 0);
  const byRelease = new Map(actors.map((a) => [a.release, a.actors]));
  return {
    project: p.slug, event, by: "release", days,
    releases: rows.map((r) => ({ release: r.release || "(none)", events: r.events, share: total ? Math.round((r.events / total) * 1000) / 1000 : 0, actors: byRelease.get(r.release) ?? 0 })),
  };
}

/**
 * `mue analytics funnel a,b,c`: actors who did each step after the previous one within `days` (default 7), from raw
 * events (actors are counted by their hashed id; an anonymous and an identified id are two actors: no person merging).
 */
export async function analyticsFunnel(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const steps = (q["steps"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (steps.length < 2 || steps.length > 5) throw invalid("bad_steps", "a funnel is 2 to 5 event names, comma-separated");
  const days = whole(q["days"], 7, 1, 90, "days");
  let prev = await ctx.tsql<{ h: string; t: Date }[]>`
    select distinct_hash as h, min(occurred_at) as t from telemetry.analytics_events
    where project_id = ${p.id} and event = ${steps[0]!} and received_at >= now() - make_interval(days => ${days}) and distinct_hash is not null group by 1`;
  const counts = [prev.length];
  for (const step of steps.slice(1)) {
    if (!prev.length) {
      counts.push(0);
      continue;
    }
    prev = await ctx.tsql<{ h: string; t: Date }[]>`
      select e.distinct_hash as h, min(e.occurred_at) as t from telemetry.analytics_events e
      join unnest(${prev.map((x) => x.h)}::text[], ${prev.map((x) => new Date(x.t).toISOString())}::text[]::timestamptz[]) as s(h, t) on s.h = e.distinct_hash
      where e.project_id = ${p.id} and e.event = ${step} and e.received_at >= now() - make_interval(days => ${days}) and e.occurred_at >= s.t group by 1`;
    counts.push(prev.length);
  }
  return { project: p.slug, days, steps: steps.map((event, i) => ({ event, actors: counts[i]!, of_first: counts[0] ? Math.round((counts[i]! / counts[0]) * 1000) / 1000 : 0 })) };
}

/** The most raw events one read answers. */
const MAX_EVENTS = 100;

/**
 * `mue analytics list`: raw events, newest received first (`limit` 50, at most 100), received since `since` (7 days
 * back by default), by event, release, environment, session, trace and actor (the hash of the app's own ID, as this
 * answers it). `more`: older ones match too. Names and `props` are the reporting app's text.
 */
export async function analyticsList(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const since = sinceFilter(q) ?? new Date(Date.now() - 7 * 86_400_000);
  const limit = whole(q["limit"], 50, 1, MAX_EVENTS, "limit");
  const trace = textFilter(q, "trace")?.toLowerCase() ?? null;
  if (trace && !/^[0-9a-f]{32}$/.test(trace)) throw invalid("bad_trace", "a trace ID is 32 hex characters");
  const who = textFilter(q, "actor")?.toLowerCase() ?? null;
  if (who && !/^[0-9a-f]{64}$/.test(who)) throw invalid("bad_actor", "an actor is the 64 hex characters of its hash, as this list shows it, never the app's own ID");
  const event = textFilter(q, "event"), release = textFilter(q, "release"), environment = textFilter(q, "environment"), session = textFilter(q, "session");
  const s = ctx.tsql;
  const rows = await boundedRead("add an event, or a later since", () => s<{ uuid: string; received_at: Date; occurred_at: Date; event: string; props: Record<string, unknown> }[]>`
    select uuid, received_at, occurred_at, event, release, environment, session_id, trace_id, distinct_hash as actor, flags, props from telemetry.analytics_events
    where project_id = ${p.id} and received_at >= ${since} ${event ? s`and event = ${event}` : s``} ${release ? s`and release = ${release}` : s``}
      ${environment ? s`and environment = ${environment}` : s``} ${session ? s`and session_id = ${session}` : s``} ${trace ? s`and trace_id = ${trace}` : s``} ${who ? s`and distinct_hash = ${who}` : s``}
    order by received_at desc, uuid desc limit ${limit + 1}`);
  return { project: p.slug, since, more: rows.length > limit, events: rows.slice(0, limit) };
}

const STEP = { minute: 60_000, hour: 3_600_000, day: 86_400_000 };
type Interval = keyof typeof STEP;
/** The most points of one series: a day of minutes, two months of hours. */
const MAX_POINTS = 1500;

const intervalOf = (v: string | undefined, allowed: [Interval, Interval], d: Interval): Interval => {
  if (v === undefined) return d;
  if (!allowed.includes(v as Interval)) throw invalid("bad_interval", `interval is ${allowed.join(" or ")}`);
  return v as Interval;
};

/**
 * The starts (ms, UTC) of the intervals the last `ms` touch: from the one the window starts in, which may begin before it,
 * to the current one. A window of too many is refused, never cut.
 */
function pointsOf(interval: Interval, ms: number): number[] {
  const now = Date.now();
  const first = Math.floor((now - ms) / STEP[interval]);
  const n = Math.floor(now / STEP[interval]) - first + 1;
  if (n > MAX_POINTS) throw invalid("too_many_points", `that window is ${n} points by the ${interval}, and a series has at most ${MAX_POINTS}: take a longer interval or a shorter window`);
  return Array.from({ length: n }, (_, i) => (first + i) * STEP[interval]);
}

/** Values a split series shows apart, the largest first; the rest are summed as one more, `other`. */
const SPLITS = 10;

/**
 * `mue analytics series <event>`: the event's count for each `interval` (`day` by default, or `hour`) of the last `days`
 * (default 7), by `received_at` in UTC, every point listed, the first from its interval's start; `by` splits it by release, environment or a property's value
 * (its first 200 characters). From the hourly rollup; a property is only on the raw events, so that split goes back as
 * far as the project keeps them. A series' `value` is null for the events without one, and for `other`.
 */
export async function analyticsSeries(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { snap, p } = await readable(ctx, actor, q["project"]);
  const event = textFilter(q, "event");
  if (!event) throw invalid("missing_field", "event is required", { missing: ["event"] });
  const interval = intervalOf(q["interval"], ["hour", "day"], "day");
  const by = textFilter(q, "by", 205);
  const prop = by?.startsWith("prop:") ? by.slice(5) : null;
  if (by && by !== "release" && by !== "environment" && !prop) throw invalid("bad_by", "by is release, environment or prop:<key>");
  const keep = prop ? policyOf(snap, p.slug).analytics.retention_days : 730;
  const days = whole(q["days"], Math.min(7, keep), 1, keep, "days");
  const at = pointsOf(interval, days * STEP.day);
  const from = new Date(at[0]!);
  const s = ctx.tsql;
  const counts = prop
    ? s`select date_trunc(${interval}, received_at, 'UTC') as at, left(props ->> ${prop}::text, 200) as v, count(*)::float8 as n from telemetry.analytics_events
        where project_id = ${p.id} and event = ${event} and received_at >= ${from} group by 1, 2`
    : s`select date_trunc(${interval}, hour, 'UTC') as at, ${by === "release" ? s`nullif(release, '')` : by ? s`nullif(environment, '')` : s`null::text`} as v, sum(events) as n from telemetry.analytics_hourly
        where project_id = ${p.id} and event = ${event} and hour >= ${from} group by 1, 2`;
  const rows = await boundedRead("take fewer days", () => s<{ k: number; at: Date; v: string | null; n: number }[]>`
    select least(k, ${SPLITS + 1})::int as k, at, min(v) filter (where k <= ${SPLITS}) as v, round(sum(n))::float8 as n from (
      select at, v, n, dense_rank() over (order by t desc, v) as k from (select at, v, n, sum(n) over (partition by v) as t from (${counts}) c) t) r
    group by 1, 2 order by 1, 2`);
  const series = [...new Set(rows.map((r) => r.k))].map((k) => {
    const rs = rows.filter((r) => r.k === k);
    const n = new Map(rs.map((r) => [r.at.getTime(), r.n]));
    const points = at.map((t) => ({ at: new Date(t), events: n.get(t) ?? 0 }));
    return { value: rs[0]!.v, ...(k > SPLITS ? { other: true } : {}), events: points.reduce((sum, x) => sum + x.events, 0), points };
  });
  return { project: p.slug, event, interval, days, by, series };
}

// ---- flags (A9) -------------------------------------------------------------------------------------------------------

interface FlagRow extends Omit<FlagDef, "guard" | "description"> {
  id: string;
  description: string;
  guard: { issue_events: number; window_minutes: number } | null;
  updated_by: string | null;
  updated_at: Date;
}

const flagCols = (r: FlagRow) => ({ ...r, rollout: Number(r.rollout) });
const mayChange = (snap: Snapshot, actor: Actor, slug: string) => {
  const a = projectAccess(snap, actor, slug);
  // An untrusted thread's claim changes only its own issue (telemetry-issues.ts): a flag reaches every user of the app.
  if (actor.untrusted) throw forbidden("an untrusted thread's claim does not change flags");
  if (!a.post) throw forbidden(a.channel ? `changing ${slug}'s flags takes posting in #${a.channel.path}` : `${slug} has no issues channel: only installation admins change its flags`);
};

/** `mue flags list`: the project's live flags, with their guard and last change. */
export async function flagsList(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const rows = await ctx.tsql<FlagRow[]>`
    select id, key, description, enabled, rollout, variants, targets, conditions, environments, payload, guard, version, updated_by, updated_at
    from telemetry.feature_flags where project_id = ${p.id} and archived_at is null order by key`;
  return { project: p.slug, flags: rows.map((r) => ({ ...flagCols(r), targets: r.targets.length })) };
}

/** The guard as stored: `{issue_events, window_minutes}`, both whole numbers ≥ 1, or null (`--guard none`). */
function guardOf(v: unknown): { issue_events: number; window_minutes: number } | null {
  if (v === null || v === undefined || v === "none") return null;
  const g = v as Record<string, unknown>;
  const n = Number(g?.["issue_events"]);
  const w = Number(g?.["window_minutes"]);
  if (!Number.isSafeInteger(n) || n < 1 || !Number.isSafeInteger(w) || w < 1 || w > 1440) throw invalid("bad_guard", "guard is {issue_events ≥ 1, window_minutes 1–1440}");
  return { issue_events: n, window_minutes: w };
}

const checked = (input: unknown): FlagDef => {
  try {
    return validateFlag(input);
  } catch (e) {
    if (e instanceof FlagError) throw invalid("bad_flag", e.message);
    throw e;
  }
};

/** `mue flags new <key>`: a flag (at most 200 a project), version 1, its change row written with it. */
export async function flagsNew(ctx: Ctx, actor: Actor, slug: string, body: Record<string, unknown>) {
  const { snap, p } = await readable(ctx, actor, slug);
  mayChange(snap, actor, p.slug);
  const def = checked({ ...body, version: 1 });
  const guard = guardOf(body["guard"]);
  const description = typeof body["description"] === "string" ? body["description"].slice(0, 500) : "";
  return tx(ctx.tsql, async (t) => {
    // The project row first: two concurrent `flags new` count the project's flags one after the other.
    await t`select 1 from telemetry.projects where id = ${p.id} for update`;
    const [n] = await t<{ n: number }[]>`select count(*)::int as n from telemetry.feature_flags where project_id = ${p.id} and archived_at is null`;
    if (n!.n >= MAX_FLAGS_PER_PROJECT) throw invalid("too_many_flags", `a project has at most ${MAX_FLAGS_PER_PROJECT} flags`);
    const [taken] = await t`select 1 from telemetry.feature_flags where project_id = ${p.id} and key = ${def.key}`;
    if (taken) throw conflict("flag_exists", `flag ${def.key} exists in ${p.slug}: change it with flags set`);
    const id = newId("ff");
    const [row] = await t<FlagRow[]>`
      insert into telemetry.feature_flags (id, project_id, key, description, enabled, rollout, variants, targets, conditions, environments, payload, guard, version, updated_by)
      values (${id}, ${p.id}, ${def.key}, ${description}, ${def.enabled}, ${def.rollout}, ${t.json(def.variants as never)}, ${t.json(def.targets as never)},
              ${t.json(def.conditions as never)}, ${t.json(def.environments as never)}, ${def.payload === undefined || def.payload === null ? null : t.json(def.payload as never)},
              ${guard ? t.json(guard as never) : null}, 1, ${actor.memberId})
      returning id, key, description, enabled, rollout, variants, targets, conditions, environments, payload, guard, version, updated_by, updated_at`;
    await t`insert into telemetry.feature_flag_changes (flag_id, version, actor, diff, reason)
            values (${id}, 1, ${actor.memberId}, ${t.json({ created: { ...def, guard } } as never)}, ${typeof body["reason"] === "string" ? body["reason"].slice(0, 500) : null})`;
    return { project: p.slug, flag: flagCols(row!) };
  });
}

const FIELDS = ["enabled", "rollout", "variants", "targets", "conditions", "environments", "payload", "description", "guard"] as const;

/** `mue flags set <key>`: the fields given replace the flag's; version + 1 and one change row with the diff, in one transaction. */
export async function flagsSet(ctx: Ctx, actor: Actor, slug: string, key: string, body: Record<string, unknown>) {
  const { snap, p } = await readable(ctx, actor, slug);
  mayChange(snap, actor, p.slug);
  return tx(ctx.tsql, async (t) => {
    // Flag row first (the guard's order: flag → transition → issue).
    const [cur] = await t<FlagRow[]>`
      select id, key, description, enabled, rollout, variants, targets, conditions, environments, payload, guard, version, updated_by, updated_at
      from telemetry.feature_flags where project_id = ${p.id} and key = ${key} and archived_at is null for update`;
    if (!cur) throw notFound("flag");
    const next: Record<string, unknown> = { ...flagCols(cur) };
    const diff: Record<string, [unknown, unknown]> = {};
    for (const f of FIELDS) {
      if (!(f in body)) continue;
      const v = f === "guard" ? guardOf(body[f]) : f === "description" ? String(body[f] ?? "").slice(0, 500) : body[f];
      if (JSON.stringify(v) !== JSON.stringify(next[f])) diff[f] = [next[f] ?? null, v ?? null];
      next[f] = v;
    }
    if (!Object.keys(diff).length) return { project: p.slug, flag: flagCols(cur), changed: false };
    const def = checked({ ...next, version: cur.version + 1 });
    const version = cur.version + 1;
    const guard = next["guard"] as FlagRow["guard"];
    const [row] = await t<FlagRow[]>`
      update telemetry.feature_flags set enabled = ${def.enabled}, rollout = ${def.rollout}, variants = ${t.json(def.variants as never)}, targets = ${t.json(def.targets as never)},
        conditions = ${t.json(def.conditions as never)}, environments = ${t.json(def.environments as never)},
        payload = ${def.payload === undefined || def.payload === null ? null : t.json(def.payload as never)}, description = ${String(next["description"] ?? "")},
        guard = ${guard ? t.json(guard as never) : null}, version = ${version}, updated_by = ${actor.memberId}, updated_at = now()
      where id = ${cur.id}
      returning id, key, description, enabled, rollout, variants, targets, conditions, environments, payload, guard, version, updated_by, updated_at`;
    await t`insert into telemetry.feature_flag_changes (flag_id, version, actor, diff, reason)
            values (${cur.id}, ${version}, ${actor.memberId}, ${t.json(diff as never)}, ${typeof body["reason"] === "string" ? body["reason"].slice(0, 500) : null})`;
    return { project: p.slug, flag: flagCols(row!), changed: true };
  });
}

/** `mue flags history <key>`: every change, newest first. The guard never changes a flag: it proposes on an issue. */
export async function flagsHistory(ctx: Ctx, actor: Actor, slug: string, key: string) {
  const { p } = await readable(ctx, actor, slug);
  const [f] = await ctx.tsql<{ id: string }[]>`select id from telemetry.feature_flags where project_id = ${p.id} and key = ${key}`;
  if (!f) throw notFound("flag");
  const changes = await ctx.tsql`select version, at, actor, diff, reason from telemetry.feature_flag_changes where flag_id = ${f.id} order by version desc limit 200`;
  return { project: p.slug, key, changes };
}

/** `mue flags eval --distinct-id <id>`: Mue's own evaluation of the project's flags (the same module the gate runs). */
export async function flagsEval(ctx: Ctx, actor: Actor, slug: string, body: Record<string, unknown>) {
  const { p } = await readable(ctx, actor, slug);
  const id = body["distinct_id"];
  if (typeof id !== "string" || !id || id.length > 200) throw invalid("missing_field", "distinct_id is required (at most 200 characters)", { missing: ["distinct_id"] });
  const props = body["person_properties"];
  if (props !== undefined && (typeof props !== "object" || props === null || Array.isArray(props))) throw invalid("bad_field", "person_properties is an object");
  const env = typeof body["environment"] === "string" ? body["environment"] : null;
  const rows = await ctx.tsql<FlagDef[]>`
    select key, enabled, rollout, variants, targets, conditions, environments, payload, version from telemetry.feature_flags where project_id = ${p.id} and archived_at is null order by key`;
  const only = typeof body["key"] === "string" ? body["key"] : null;
  const defs = rows.map((r) => ({ ...r, rollout: Number(r.rollout) })).filter((d) => !only || d.key === only);
  if (only && !defs.length) throw notFound("flag");
  const results = await evaluateAll(defs, { distinct_id: id, ...(props ? { person_properties: props as Record<string, unknown> } : {}), environment: env });
  return { project: p.slug, distinct_id: id, environment: env, flags: results };
}

// ---- metrics (A10) ----------------------------------------------------------------------------------------------------

const r1 = (n: number) => Math.round(n * 10) / 10;

/** `mue metrics routes`: RED by route and release over the last `minutes` (default 60): count, error rate, p50/p95/p99. */
export async function metricsRoutes(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const minutes = whole(q["minutes"], 60, 1, 14 * 1440, "minutes");
  const rows = await ctx.tsql<{ name: string; release: string; flag: string; n: number; e: number; mx: number; hist: number[] }[]>`
    with x as (
      select name, release, flag, count, errors, max, hist from telemetry.metrics_minute
      where project_id = ${p.id} and kind = 'route' and minute >= now() - make_interval(mins => ${minutes})),
    s as (select name, release, flag, sum(count)::float8 as n, sum(errors)::float8 as e, max(max)::float8 as mx from x group by 1, 2, 3),
    h as (
      select name, release, flag, array_agg(b order by i) as hist
      from (select name, release, flag, i, sum(v)::float8 as b from x, unnest(x.hist) with ordinality as u(v, i) group by 1, 2, 3, 4) y group by 1, 2, 3)
    select s.*, h.hist from s join h using (name, release, flag) order by s.n desc, s.name limit 200`;
  return {
    project: p.slug, minutes,
    routes: rows.map((r) => ({
      route: r.name, release: r.release, flag: r.flag, count: r.n, error_rate: r.n ? Math.round((r.e / r.n) * 10_000) / 10_000 : 0,
      p50_ms: r1(percentile(r.hist, 0.5, r.mx)), p95_ms: r1(percentile(r.hist, 0.95, r.mx)), p99_ms: r1(percentile(r.hist, 0.99, r.mx)),
    })),
  };
}

/** `mue metrics db`: Mue's own statements by execution time over the last `minutes` (admins; Mue's own database only). */
export async function metricsDb(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const snap = await activeFor(ctx, actor);
  if (!projectAccess(snap, actor, "mue").read) throw notFound("telemetry project");
  const minutes = whole(q["minutes"], 60, 1, 14 * 1440, "minutes");
  const rows = await ctx.tsql<{ queryid: string; query: string | null; calls: number; ms: number }[]>`
    select m.name as queryid, s.query, sum(m.count)::float8 as calls, sum(m.sum)::float8 as ms from telemetry.metrics_minute m left join telemetry.db_statements s on s.queryid = m.name
    where m.project_id = ${MUE_PROJECT} and m.kind = 'db' and m.minute >= now() - make_interval(mins => ${minutes}) group by 1, 2 order by 4 desc limit 50`;
  // Judged now, not from the absence reports (written once per absence, kept for the drops' retention).
  return { minutes, available: await statementsReadable(ctx), statements: rows.map((r) => ({ ...r, mean_ms: r.calls ? r1(r.ms / r.calls) : 0, ms: r1(r.ms) })) };
}

/** `mue metrics vitals`: each vital's latest value and its max over the last `minutes`, and the pools' latest counts. */
export async function metricsVitals(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"] ?? "mue");
  const minutes = whole(q["minutes"], 60, 1, 14 * 1440, "minutes");
  const rows = await ctx.tsql<{ kind: string; name: string; latest: number; max: number; at: Date }[]>`
    select distinct on (kind, name) kind, name, (sum / greatest(count, 1))::float8 as latest, max(max) over (partition by kind, name)::float8 as max, minute as at
    from telemetry.metrics_minute where project_id = ${p.id} and kind in ('vital', 'pool') and minute >= now() - make_interval(mins => ${minutes})
    order by kind, name, minute desc`;
  return { project: p.slug, minutes, vitals: rows.filter((r) => r.kind === "vital").map(({ kind: _, ...r }) => r), pools: rows.filter((r) => r.kind === "pool").map(({ kind: _, ...r }) => r) };
}

/**
 * `mue metrics series`: one `route`, `pool` or `vital` for each `interval` (`minute` by default, or `hour`) of the last
 * `minutes` (default 60), its releases and flag splits merged, every point listed, the first from its interval's start. A point with nothing reported has
 * count 0 and null values.
 */
export async function metricsSeries(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const { p } = await readable(ctx, actor, q["project"]);
  const kinds = ["route", "pool", "vital"].filter((k) => q[k] !== undefined);
  if (kinds.length !== 1) throw invalid("bad_metric", "a series is of one route, pool or vital: name one");
  const kind = kinds[0]!, name = textFilter(q, kind, 400)!;
  const interval = intervalOf(q["interval"], ["minute", "hour"], "minute");
  const minutes = whole(q["minutes"], 60, 1, 14 * 1440, "minutes");
  const at = pointsOf(interval, minutes * STEP.minute);
  const rows = await boundedRead("take fewer minutes", () => ctx.tsql<{ at: Date; n: number; e: number; total: number; mx: number; hist: number[] }[]>`
    with x as (
      select date_trunc(${interval}, minute, 'UTC') as at, count, errors, sum, max, hist from telemetry.metrics_minute
      where project_id = ${p.id} and kind = ${kind} and name = ${name} and minute >= ${new Date(at[0]!)}),
    s as (select at, sum(count)::float8 as n, sum(errors)::float8 as e, sum(sum)::float8 as total, max(max)::float8 as mx from x group by 1),
    h as (select at, array_agg(b order by i) as hist from (select at, i, sum(v)::float8 as b from x, unnest(x.hist) with ordinality as u(v, i) group by 1, 2) y group by 1)
    select s.*, h.hist from s join h using (at)`);
  const found = new Map(rows.map((r) => [r.at.getTime(), r]));
  return {
    project: p.slug, kind, name, interval, minutes,
    points: at.map((t) => {
      const r = found.get(t);
      const pct = (x: number) => (r?.n ? r1(percentile(r.hist, x, r.mx)) : null);
      return {
        at: new Date(t), count: r?.n ?? 0,
        ...(kind === "route" ? { error_rate: r?.n ? Math.round((r.e / r.n) * 10_000) / 10_000 : null, p50_ms: pct(0.5), p95_ms: pct(0.95), p99_ms: pct(0.99) }
          : { mean: r ? r.total / Math.max(r.n, 1) : null, max: r ? r.mx : null }),
      };
    }),
  };
}

// ---- feedback (S6) ----------------------------------------------------------------------------------------------------

/** `mue errors feedback`: user feedback of the projects the caller may read, newest first (`--project`, `--issue`, `--limit`). */
export async function errorsFeedback(ctx: Ctx, actor: Actor, q: Record<string, string>) {
  const snap = await activeFor(ctx, actor);
  const all = await ctx.tsql<{ id: string; slug: string }[]>`select id, slug from telemetry.projects where archived_at is null`;
  let ids = new Map(all.filter((p) => projectAccess(snap, actor, p.slug).read).map((p) => [p.id, p.slug]));
  if (q["project"]) {
    const p = await readableProject(ctx, snap, actor, q["project"]);
    ids = new Map([[p.id, p.slug]]);
  }
  const limit = whole(q["limit"], 50, 1, 200, "limit");
  const issue = q["issue"] || null;
  const rows = await ctx.tsql<{ project_id: string }[]>`
    select id, project_id, received_at, event_id, issue_id, message, name, contact_hash, url, tags, release, environment from telemetry.feedback
    where project_id = any(${[...ids.keys()]}) ${issue ? ctx.tsql`and issue_id = ${issue}` : ctx.tsql``} order by received_at desc, id limit ${limit}`;
  return { feedback: rows.map(({ project_id, ...f }) => ({ project: ids.get(project_id)!, ...f })) };
}
