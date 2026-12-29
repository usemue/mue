// The periodic ops tick (one leader, next to the sweeper): schedules, the lead feeds (ADR 0009), the remaining core detectors,
// lock reminders and the asynchronous configuration archive.
import { pruneConnectors } from "./connectors.ts";
import { crons, parseCron, parseDuration, resolveChannelRef, type Cron, type Files } from "../domain/config.ts";
import { can, ownerAgents, type Actor } from "../domain/access.ts";
import { newId } from "../domain/ids.ts";
import { notFound } from "../domain/problem.ts";
import { active, snapshotFor } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { emit } from "./events.ts";
import { Repo } from "./git.ts";
import { leadFeeds } from "./leadfeed.ts";
import { wrapperOnlineSql } from "./wrapper-online.ts";
import { createRoot, defaultOwner, postRoot } from "./work.ts";

/** Local wall-clock fields of an instant in a time zone. */
function local(at: Date, tz: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short",
  }).formatToParts(at).map((p) => [p.type, p.value]));
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts["weekday"] ?? "");
  return { min: Number(parts["minute"]), hour: Number(parts["hour"]), dom: Number(parts["day"]), mon: Number(parts["month"]), dow, key: `${parts["year"]}-${parts["month"]}-${parts["day"]} ${parts["hour"]}:${parts["minute"]}` };
}

function matches(c: Cron, l: ReturnType<typeof local>): boolean {
  if (!c.min.has(l.min) || !c.hour.has(l.hour) || !c.mon.has(l.mon)) return false;
  // Vixie cron: when both day fields are restricted, either may match.
  const dom = c.dom.has(l.dom);
  const dow = c.dow.has(l.dow);
  return c.domStar || c.dowStar ? dom && dow : dom || dow;
}

/**
 * The latest cron time ≤ now within catch_up. Walking real minutes means a skipped local time
 * never fires and a repeated one is deduplicated by its local key.
 */
export function latestFire(cron: string | readonly string[], tz: string, now: Date, catchUpMs: number): Date | null {
  return latestFireKey(cron, tz, now, catchUpMs)?.at ?? null;
}

export function latestFireKey(cron: string | readonly string[], tz: string, now: Date, catchUpMs: number): { at: Date; key: string } | null {
  const cs = crons(cron).map(parseCron);
  const start = Math.floor(now.getTime() / 60_000) * 60_000;
  const seen = new Set<string>();
  for (let t = start; t >= now.getTime() - catchUpMs; t -= 60_000) {
    const at = new Date(t);
    const l = local(at, tz);
    if (seen.has(l.key)) continue;
    seen.add(l.key);
    if (cs.some((c) => matches(c, l))) return { at, key: l.key };
  }
  return null;
}

async function schedules(ctx: Ctx): Promise<void> {
  const snap = await active(ctx);
  for (const ch of snap.channels.values()) {
    for (const s of ch.ops.schedules ?? []) if (s.enabled !== false) await scheduleOne(ctx, snap, ch, s).catch((e) => console.error(`schedule ${ch.path}/${s.id}:`, e instanceof Error ? e.message : e));
  }
}

async function scheduleOne(ctx: Ctx, snap: Awaited<ReturnType<typeof active>>, ch: NonNullable<ReturnType<Awaited<ReturnType<typeof active>>["channels"]["get"]>>, s: { id: string; cron: string | readonly string[]; tz?: string; catch_up?: string; title: string; body?: string; owner?: string }): Promise<void> {
    {
      const found = latestFireKey(s.cron, s.tz ?? "UTC", new Date(), parseDuration(s.catch_up ?? "1h"));
      if (!found) return;
      const fire = found.at;
      await tx(ctx.sql, async (t) => {
        const ins = await t`insert into schedule_fires (channel_id, schedule_id, fire_at, local_key) values (${ch.id}, ${s.id}, ${fire}, ${found.key}) on conflict do nothing returning 1`;
        if (!ins.length) return;
        // Only the newest fire counts: an older missed one is never backfilled.
        const [newer] = await t`select 1 from schedule_fires where channel_id = ${ch.id} and schedule_id = ${s.id} and fire_at > ${fire}`;
        if (newer) return;
        const { title, body } = fill(s, fire);
        const th = await createRoot(ctx, t, {
          channel: ch, snap, title, body,
          // `owner:` names whose lineage it starts, so whose agents run it in a `runs_on: owner` channel (ADR 0020).
          author: { kind: "system", id: null }, trust: "trusted", ownerId: (s.owner ? snap.byHandle.get(s.owner) : undefined) ?? defaultOwner(snap), source: { connector: "schedule", external_id: s.id },
        });
        await t`update schedule_fires set thread_id = ${th.id} where channel_id = ${ch.id} and schedule_id = ${s.id} and fire_at = ${fire}`;
        await t`insert into schedule_threads (thread_id, channel_id, schedule_id) values (${th.id}, ${ch.id}, ${s.id})`;
      });
    }
}

