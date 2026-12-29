// Telemetry leader jobs (ADR 0018 "P2", plan telemetry-p2 "Leader jobs"): run every minute under their own leader lock
// (`telemetryLeader`: one node at a time, apart from the work sweeper's), on the telemetry pool. Each reads aggregates,
// then writes with P1's lock order.
import type { Snapshot } from "../domain/config.ts";
import { effective, type FlagDef } from "../telemetry/flags.ts";
import { BUCKETS, percentile } from "../telemetry/metrics.ts";
import { safeText } from "../telemetry/normalize.ts";
import type { TelemetryPolicy } from "../telemetry/protocol.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { policyOf, telemetrySnapshot } from "./telemetry-ingest.ts";
import { countOccurrence } from "./telemetry-issues.ts";
import { sourcemapRetention } from "./telemetry-sourcemaps.ts";
import { poolRows, statementRows, writeSelfRows } from "./telemetry-self-metrics.ts";

/**
 * How long one leader statement may run. The pools' 5 s `statement_timeout` is for request paths; a leader job reads
 * hours of aggregates. Past this its run fails and shows in `leader_jobs` (`leaderJob`).
 */
export const LEADER_STATEMENT_MS = 60_000;

/** One leader transaction under `LEADER_STATEMENT_MS` (or `timeoutMs`); `lock_timeout` stays the pool's. */
export const leaderTx = <T>(ctx: Ctx, body: (t: Tx) => Promise<T>, timeoutMs = LEADER_STATEMENT_MS): Promise<T> => tx(ctx.tsql, body, { timeoutMs });

/**
 * One leader job: its transitions, or 0 when it failed. Every run is recorded in `telemetry.leader_jobs` (`last_ok_at`,
 * consecutive `failures`, the last error), which `telemetry drops` shows: a job failing every minute is seen, not only
 * logged.
 */
export async function leaderJob(ctx: Ctx, name: string, job: () => Promise<number>): Promise<number> {
  let made: number;
  try {
    made = await job();
  } catch (e) {
    const msg = safeText(e instanceof Error ? e.message : String(e), 300);
    console.error(`telemetry ${name}:`, msg);
    await ctx.tsql`
      insert into telemetry.leader_jobs (name, last_failed_at, failures, last_error) values (${name}, now(), 1, ${msg})
      on conflict (name) do update set last_failed_at = now(), failures = leader_jobs.failures + 1, last_error = excluded.last_error`.catch(() => {});
    return 0;
  }
  // The job's transitions are committed: a failed bookkeeping write must not hide them from the emitter.
  await ctx.tsql`insert into telemetry.leader_jobs (name, last_ok_at) values (${name}, now()) on conflict (name) do update set last_ok_at = now(), failures = 0`
    .catch((e: unknown) => console.error(`telemetry ${name} bookkeeping:`, e instanceof Error ? e.message : String(e)));
  return made;
}

/**
 * Received time one rollup transaction covers at most, transactions per run (a backlog is caught up an hour a minute),
 * and the wall-clock budget of one run: past it no further chunk is taken, so a slow database cannot keep the leader in
 * one run for 12 × 60 s; the rest is next minute's.
 */
const ROLLUP_CHUNK_MIN = 5;
/** How far before its receipt an event's own `occurred_at` may set an actor's first seen (`analytics_actors_first`). */
const FIRST_SEEN_BACK = "7 days";
const ROLLUP_CHUNKS = 12;
export const ROLLUP_BUDGET_MS = 30_000;

/**
 * H-P2-1's fallback, measured in build (`scripts/telemetry-hotrow.ts --analytics`: set-based upserts per batch kept 2.6
 * telemetry backends waiting on the hot event name's rollup row, the pass being < 1): ingest only inserts raw analytics
 * rows, and the leader adds the rows received since its watermark (`analytics_rollup.rolled_to`) to `analytics_hourly`,
 * `analytics_actors_daily` (with `analytics_dau`'s counts) and `analytics_actors_first` every minute, each run reading
 * only those rows (at most ROLLUP_CHUNKS transactions of ROLLUP_CHUNK_MIN minutes of `received_at`). A row's
 * `received_at` is its ingest transaction's start, so the watermark only passes a time once no transaction of this pool
 * that started before it is still running: a batch that commits late is counted on the next run, and no row is counted
 * twice (the watermark moves in the transaction that adds). Rollups lag ingest by about a minute. A failed run shows in
 * `leader_jobs`.
 *
 * `since` (optional, bench only): recompute every hour from then instead, e.g. a full recompute after a bulk load (the
 * B12c bench COPYs 30 days of events), in one transaction that inherits its connection's statement timeout: on Mue's
 * pools that is 5 s, so the bench passes its own connection without one. The leader never passes it. `budgetMs`: the run's wall-clock
 * budget (`ROLLUP_BUDGET_MS`; tests pass 0 to see one chunk taken).
 */