/** A workflow's thread text: {{date}} is the local date of the fire in the schedule's time zone. */
function fill(s: { title: string; body?: string; tz?: string }, at: Date): { title: string; body: string } {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: s.tz ?? "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  return { title: s.title.replaceAll("{{date}}", date), body: (s.body ?? "").replaceAll("{{date}}", date) };
}

/**
 * Run now: the same thread a fire would create, posted by the caller (who needs post on the
 * channel). Works on disabled workflows too; it never moves the schedule.
 */
export async function runSchedule(ctx: Ctx, actor: Actor, channelRef: string, scheduleId: string) {
  const snap = await active(ctx);
  const ch = snap.channels.get(resolveChannelRef(snap, "", channelRef) ?? "");
  if (!ch || !can(snap, actor, "read", ch)) throw notFound("channel");
  const s = ch.ops.schedules?.find((x) => x.id === scheduleId);
  if (!s) throw notFound("workflow");
  // Recorded for a schedule that may start a swarm, in the thread's own transaction as a fire's is: its start then checks
  // who ran it (its owner or an installation admin).
  const th = await postRoot(ctx, actor, ch.id, fill(s, new Date()), s.swarm
    ? async (t, row) => { await t`insert into schedule_threads (thread_id, channel_id, schedule_id, run_by) values (${row.id}, ${ch.id}, ${s.id}, ${actor.memberId})`; }
    : undefined);
  return { id: th.id, state: th.state, channel_id: th.channel_id };
}

/** An FYI in the owner's Needs me, once per (detector, subject). */
async function raise(ctx: Ctx, detector: string, subject: string, threadId: string | null, ownerId: string | null, body: string): Promise<void> {
  await tx(ctx.sql, async (t) => {
    // One item per subject a week: evidence that persists is raised again, never spammed.
    await t`delete from detector_firings where detector = ${detector} and subject_id = ${subject} and fired_at < now() - interval '7 days'`;
    const r = await t`insert into detector_firings (detector, subject_id, thread_id) values (${detector}, ${subject}, ${threadId}) on conflict do nothing returning 1`;
    if (!r.length) return;
    await t`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern)
            values (${newId("qn")}, ${threadId}, false, ${ownerId ? "member" : "role"}, ${ownerId ?? "owner"}, ${body}, 'fyi')`;
    await emit(t, { kind: "detector.fired", thread_id: threadId, payload: { detector, subject } });
  });
}

async function detectors(ctx: Ctx): Promise<void> {
  // no_task_progress: ≥ 6 settled threads of a project's lineages within a day and no task finished.
  const stuck = await ctx.sql<{ id: string; slug: string; owner_id: string | null; n: number }[]>`
    select p.id, p.slug, p.owner_id, count(*)::int n from projects p join lineages l on l.project_id = p.id join threads t on t.lineage_id = l.root_id
    where t.state = 'settled' and t.updated_at > now() - interval '1 day'
      and not exists (select 1 from tasks k where k.project_id = p.id and k.updated_at > now() - interval '1 day' and k.status in ('done','dropped'))
    group by p.id having count(*) >= 6`;
  for (const p of stuck) {
    await raise(ctx, "no_task_progress", p.id, null, p.owner_id,
      `Project ${p.slug}: ${p.n} threads settled in a day and no task finished. Is the work converging?`);
  }
  // continuation_chain: consecutive same-channel successors (parent → child in one channel).
  const chains = await ctx.sql<{ lineage_id: string; channel_id: string; n: number; owner_id: string | null; title: string }[]>`
    select t.lineage_id, t.channel_id, count(*)::int n, l.owner_id, l.title
    from threads t join threads parent on parent.id = t.parent_id and parent.channel_id = t.channel_id
    join lineages l on l.root_id = t.lineage_id
    where l.closed_at is null group by t.lineage_id, t.channel_id, l.owner_id, l.title having count(*) >= 4`;
  for (const c of chains) {
    await raise(ctx, "continuation_chain", `${c.lineage_id}:${c.channel_id}`, c.lineage_id, c.owner_id,
      `"${c.title}" has ${c.n} threads in the same channel. It may be looping without converging.`);
  }
}

/** How long a thread waits for its owner's agents in a `runs_on: owner` channel before its owner is told (ADR 0020, D5). */
export const OWNER_WAIT = "30 minutes";

/**
 * `runs_on: owner` (ADR 0020, D5): a thread that has waited ready for OWNER_WAIT while none of the agents that may take it
 * (the lineage owner's, or pooled ones for no owner) has a wrapper online stays ready, and its owner gets one FYI (an
 * owner-role one when it has none). `mue why` says the same on demand.
 */
async function ownerRunWaits(ctx: Ctx): Promise<void> {
  const snap = await active(ctx);
  const owned = [...snap.channels.values()].filter((c) => c.ops.runs_on === "owner" && c.ops.dispatch === "auto" && !c.ops.paused);
  if (!owned.length) return;
  const waiting = await ctx.sql<{ id: string; title: string; channel_id: string; owner_id: string | null; overridden: boolean }[]>`
    select t.id, t.title, t.channel_id, l.owner_id, t.run_override is not null overridden from threads t join lineages l on l.root_id = t.lineage_id
    where t.state = 'ready' and t.run_for is null and t.run_key is not null and t.channel_id = any(${owned.map((c) => c.id)})
      and t.updated_at < now() - ${OWNER_WAIT}::interval order by t.updated_at, t.id limit 200`;
  if (!waiting.length) return;
  const online = new Set((await ctx.sql<{ member_id: string }[]>`
    select distinct h.member_id from hosts h join members m on m.id = h.member_id where ${wrapperOnlineSql(ctx.sql)}`).map((r) => r.member_id));
  for (const th of waiting) {
    const ch = snap.channels.get(th.channel_id)!;
    const agents = ownerAgents(snap, ch, th.owner_id, th.overridden);
    if (agents.some((a) => online.has(a))) continue;
    const who = th.owner_id ? "your agents" : "a pooled agent";
    await raise(ctx, "owner_run_waiting", th.id, th.id, th.owner_id,
      `"${th.title}" waits in #${ch.path} for ${who}, and ${agents.length ? "none has a wrapper online" : "none works that channel"}. Start a wrapper, enrol an agent, or hand it off (mue owner ${th.id} --to <handle>).`);
  }
}

/** ops.remind_after: an FYI to the holder of a person's lock each period without a transition. */
async function reminders(ctx: Ctx): Promise<void> {
  const snap = await active(ctx);
  const locks = await ctx.sql<{ id: string; thread_id: string; channel_id: string; member_id: string; started_at: Date; title: string }[]>`
    select c.id, c.thread_id, c.channel_id, c.member_id, c.started_at, t.title from claims c join threads t on t.id = c.thread_id
    where c.kind = 'human' and c.status = 'active'`;
  for (const l of locks) {
    const every = snap.channels.get(l.channel_id)?.ops.remind_after;
    if (!every) continue;
    const n = Math.floor((Date.now() - l.started_at.getTime()) / parseDuration(every));
    if (n < 1) continue;
    await raise(ctx, "remind_after", `${l.id}:${n}`, l.thread_id, l.member_id, `You have held "${l.title}" for ${n * parseDuration(every) / 3_600_000} h. Settle it or release it.`);
  }
}

const archives = new WeakMap<Ctx, Repo>();

/** Export accepted revisions, in order, to the append-only `config` Git archive. Never gates apply. */
export async function exportConfig(ctx: Ctx): Promise<void> {
  let repo = archives.get(ctx);
  if (!repo) {
    repo = new Repo("config", `${ctx.dataDir}/repos/config`, ctx.sql, "config_archive");
    await repo.ensure();
    archives.set(ctx, repo);
  }
  const pending = await ctx.sql<{ id: string; number: string; actor_id: string | null; draft_id: string | null; rule: string | null; requested_by: string | null }[]>`
    select id, number, actor_id, draft_id, rule, requested_by from config_revisions where export_status in ('pending','failed') order by number limit 20`;
  for (const r of pending) {
    try {
      const snap = await snapshotFor(ctx, r.id);
      const files: Files = snap.files;
      const existing = await repo.list("");
      const changes: Record<string, string | null> = { ...files };
      for (const p of existing) if (!(p in files)) changes[p] = null;
      const author = r.actor_id ? snap.members.get(r.actor_id)?.handle ?? "mue" : "mue";
      // Every accepted revision gets its own commit, even when its bytes equal the previous one.
      const c = await repo.write(changes, { handle: author, id: r.actor_id }, `config r${r.number} ${r.id}${r.draft_id ? ` (${r.draft_id})` : r.rule ? ` (${r.rule}, for @${snap.members.get(r.requested_by ?? "")?.handle ?? r.requested_by})` : ""}`, null, { allowEmpty: true });
      await ctx.sql`update config_revisions set export_status = 'exported', export_commit_sha = ${c.sha}, export_error = null where id = ${r.id}`;
    } catch (e) {
      await ctx.sql`update config_revisions set export_status = 'failed', export_error = ${String(e).slice(0, 500)} where id = ${r.id}`;
      break; // keep order: later revisions wait for this one
    }
  }
}