export async function rollupAnalytics(ctx: Ctx, o: { since?: Date; budgetMs?: number } = {}): Promise<{ hours: number; actors: number; chunks: number }> {
  const out = { hours: 0, actors: 0, chunks: 0 };
  const until = Date.now() + (o.budgetMs ?? ROLLUP_BUDGET_MS);
  for (let i = 0; o.since || i < ROLLUP_CHUNKS; i++) {
    if (i > 0 && !o.since && Date.now() >= until) break;
    // A `since` recompute (a bench's bulk load) keeps the connection's own timeout: it is not a minute's job.
    const done = await leaderTx(ctx, async (t) => {
      const [w] = await t<{ from: Date; to: Date; all: boolean }[]>`
        select r.from, least(b.bound, ${o.since ? null : t`r.from + make_interval(mins => ${ROLLUP_CHUNK_MIN})`}) as to, b.bound <= r.from + make_interval(mins => ${ROLLUP_CHUNK_MIN}) as all
        from (select ${o.since ? t`least(rolled_to, date_trunc('hour', ${o.since}::timestamptz))` : t`rolled_to`} as from from telemetry.analytics_rollup for update) r,
             (select least(now(), (select min(xact_start) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()
                                     and application_name = current_setting('application_name'))) as bound) b`;
      const { from, to } = w!;
      if (to <= from) return true;
      if (o.since) await t`delete from telemetry.analytics_hourly where hour >= date_trunc('hour', ${o.since}::timestamptz)`;
      const hours = await t`
        insert into telemetry.analytics_hourly as h (project_id, hour, event, release, environment, events)
        select project_id, date_trunc('hour', received_at), event, coalesce(release, ''), coalesce(environment, ''), count(*)
        from telemetry.analytics_events where received_at >= ${from} and received_at < ${to}
        group by 1, 2, 3, 4, 5 order by 1, 2, 3, 4, 5
        on conflict (project_id, hour, event, release, environment) do update set events = h.events + excluded.events`;
      // An actor's day row, and with it +1 on that day's count (`analytics_dau`, DAU's read model) under the environment
      // of its first event that day in this chunk: only a row this statement inserted counts, so a day counts each actor
      // once whichever runs or chunks bring it.
      const [actors] = await t<{ n: number }[]>`
        with seen as (
          select distinct on (project_id, day, distinct_hash) project_id, (received_at at time zone 'UTC')::date as day, distinct_hash, coalesce(environment, '') as environment
          from telemetry.analytics_events where received_at >= ${from} and received_at < ${to} and distinct_hash is not null
          order by project_id, day, distinct_hash, received_at, uuid
        ), added as (
          insert into telemetry.analytics_actors_daily (project_id, day, distinct_hash)
          select project_id, day, distinct_hash from seen order by 1, 2, 3
          on conflict do nothing
          returning project_id, day, distinct_hash
        ), counted as (
          insert into telemetry.analytics_dau as d (project_id, day, environment, actors)
          select s.project_id, s.day, s.environment, count(*) from added a join seen s using (project_id, day, distinct_hash)
          group by 1, 2, 3 order by 1, 2, 3
          on conflict (project_id, day, environment) do update set actors = d.actors + excluded.actors
        )
        select count(*)::int as n from added`;
      // Truly first seen: the earliest occurrence wins whichever batch or run brings it, ties by uuid. The client's clock
      // counts back at most FIRST_SEEN_BACK from receipt: stored events keep up to 400 days (late, offline-queued ones),
      // but a public key must not move a guessable user's first-seen date and release a year back.
      await t`
        insert into telemetry.analytics_actors_first as a (project_id, event, distinct_hash, release, occurred_at, uuid)
        select distinct on (project_id, event, distinct_hash) project_id, event, distinct_hash, coalesce(release, ''), greatest(occurred_at, received_at - ${FIRST_SEEN_BACK}::interval), uuid
        from telemetry.analytics_events where received_at >= ${from} and received_at < ${to} and distinct_hash is not null
        order by project_id, event, distinct_hash, greatest(occurred_at, received_at - ${FIRST_SEEN_BACK}::interval), uuid
        on conflict (project_id, event, distinct_hash) do update set release = excluded.release, occurred_at = excluded.occurred_at, uuid = excluded.uuid
        where (excluded.occurred_at, excluded.uuid) < (a.occurred_at, a.uuid)`;
      await t`update telemetry.analytics_rollup set rolled_to = ${to}`;
      out.hours += hours.count;
      out.actors += actors!.n;
      out.chunks++;
      return !!o.since || w!.all;
    }, o.since ? 0 : LEADER_STATEMENT_MS);
    if (done) break;
  }
  return out;
}