/** Push each declared remote: fast-forward only (a diverged remote fails and says so; never force). */
async function pushRemotes(ctx: Ctx): Promise<void> {
  for (const declared of (await active(ctx)).remotes) {
    // Recheck the declaration right before pushing: a removed or redirected remote gets nothing new.
    const r = (await active(ctx)).remotes.find((x) => x.repo === declared.repo && x.name === declared.name && x.url === declared.url);
    if (!r) continue;
    const dir = `${ctx.dataDir}/repos/${r.repo}`;
    const head = (await Bun.$`git -C ${dir} rev-parse HEAD`.quiet().text().catch(() => "")).trim();
    if (!head) continue;
    const [st] = await ctx.sql<{ last_pushed_sha: string | null; url: string | null; status: string }[]>`select last_pushed_sha, url, status from remote_state where repo = ${r.repo} and remote = ${r.name}`;
    const sameDest = st?.url === r.url;
    if (sameDest && st?.last_pushed_sha === head) continue;
    if (sameDest && st?.status === "diverged" && st.last_pushed_sha === head) continue;
    // Bounded and non-interactive: a stalled transport or prompt never holds the ops tick.
    const p = Bun.spawn(["git", "-C", dir, "push", "--quiet", r.url, "HEAD:refs/heads/main"], {
      stdout: "ignore", stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=15", GCM_INTERACTIVE: "never" },
    });
    const timer = setTimeout(() => p.kill(9), 120_000);
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    clearTimeout(timer);
    // A rejected fast-forward means someone else moved the remote: latch it, never force, tell owners once.
    const diverged = code !== 0 && /non-fast-forward|fetch first|rejected/.test(err);
    const status = code === 0 ? "pushed" : diverged ? "diverged" : "failed";
    await ctx.sql`insert into remote_state (repo, remote, url, last_pushed_sha, status, last_error, updated_at)
                  values (${r.repo}, ${r.name}, ${r.url}, ${code === 0 || diverged ? head : null}, ${status}, ${code === 0 ? null : err.trim().slice(0, 500)}, now())
                  on conflict (repo, remote) do update set url = excluded.url,
                    last_pushed_sha = case when excluded.url is distinct from remote_state.url then excluded.last_pushed_sha else coalesce(excluded.last_pushed_sha, remote_state.last_pushed_sha) end,
                    status = excluded.status, last_error = excluded.last_error, updated_at = now()`;
    if (diverged) await raise(ctx, "remote_diverged", `${r.repo}:${r.name}:${r.url}`, null, null, `The ${r.repo} mirror ${r.name} (${r.url}) has commits Mue does not; pushes stopped. Reconcile it by hand (Mue never force-pushes).`);
  }
}

/** How long a write's Idempotency-Key answers a retry from the request cache; older entries are pruned. */
export const REQUEST_CACHE_DAYS = 7;

/** Prune the request cache (`requests`), so it never grows without bound: a retry older than this runs again. */
export async function pruneRequests(ctx: Ctx): Promise<void> {
  await ctx.sql`delete from requests where created_at < now() - make_interval(days => ${REQUEST_CACHE_DAYS})`;
}

/** Called by the sweeper while it holds the leader lock: one ops tick at a time across nodes. */
export async function opsTick(ctx: Ctx): Promise<void> {
  for (const [name, fn] of [["schedules", schedules], ["lead feeds", leadFeeds], ["detectors", detectors], ["reminders", reminders], ["owner-run waits", ownerRunWaits], ["export", exportConfig], ["remotes", pushRemotes], ["connectors", pruneConnectors], ["request cache", pruneRequests]] as const) {
    await fn(ctx).catch((e) => console.error(`ops ${name}:`, e instanceof Error ? e.message : e));
  }
}