// ---- metric alerts (A10): issues of kind `metric` ----------------------------------------------------------------------

/** The window an alert judges (the last 5 complete minutes), the baseline before it, and the quiet time that resolves. */
const WINDOW_MIN = 5;
const BASELINE_H = 24;
const QUIET_MIN = 15;

interface Agg { project_id: string; kind: string; name: string; w: boolean; n: number; e: number; mx: number; mn: number | null; release: string; hist: number[] }

/** One alert judged firing this minute: its fingerprint, the engine's reason (numbers only) and the culprit (the name). */
export interface Firing { fingerprint: string; type: string; culprit: string; reason: string; release: string | null }

/**
 * Which alerts fire for one project, from its window and baseline aggregates (pure, so each threshold is tested alone).
 * Route latency: the window's p95 past `route_p95_ratio` × the baseline's, both with at least `min_requests`. Route errors:
 * the window's 5xx share past `error_rate_abs`, with at least `min_requests`. Vitals: the event loop's p99 past
 * `event_loop_p99_ms`, free disk under `disk_free_pct`.
 */
export function judge(rows: Agg[], pol: TelemetryPolicy): Firing[] {
  const a = pol.alerts;
  const out: Firing[] = [];
  const key = (r: Agg) => `${r.kind}\n${r.name}`;
  const base = new Map(rows.filter((r) => !r.w).map((r) => [key(r), r]));
  for (const r of rows.filter((x) => x.w)) {
    if (r.kind === "route") {
      const b = base.get(key(r));
      if (r.n >= a.min_requests && b && b.n >= a.min_requests) {
        const now95 = percentile(r.hist, 0.95, r.mx);
        const was95 = percentile(b.hist, 0.95, b.mx);
        if (was95 > 0 && now95 > a.route_p95_ratio * was95) {
          out.push({ fingerprint: `metric:route_latency:${r.name}`, type: "metric.route_latency", culprit: r.name, release: r.release || null,
            reason: `p95 ${Math.round(now95)} ms over the last ${WINDOW_MIN} min, ${(now95 / was95).toFixed(1)}× the ${BASELINE_H} h baseline of ${Math.round(was95)} ms (${r.n} requests)` });
        }
      }
      if (r.n >= a.min_requests && r.e / r.n > a.error_rate_abs) {
        out.push({ fingerprint: `metric:route_errors:${r.name}`, type: "metric.route_errors", culprit: r.name, release: r.release || null,
          reason: `${((r.e / r.n) * 100).toFixed(1)} % failed over the last ${WINDOW_MIN} min (${r.e} of ${r.n} requests; the limit is ${(a.error_rate_abs * 100).toFixed(1)} %)` });
      }
    } else if (r.kind === "vital" && r.name === "event_loop_p99_ms" && r.mx > a.event_loop_p99_ms) {
      out.push({ fingerprint: "metric:vital:event_loop_p99_ms", type: "metric.vital", culprit: r.name, release: r.release || null, reason: `event-loop lag p99 ${r.mx} ms (the limit is ${a.event_loop_p99_ms} ms)` });
    } else if (r.kind === "vital" && r.name === "disk_free_pct" && r.mn !== null && r.mn < a.disk_free_pct) {
      out.push({ fingerprint: "metric:vital:disk_free_pct", type: "metric.vital", culprit: r.name, release: r.release || null, reason: `${r.mn} % disk free (the limit is ${a.disk_free_pct} %)` });
    }
  }
  return out;
}

/** Each histogram bucket's sum, by position: `BUCKETS` aggregates in one pass over the rows, where an `unnest` makes each row `BUCKETS` rows to sort. */
const HIST_SUMS = Array.from({ length: BUCKETS }, (_, i) => `coalesce(sum(hist[${i + 1}]), 0)::float8`).join(", ");

/** What `judge` reads: each route's and vital's window (`w`) and baseline, over every release, with their buckets added up (empty ones are 0). */
export const alertRows = (t: Tx) => t<Agg[]>`
    with x as (
      select project_id, kind, name, release, minute >= date_trunc('minute', now()) - make_interval(mins => ${WINDOW_MIN}) as w, count, errors, sum, max, hist
      from telemetry.metrics_minute
      where minute >= date_trunc('minute', now()) - make_interval(hours => ${BASELINE_H}) and minute < date_trunc('minute', now()) and kind in ('route', 'vital'))
    select project_id, kind, name, w, sum(count)::float8 as n, sum(errors)::float8 as e, max(max)::float8 as mx,
           min(case when count > 0 then sum / count end)::float8 as mn, max(release) as release, array[${t.unsafe(HIST_SUMS)}] as hist
    from x group by 1, 2, 3, 4 order by 1, 2, 3`;

/**
 * Judge every project's metrics and move its metric issues: `new` (or `regressed` from resolved) only on a transition from
 * ok to firing, unemitted, so the emitter opens one thread; firing again just bumps `last_seen`; an open metric issue
 * quiet for 15 minutes is resolved with a transition already emitted (no thread, no message). Returns transitions to emit.
 */
export async function evaluateAlerts(ctx: Ctx, snap?: Snapshot): Promise<number> {
  const s = snap ?? (await telemetrySnapshot(ctx));
  const rows = await leaderTx(ctx, alertRows);
  const projects = await ctx.tsql<{ id: string; slug: string }[]>`select id, slug from telemetry.projects where archived_at is null`;
  let made = 0;
  for (const p of projects) {
    const firing = judge(rows.filter((r) => r.project_id === p.id), policyOf(s, p.slug));
    const open = await ctx.tsql<{ id: string; fingerprint_hash: string; status: string; last_seen: Date }[]>`
      select id, fingerprint_hash, status, last_seen from telemetry.error_issues where project_id = ${p.id} and kind = 'metric'`;
    for (const f of firing) made += await fire(ctx, p.id, f);
    const firingFps = new Set(firing.map((f) => f.fingerprint));
    for (const i of open) {
      if (i.status !== "open" || firingFps.has(i.fingerprint_hash) || i.last_seen.getTime() > Date.now() - QUIET_MIN * 60_000) continue;
      await tx(ctx.tsql, async (t) => {
        const [cur] = await t<{ status: string }[]>`
          select status from telemetry.error_issues where id = ${i.id} and status = 'open' and last_seen < now() - make_interval(mins => ${QUIET_MIN}) for no key update`;
        if (!cur) return;
        await t`update telemetry.error_issues set status = 'resolved', resolved_at = now(), resolved_in = ${t.json({ quiet: true } as never)} where id = ${i.id}`;
        await t`insert into telemetry.error_issue_transitions (issue_id, from_status, to_status, kind, actor, reason, emitted_at)
                values (${i.id}, 'open', 'resolved', 'resolved', 'engine', ${`quiet for ${QUIET_MIN} minutes`}, now())`;
      });
    }
  }
  return made;
}

/**
 * One alert firing: create its issue (new), reopen it (regressed), or note it is still firing. An ignored one whose
 * ignore ran out (`ignored_until` passed, `ignored_events` reached) reopens quietly, as an error issue does in ingest.
 * Each firing minute counts one event in `error_issue_hourly`, so an expected metric issue reopens past its rate.
 * Returns 1 when a transition to emit was written.
 */
async function fire(ctx: Ctx, projectId: string, f: Firing): Promise<number> {
  const { outcome } = await tx(ctx.tsql, (t) => countOccurrence(t, {
    projectId, kind: "metric", fingerprint: f.fingerprint, type: f.type, culprit: f.culprit, release: f.release,
    actor: "engine", reasons: { new: f.reason, regressed: f.reason },
  }));
  return outcome === "new" || outcome === "regressed" ? 1 : 0;
}

// ---- escalating issues and the expected rate (A7's tail) --------------------------------------------------------------

/**
 * Error issues whose hour runs far above their week. An open issue whose events this hour pass `escalate.factor` × its
 * 7-day hourly mean, with at least `escalate.min_events`, gets one `escalating` transition (at most one a day; only once it
 * is a day old, so a week's baseline means something). An expected issue (error or metric, whose firing minutes count
 * as its events) past its `expected_rate` this hour reopens
 * (`expected → open`, kind `escalating`, "above expected rate"). Both unemitted: the emitter posts one message on an
 * open thread, else a new thread.
 */
export async function evaluateEscalations(ctx: Ctx, snap?: Snapshot): Promise<number> {
  const s = snap ?? (await telemetrySnapshot(ctx));
  const rows = await leaderTx(ctx, (t) => t<{ id: string; slug: string; status: string; expected_rate: number | null; first_seen: Date; escalated_at: Date | null; hour: number; week: number }[]>`
    select i.id, p.slug, i.status, i.expected_rate, i.first_seen, i.escalated_at,
           coalesce((select sum(events) from telemetry.error_issue_hourly h where h.issue_id = i.id and h.hour = date_trunc('hour', now())), 0)::float8 as hour,
           coalesce((select sum(events) from telemetry.error_issue_hourly h where h.issue_id = i.id and h.hour >= date_trunc('hour', now()) - interval '7 days' and h.hour < date_trunc('hour', now())), 0)::float8 as week
    from telemetry.error_issues i join telemetry.projects p on p.id = i.project_id
    where ((i.kind = 'error' and i.status = 'open' and i.first_seen < now() - interval '1 day' and (i.escalated_at is null or i.escalated_at < now() - interval '1 day'))
       or (i.status = 'expected' and i.expected_rate is not null))
      and i.last_seen >= date_trunc('hour', now())`);
  let made = 0;
  for (const r of rows) {
    let reason: string | null = null;
    if (r.status === "expected") {
      if (r.hour > r.expected_rate!) reason = `above expected rate: ${r.hour} events this hour, expected below ${r.expected_rate}/h`;
    } else {
      const esc = policyOf(s, r.slug).escalate;
      const mean = r.week / (7 * 24);
      if (r.hour >= esc.min_events && r.hour > esc.factor * mean) reason = `${r.hour} events this hour, ${mean > 0 ? `${(r.hour / mean).toFixed(0)}×` : "far above"} the 7-day hourly mean of ${mean.toFixed(1)}`;
    }
    if (!reason) continue;
    const from = r.status;
    made += await tx(ctx.tsql, async (t) => {
      const [cur] = await t<{ status: string }[]>`select status from telemetry.error_issues where id = ${r.id} for no key update`;
      if (cur?.status !== from) return 0;
      await t`update telemetry.error_issues set status = 'open', escalated_at = now(), expected_rate = ${from === "expected" ? null : t`expected_rate`} where id = ${r.id}`;
      await t`insert into telemetry.error_issue_transitions (issue_id, from_status, to_status, kind, actor, reason) values (${r.id}, ${from}, 'open', 'escalating', 'engine', ${reason})`;
      return 1;
    });
  }
  return made;
}

// ---- feedback linking (S6) ---------------------------------------------------------------------------------------------

/** Unlinked feedback rows one link pass reads a project (its newest), and how far back it looks for their events. */
export const LINK_FEEDBACK_ROWS = 100;
const LINK_EVENT_DAYS = 2;

/**
 * Feedback stored before its error event was (the two can ride concurrent batches): linked to the event's issue once the
 * event is stored, within a day, one issue per transaction (feedback rows, then the issue's count). Ingest links what it
 * can see; this catches the rest. Bounded whatever a client sends: at most the newest `LINK_FEEDBACK_ROWS` unlinked rows
 * of the last day are read per project (spam naming random event ids never links, so it ages out instead of growing
 * the pass, and one project's spam never crowds out another's links), and events are looked up only in the partitions
 * of the last `LINK_EVENT_DAYS` days.
 */
export async function linkFeedback(ctx: Ctx): Promise<number> {
  const rows = await leaderTx(ctx, (t) => t<{ issue_id: string; ids: string[] }[]>`
    select e.issue_id, array_agg(f.id order by f.id) as ids from telemetry.projects p cross join lateral (
      select id, project_id, event_id from telemetry.feedback
      where project_id = p.id and issue_id is null and event_id is not null and received_at > now() - interval '1 day'
      order by received_at desc limit ${LINK_FEEDBACK_ROWS}) f
    join telemetry.error_events e on e.event_id = f.event_id and e.project_id = f.project_id and e.received_at > now() - make_interval(days => ${LINK_EVENT_DAYS})
    group by 1 order by 1`);
  let linked = 0;
  for (const r of rows) {
    linked += await tx(ctx.tsql, async (t) => {
      const done = await t`update telemetry.feedback set issue_id = ${r.issue_id} where id = any(${r.ids}) and issue_id is null returning 1`;
      if (done.length) await t`update telemetry.error_issues set feedback = feedback + ${done.length} where id = ${r.issue_id}`;
      return done.length;
    });
  }
  return linked;
}

// ---- the canary guard (proposes) ------------------------------------------------------------------------------------------

type Overrides = FlagDef["environments"];
type Scoped = { enabled: boolean; rollout: number; environments: Overrides | null };
const isMid = (x: { enabled: boolean; rollout: number }) => x.enabled && Number(x.rollout) > 0 && Number(x.rollout) < 100;

/**
 * Where a flag is a canary, as `effective` evaluates it: the base (environments without an override) and each override
 * that is on with 0 < rollout < 100. A flag or scope turned off (say, after a member confirmed a proposal) is no canary.
 * `was`: those scopes, for the text.
 */
function canaryScopes(f: Scoped): { baseMid: boolean; midEnvs: string[]; otherEnvs: string[]; was: string[] } {
  const def = { enabled: f.enabled, rollout: Number(f.rollout), environments: f.environments ?? {} };
  const baseMid = isMid(effective(def, null));
  const envs = Object.keys(def.environments).map((e) => ({ e, ...effective(def, e) }));
  const midEnvs = envs.filter(isMid);
  return {
    baseMid, midEnvs: midEnvs.map((x) => x.e), otherEnvs: envs.filter((x) => !isMid(x)).map((x) => x.e),
    was: [...(baseMid ? [`${def.rollout} %`] : []), ...midEnvs.map((x) => `${Number(x.rollout)} % in ${x.e}`)],
  };
}

/**
 * The `mue flags set` that turns every canary scope off: `--off` for a canary base, `--env production:off` for each
 * canary override (listed first). `--env` replaces the flag's overrides, so the others are restated, and a confirm
 * changes nothing but the canaries: as they are while the base is left alone (`staging::100`: no `enabled` of its own,
 * rollout 100), and with the state they serve now when `--off` turns the base off (`staging:on:100`; QE, P2-32: an
 * override inheriting `enabled` from the base would otherwise go off with it).
 */
export function rollbackCommand(key: string, slug: string, f: Scoped): string {
  const { baseMid, midEnvs } = canaryScopes(f);
  const def = { enabled: f.enabled, rollout: Number(f.rollout), environments: f.environments ?? {} };
  const enabled = (e: string, own: boolean | undefined) => (own === undefined && !baseMid ? "" : effective(def, e).enabled ? "on" : "off");
  const others = Object.entries(def.environments).filter(([e]) => !midEnvs.includes(e))
    .map(([e, o]) => `${e}:${enabled(e, o?.enabled)}${o?.rollout === undefined ? "" : `:${o.rollout}`}`);
  const envs = [...midEnvs.map((e) => `${e}:off`), ...others];
  return ["mue flags set", key, "--project", slug, ...(baseMid ? ["--off"] : []), ...envs.flatMap((e) => ["--env", e])].join(" ");
}
/** Distinct users (`user_hash`) among the counted events below which a guard never proposes: one stray user cannot raise it. */
export const GUARD_MIN_USERS = 3;

/**
 * Guarded flags mid-rollout in some environment (0 < its effective rollout < 100: the base's, or an override's, as
 * `effective` evaluates), with a `guard`, not yet proposed on this version: error events in the guard's window from
 * users with the flag on (any variant) in such an environment, on issues first seen inside the window, both since the
 * flag's last change (`updated_at`): a change re-arms the guard, and errors from before it were judged on the version
 * before (a member who confirmed with a lower rollout is not asked again by them). Only events the
 * gate stamped count (`flags_stamped`: its own evaluation for the event's `user.id`), from at least `GUARD_MIN_USERS`
 * distinct users. A client cannot set a flag value on an event; it can choose the user (the bucket is the public
 * `sha1("<key>.<id>")`, so ids the flag is on for can be found offline), so the guard only proposes a rollback (Fable
 * P2-10): it never writes the flag. Ingest stores at most `store_per_minute` events an issue a minute, so events are
 * counted from the issue's own count (every event of an issue first seen in the window is in it), in the share its
 * stored events show with the flag on. Past `issue_events`, in one transaction (flag → transition → issue): the flag
 * marked proposed on its version (`guard_version`; any change re-arms it) and an unemitted `guard` transition on the
 * worst issue, through P1's outbox (one message on its open thread, else one thread), naming what to roll back and
 * the command that does it (`rollbackCommand`: `--off` for a canary base, `--env <env>:off` for a canary override).
 */
export async function evaluateGuards(ctx: Ctx): Promise<number> {
  const flags = await ctx.tsql<{ id: string; project_id: string; slug: string; key: string; enabled: boolean; rollout: number; environments: Overrides; version: number; updated_at: Date; guard: { issue_events: number; window_minutes: number } }[]>`
    select f.id, f.project_id, p.slug, f.key, f.enabled, f.rollout, f.environments, f.version, f.updated_at, f.guard from telemetry.feature_flags f join telemetry.projects p on p.id = f.project_id
    where f.archived_at is null and f.guard is not null and f.guard_version is distinct from f.version`;
  let made = 0;
  for (const f of flags) {
    const n = Number(f.guard.issue_events);
    const win = Number(f.guard.window_minutes);
    if (!(n > 0) || !(win > 0)) continue;
    const { baseMid, midEnvs, otherEnvs } = canaryScopes(f);
    if (!baseMid && !midEnvs.length) continue;
    const hits = await leaderTx(ctx, (t) => t<{ issue_id: string; n: number; users: string[] }[]>`
      select i.id as issue_id, round(i.events * s.hit::float8 / s.stored)::int as n, s.users from (
        select e.issue_id, count(*) as stored, count(*) filter (where h.hit) as hit, coalesce(array_agg(distinct e.user_hash) filter (where h.hit and e.user_hash is not null), '{}') as users
        from (select greatest(now() - make_interval(mins => ${win}), ${f.updated_at}::timestamptz) as since) b,
        telemetry.error_events e join telemetry.error_issues i on i.id = e.issue_id,
        lateral (select e.flags_stamped and e.flags ? ${f.key} and e.flags -> ${f.key} <> 'false'::jsonb
                   and (e.environment = any(${midEnvs}::text[]) or (${baseMid} and (e.environment is null or e.environment <> all(${otherEnvs}::text[])))) as hit) h
        where e.project_id = ${f.project_id} and e.received_at > b.since and i.first_seen > b.since
        group by 1) s join telemetry.error_issues i on i.id = s.issue_id
      where s.hit > 0 order by 2 desc, 1`);
    const total = hits.reduce((x, h) => x + h.n, 0);
    const users = new Set(hits.flatMap((h) => h.users)).size;
    if (total < n || users < GUARD_MIN_USERS) continue;
    made += await tx(ctx.tsql, async (t) => {
      const [cur] = await t<{ version: number; enabled: boolean; rollout: number; environments: Overrides }[]>`
        select version, enabled, rollout, environments from telemetry.feature_flags
        where id = ${f.id} and version = ${f.version} and guard_version is distinct from version for update`;
      // Changed since the scan (QG, P2-34): the hits were counted for the version before; the next minute judges this one.
      if (!cur) return 0;
      const { was } = canaryScopes(cur);
      if (!was.length) return 0;
      // Proposed once per version: the flag's config (rollout, overrides, version) is left as it is.
      await t`update telemetry.feature_flags set guard_version = ${cur.version} where id = ${f.id}`;
      const worst = hits[0]!.issue_id;
      const [iss] = await t<{ status: string }[]>`select status from telemetry.error_issues where id = ${worst}`;
      const reason = `rollback of ${f.key} proposed (now ${was.join(", ")}; nothing was changed): about ${total} error events from ${users} users with it on within ${win} min, `
        + `on issues first seen in that window (limit ${n}). Users are chosen by the app's clients, so confirm before acting: \`${rollbackCommand(f.key, f.slug, cur)}\` (or a lower rollout)`;
      await t`insert into telemetry.error_issue_transitions (issue_id, from_status, to_status, kind, actor, reason)
              values (${worst}, ${iss!.status}, ${iss!.status}, 'guard', 'engine:guard', ${reason})`;
      return 1;
    });
  }
  return made;
}

/**
 * The `leader_jobs` row whose `last_ok_at` is when the minute's jobs last started, on any node (`telemetryLeader`);
 * `failures` counts runs in a row that threw.
 */
export const LEADER_RUN = "leader run";
/** P3's hourly job on the leader (ADR 0018 "P3"). */
export const SOURCEMAP_RETENTION = "sourcemap retention";
/** How soon after a run another may start: under the 60 s loop, so one node leading keeps its pace. */
const RUN_EVERY_S = 55;
/**
 * The telemetry leader (ADR 0018 "Leader jobs are visible, and apart from the work sweeper"): `run` (the minute's jobs)
 * on this node only while it holds `mue:telemetry-leader`, a session advisory lock on a reserved telemetry-pool
 * connection, and only when no node started a run in the last `RUN_EVERY_S` seconds: each node's loop ticks every
 * minute, and the lock alone only keeps two runs from overlapping, so the run stamp (`LEADER_RUN`, taken under the
 * lock) keeps it to one run a minute whatever the number of nodes. No job keeps state in the process (the statement
 * digests' snapshot is in `db_statements`, P4 C4), so it does not matter which node ran last. A run that throws
 * counts on the stamp's row (`failures`, `last_error`; QH, P2-35), which keeps its start time.
 * Never inside the work sweeper's `mue:sweeper`: a slow telemetry database must not hold up offer lapses and lease
 * expiry (S1). Returns `run`'s transitions, or null when another node leads or has just run. The lease is one of the
 * telemetry pool's connections for the whole run (`connectTelemetry` counts it).
 */
export async function telemetryLeader(ctx: Ctx, run: () => Promise<number> = () => telemetryMinute(ctx)): Promise<number | null> {
  const lease = await ctx.tsql.reserve();
  try {
    const got = await lease`select pg_try_advisory_lock(hashtext('mue:telemetry-leader')) ok`;
    if (!got[0]?.["ok"]) return null;
    try {
      const due = await lease`
        insert into telemetry.leader_jobs as j (name, last_ok_at) values (${LEADER_RUN}, now())
        on conflict (name) do update set last_ok_at = now()
        where j.last_ok_at is null or j.last_ok_at < now() - make_interval(secs => ${RUN_EVERY_S})
        returning 1`;
      if (!due.length) return null;
      let made: number;
      try {
        made = await run();
      } catch (e) {
        const msg = safeText(e instanceof Error ? e.message : String(e), 300);
        await lease`update telemetry.leader_jobs set last_failed_at = now(), failures = failures + 1, last_error = ${msg} where name = ${LEADER_RUN}`
          .catch((x: unknown) => console.error("telemetry leader bookkeeping:", x instanceof Error ? x.message : String(x)));
        throw e;
      }
      await lease`update telemetry.leader_jobs set failures = 0 where name = ${LEADER_RUN} and failures > 0`
        .catch((x: unknown) => console.error("telemetry leader bookkeeping:", x instanceof Error ? x.message : String(x)));
      return made;
    } finally {
      // A lease connection that died must not replace the run's result: its session (and the lock) ended with it.
      await lease`select pg_advisory_unlock(hashtext('mue:telemetry-leader'))`
        .catch((e: unknown) => console.error("telemetry leader unlock:", e instanceof Error ? e.message : String(e)));
    }
  } finally {
    lease.release();
  }
}

/**
 * Every minute on the telemetry leader: the analytics rollups, Mue's pool counts and statement digests, then the alert,
 * escalation and guard evaluations, each a `leaderJob` (its heavy statements under `LEADER_STATEMENT_MS`). One failing
 * job never stops the others. Returns how many transitions were written (the caller wakes the emitter).
 */
export async function telemetryMinute(ctx: Ctx, o: { release?: string } = {}): Promise<number> {
  const release = o.release ?? process.env["MUE_RELEASE"] ?? "dev";
  const snap = await telemetrySnapshot(ctx);
  const jobs: [string, () => Promise<number>][] = [
    ["analytics rollup", async () => (await rollupAnalytics(ctx), 0)],
    ["feedback links", async () => (await linkFeedback(ctx), 0)],
    ["pool counts", async () => (await writeSelfRows(ctx, await poolRows(ctx, release), { rethrow: true }), 0)],
    ["statement digests", async () => (await writeSelfRows(ctx, await statementRows(ctx, release), { rethrow: true }), 0)],
    ["alerts", () => evaluateAlerts(ctx, snap)],
    ["escalations", () => evaluateEscalations(ctx, snap)],
    ["guards", () => evaluateGuards(ctx)],
  ];
  // P3: source-map retention, hourly (its `leader_jobs` row says when it last ran): unused artifacts retired, then
  // their blobs and rows deleted; a failed blob delete stays retired and is retried the next hour.
  const [ret] = await ctx.tsql<{ due: boolean }[]>`
    select coalesce(max(last_ok_at) < now() - interval '1 hour', true) as due from telemetry.leader_jobs where name = ${SOURCEMAP_RETENTION}`;
  if (ret?.due ?? true) jobs.push([SOURCEMAP_RETENTION, async () => (await sourcemapRetention(ctx, snap.telemetry), 0)]);
  let made = 0;
  for (const [name, job] of jobs) made += await leaderJob(ctx, name, job);
  return made;
}
