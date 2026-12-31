// The lead lane (ADR 0009): a project lead's wakes on its lead thread. A wake is a claim of
// kind `lead`: it takes no capacity, channel slot or checkout, and the thread stays in state `lead`. Admission is one
// predicate on current state (leadAdmits), and what enters a wake passes one trust rule (I4): its author may post in
// the lead's channel now.
import { readFileSync } from "node:fs";
import { can, canEditPath, canReadPath, canWriteDoc, directsLead, isAdmin, isWorkerClass, leadActor, ownAgentPerson, planReadable, type Actor } from "../domain/access.ts";
import { hostedOn, runTranscript, stillHosted, type Channel, type Hosting, type Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { forbidden, notFound, Problem } from "../domain/problem.ts";
import { leadFingerprint, leadShownFrom, renderLeadContinuation, renderLeadPrompt, type LeadPromptInput } from "../domain/prompt.ts";
import { claimEnvironment, environmentProblem, environmentView, type StepEnvironment } from "../domain/environments.ts";
import { configOf, reroutesChoice } from "../domain/reroute.ts";
import { optionProblem, runKey, runKeysFor } from "../domain/run-key.ts";
import { effectiveRun, serverRun, stepEnvironment, type EffectiveRun, type LeadRun } from "../domain/runs.ts";
import { runtimeAboveCap } from "../domain/runtime-mode.ts";
import { active } from "./config.ts";
import { parseProject, workspace } from "./content.ts";
import type { Ctx } from "./context.ts";
import { afterCommit, tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { filesOf, type FileMeta } from "./files.ts";
import { foldDigests, type FeedEvent } from "./leadfeed.ts";
import { heldProviders, holderOf, hostRefOf, OFFER, offeredOptions, openChannels, type Advert, type ClaimRow, type HostRef, type Offer, type ThreadRow } from "./work.ts";
import { budgetsNow } from "./runners/budgets.ts";
import { spentBy } from "./runners/spend.ts";
import { amount, awakeOn, blockedText, reachability, runnerRow } from "./runners/state.ts";
import { accessRefused } from "./runners/work.ts";
import { wrapperOffline, type WrapperRow } from "./wrapper-online.ts";

/**
 * A wake that did not finish (a lapsed offer, a failed or lost run) is offered again after a pause, with its inputs
 * still unseen. Each unfinished wake in a row doubles the pause, from
 * LEAD_RETRY_MIN to LEAD_RETRY_MAX minutes, so a launch that keeps failing neither loops nor stops for good. A new post
 * by a trusted member after that wake ended brings the next one forward to LEAD_RETRY_MIN after it:
 * one retry per new post, so still no hot loop.
 */
const LEAD_RETRY_MIN = 5;
const LEAD_RETRY_MAX = 30;
/** Doublings past LEAD_RETRY_MIN that can still fall under LEAD_RETRY_MAX; the count is capped there before `power`. */
const LEAD_RETRY_STEPS = Math.ceil(Math.log2(LEAD_RETRY_MAX / LEAD_RETRY_MIN)) + 1;
/** The Mue-wide lead guide's path in the skill bundle: every lead wake gets it, in place of the worker skill. */
export const LEAD_GUIDE = "skills/mue/LEAD.md";
/** The built-in guide, the seed's copy: a configuration without its own `skills/mue/LEAD.md` still gives every lead one. */
const BUILTIN_LEAD_GUIDE = readFileSync(new URL("../../seed/skills/mue/LEAD.md", import.meta.url), "utf8");
/** The skill bundle a lead wake is handed: the configuration's, with the built-in lead guide when it has none. */
export const leadSkill = (skill: Record<string, string>): Record<string, string> =>
  skill[LEAD_GUIDE] !== undefined ? skill : { ...skill, [LEAD_GUIDE]: BUILTIN_LEAD_GUIDE };
/** How a wake ends when it finished: its run went idle (the conversation parks), or it took `too_long`. */
export const LEAD_DONE = ["lead_idle", "lead_fresh"];
/** How a wake ends when current policy no longer admits it: cancelled, never revived, not held back by the retry pause. */
export const LEAD_REVOKED = "lead_revoked";
/**
 * Ends that hold nothing back and start the count of unfinished wakes again. A person stopped the runner or took it out of
 * the configuration, or a budget stopped it (ADR 0028): nothing failed, and the lead wakes as soon as it may again.
 */
const LEAD_SETTLED = [...LEAD_DONE, LEAD_REVOKED, "runner_stopped", "runner_removed", "budget_spent", "spend_hidden"];

/**
 * When the lead thread `thread`'s next wake may be offered, as a SQL expression: null when nothing holds it back (no
 * wake yet, or the last one ended in one of `LEAD_SETTLED`); else the last wake's end plus the pause for the unfinished wakes
 * in a row since the last that finished, or LEAD_RETRY_MIN after the first post by one of `trusted` (not the lead's
 * own; `byTrusted`) since that end, whichever comes first. A live wake is the caller's to exclude. One rule for the offer and the page.
 */
export const leadRetryAt = (q: Sql | Tx, thread: string, trusted: string[], person: string | null) => q`
  (select case when l.end_reason = any(${LEAD_SETTLED}) then null else least(l.ended_at + least(
            ${LEAD_RETRY_MIN} * power(2, least((select count(*) from claims f where f.thread_id = l.thread_id and f.kind = 'lead' and f.status = 'ended'
              and f.created_at > coalesce((select max(d.created_at) from claims d where d.thread_id = l.thread_id and d.end_reason = any(${LEAD_SETTLED})), '-infinity')),
              ${LEAD_RETRY_STEPS}) - 1),
            ${LEAD_RETRY_MAX}) * interval '1 minute',
          (select min(m.created_at) from messages m where m.thread_id = l.thread_id and m.kind = 'post' and m.created_at > l.ended_at
             and ${byTrusted(q, trusted, person)} and m.author_id <> l.member_id) + ${LEAD_RETRY_MIN} * interval '1 minute') end
   from claims l where l.thread_id = ${thread} and l.kind = 'lead' order by l.created_at desc, l.id desc limit 1)`;

/**
 * Whether a lead's retry pause (`leadRetryAt`) ended after `since`: nothing else tells the lead lane's polls. Only a last wake
 * that ended within the longest pause before `since` can have one that did.
 */
export async function leadRetryDue(q: Sql, snap: Snapshot, since: Date): Promise<boolean> {
  const rows = await q<{ id: string; channel_id: string; lead_id: string | null }[]>`
    select t.id, t.channel_id, p.lead_id from projects p join threads t on t.id = p.lead_thread_id
      join lateral (select c.status, c.end_reason, c.ended_at from claims c where c.thread_id = t.id and c.kind = 'lead' order by c.created_at desc, c.id desc limit 1) l on true
    where not p.paused and l.status = 'ended' and l.end_reason <> all(${LEAD_SETTLED}) and l.ended_at > ${since}::timestamptz - ${LEAD_RETRY_MAX} * interval '1 minute'`;
  for (const r of rows) {
    const ch = snap.channels.get(r.channel_id);
    if (!ch) continue;
    const [due] = await q`select 1 from (select ${leadRetryAt(q, r.id, [...(await trustedIds(q, snap, ch, r.lead_id))], ownAgentPerson(snap, r.lead_id))} at) r where r.at > ${since} and r.at <= now()`;
    if (due) return true;
  }
  return false;
}

/**
 * What a wake was built under (I4b, `claims.lead_trust`): the agent, whether it is an owner or admin agent, the channel
 * and its restriction, and the authors of every input it was given, follow-ups added as they are delivered.
 */
export interface LeadTrust {
  agent: string;
  privileged: boolean;
  channel_id: string;
  restricted: boolean;
  authors: string[];
}

/**
 * The channel a claim is seen through (I1): a lead claim's is its thread's *current* channel, so a `leads:` move
 * never strands its runs or events; `claims.channel_id` only records where the wake started. Other claims keep theirs.
 * Needs claims as `c` and their threads as `t`. Not async on purpose: a fragment is a pending query.
 */
export const claimChannel = (q: Sql | Tx) => q`(case when c.kind = 'lead' then t.channel_id else c.channel_id end)`;

/**
 * A live project `agentId` leads whose lead thread is seen in a sensitive channel: the thread's current channel, as
 * `claimChannel` sees a lead claim, so a move follows. While there is one, the session all that agent's leads share is
 * confined, between wakes too (`sensitiveClaim`). A retired or removed project, another lead, or a
 * channel no longer sensitive lifts it. Null: there is none.
 */
export async function sensitiveLead(q: Sql | Tx, snap: Snapshot, agentId: string): Promise<{ slug: string; ch: Channel } | null> {
  const rows = await q<{ slug: string; channel_id: string }[]>`
    select p.slug, t.channel_id from projects p join threads t on t.id = p.lead_thread_id
    where p.lead_id = ${agentId} and not p.paused order by p.slug`;
  for (const r of rows) {
    const ch = snap.channels.get(r.channel_id);
    if (ch?.sensitive) return { slug: r.slug, ch };
  }
  return null;
}

/**
 * What a confinement's reason may name of the sensitive lead it comes from: its project and channel, only when `actor`
 * may read both now (a lead assignment is not a read grant, ADR 0009). Null: the reason says it generically. The
 * decision itself (`sensitiveLead`, `sensitiveClaim`) never asks this, so it confines whatever the reason may name.
 */
export function namedLead<S extends string | null>(snap: Snapshot, actor: Actor, lead: { slug: S; ch: Channel }): { slug: S; path: string } | null {
  if (!can(snap, actor, "read", lead.ch) || (lead.slug !== null && !planReadable(snap, actor, lead.slug))) return null;
  return { slug: lead.slug, path: lead.ch.path };
}

/**
 * The trusted set (I4) of the lead `leadId`: every member who may post in its channel now, less suspended ones, and for a
 * person's own agent only those who direct it (`directsLead`, ADR 0027). Computed once per
 * channel within one claim transaction, and never reused across transactions.
 */
export async function trustedIds(t: Tx | Sql, snap: Snapshot, ch: Channel, leadId: string | null): Promise<Set<string>> {
  const live = await t<{ id: string }[]>`select id from members where disabled_at is null`;
  return new Set(live.map((r) => r.id).filter((id) => directsLead(snap, id, leadId) && can(snap, { memberId: id, sessionKind: "system" }, "post", ch)));
}

/**
 * Whether post `m` of a lead thread is by one of `trusted` (`trustedIds`). Of a person's own agent (`person`, else null) a
 * chat message, or an edit from chat, is only when it is that person's, as `directsLead` judges it.
 */
const byTrusted = (q: Sql | Tx, trusted: string[], person: string | null) => q`
  (m.author_id = any(${trusted}) and (${person}::text is null or m.author_id = ${person} or (m.via is null and m.edited_via is null)))`;

/** A recorded trust still holds: the same agent, privilege, channel and restriction, and every author still trusted. */
export function trustHolds(rec: LeadTrust | null | undefined, now: Omit<LeadTrust, "authors">, trusted: ReadonlySet<string>): boolean {
  return !!rec && rec.agent === now.agent && rec.privileged === now.privileged && rec.channel_id === now.channel_id
    && rec.restricted === now.restricted && rec.authors.every((a) => trusted.has(a));
}

export interface Admission {
  ch: Channel;
  slug: string;
  trusted: Set<string>;
  /** Whose own agent the lead is (ADR 0027), or null: the one whose chat messages direct it (`byTrusted`). */
  person: string | null;
  now: Omit<LeadTrust, "authors">;
}

/**
 * Whether current policy admits this agent's wake on this lead thread (I3): the one predicate for offer selection,
 * activation and every heartbeat of a live or stale wake. It re-reads the thread, its project and the agent's
 * suspension in the caller's transaction. A claim (`lead_trust` given, even null) must also keep its recorded trust.
 */
export async function leadAdmits(t: Tx, snap: Snapshot, c: { member_id: string; thread_id: string; lead_trust?: LeadTrust | null }): Promise<Admission | null> {
  const r = await admission(t, snap, c);
  return "code" in r ? null : r;
}

/** Why a lead cannot wake, worded for the project page. */
export interface LeadProblem {
  code: string;
  text: string;
}

/** `leadAdmits`, saying which rule refused the wake. */
async function admission(t: Tx, snap: Snapshot, c: { member_id: string; thread_id: string; lead_trust?: LeadTrust | null }): Promise<Admission | LeadProblem> {
  const [row] = await t<{ channel_id: string; lead_of: string | null; lead_id: string | null; paused: boolean | null; concluded: boolean | null; disabled: boolean }[]>`
    select th.channel_id, th.lead_of, p.lead_id, p.paused, p.concluded_at is not null concluded,
           exists (select 1 from members m where m.id = ${c.member_id} and m.disabled_at is not null) disabled
    from threads th left join projects p on p.lead_thread_id = th.id where th.id = ${c.thread_id}`;
  const handle = snap.members.get(c.member_id)?.handle ?? c.member_id;
  if (row?.lead_of && row.concluded) return { code: "concluded", text: "This project is concluded, so its lead no longer wakes." };
  if (!row?.lead_of || row.paused !== false) return { code: "retired", text: "This project is retired." };
  if (row.lead_id !== c.member_id) return { code: "not_lead", text: `@${handle} no longer leads this project.` };
  if (row.disabled) return { code: "lead_suspended", text: `@${handle} is suspended, so it cannot lead.` };
  if (isWorkerClass(snap, c.member_id)) return { code: "lead_fleet", text: `@${handle} is a worker class (fleet:), so it cannot lead. Choose another lead for this project.` };
  const ch = snap.channels.get(row.channel_id);
  if (!ch) return { code: "no_lead_channel", text: "The lead thread's channel no longer exists." };
  // Kill switches, pause and sensitive allow-lists, as for work.
  if (!(await openChannels(t, snap, c.member_id, [ch])).length) return { code: "channel_closed", text: `#${ch.path} is paused, stopped by a kill switch, or sensitive and closed to @${handle}, so the lead cannot wake.` };
  // An owner or admin agent may lead from any channel: its session acts with its role only in a restricted one (`capped`).
  const privileged = isAdmin(snap, c.member_id);
  // Judged as its wake will act (`leadActor`): as a member in an unrestricted channel.
  const self = leadActor(snap, c.member_id, ch.id);
  if (!can(snap, self, "read", ch) || !can(snap, self, "post", ch)) return { code: "lead_no_post", text: `@${handle} may not read and post in #${ch.path}, where its lead thread is.` };
  if (!planReadable(snap, self, row.lead_of)) return { code: "lead_no_project", text: `@${handle} may not read this project.` };
  const trusted = await trustedIds(t, snap, ch, c.member_id);
  const now = { agent: c.member_id, privileged, channel_id: ch.id, restricted: ch.restricted };
  if ("lead_trust" in c && !trustHolds(c.lead_trust, now, trusted)) return { code: "trust_changed", text: "Who may post in the lead channel changed during this wake." };
  return { ch, slug: row.lead_of, trusted, person: ownAgentPerson(snap, c.member_id), now };
}

/**
 * The projects whose agent lead is an owner or admin agent in a lead channel that is not restricted. Its wakes run there, but its session acts as a member (`capped`):
 * its admin verbs are refused, and where a member may not read and post there or read the project it is not admitted:
 * it gets no wakes. This names that consequence, for one agent or all of them.
 */
export async function cappedLeads(q: Sql | Tx, snap: Snapshot, only?: string): Promise<{ slug: string; text: string; ch: Channel }[]> {
  const rows = await q<{ slug: string; lead_id: string; channel_id: string }[]>`
    select p.slug, p.lead_id, t.channel_id from projects p join threads t on t.id = p.lead_thread_id
    where not p.paused and p.lead_id is not null ${only ? q`and p.lead_id = ${only}` : q``} order by p.slug`;
  return rows.flatMap((r) => {
    const m = snap.members.get(r.lead_id);
    const ch = snap.channels.get(r.channel_id);
    if (m?.kind !== "agent" || !isAdmin(snap, r.lead_id) || !ch || ch.restricted) return [];
    const where = `@${m.handle} leads ${r.slug} in #${ch.path}, which is not restricted`;
    // Judged as its wake is admitted (`leadActor`): one that may not read and post there as a member never wakes.
    const self = leadActor(snap, r.lead_id, ch.id);
    const why = !can(snap, self, "read", ch) || !can(snap, self, "post", ch) ? `as a member it may not read and post in #${ch.path}`
      : !planReadable(snap, self, r.slug) ? `as a member it may not read the project` : null;
    return [{ slug: r.slug, ch, text: why ? `${where}; it will get no lead wakes there: its lead acts there as a member, and ${why}.`
      : `${where}; its lead acts there as a member, not as ${m.role === "owner" ? "an owner" : "an admin"}.` }];
  });
}

/**
 * What a configuration merge newly capped, as the merging `actor` may hear of it: `cappedLeads` under `next`, the
 * revision the merge activated, read in its transaction after its changes, less the slugs in `before` (read there before
 * them), and only where that actor, with its own limits (a capped or untrusted claim's), may read the lead channel (I1).
 */
export async function leadsCappedBy(t: Tx, before: ReadonlySet<string>, next: Snapshot, actor: Actor): Promise<string[]> {
  return (await cappedLeads(t, next)).filter((w) => !before.has(w.slug) && can(next, actor, "read", w.ch)).map((w) => w.text);
}

/** What a project's row says of its lead's run; `own_run` is `ownRun`'s. */
export type OwnRun = LeadRun & { hosting?: Hosting | null };
export interface LeadRunRow { lead_id: string | null; lead_template: string | null; lead_model: string | null; lead_effort: string | null; lead_run: LeadRun | null; own_run: OwnRun | null }

/** What the lead of a project `p` was given to run by its person, when it is their own agent (ADR 0027), and how it came to run in the cloud, if it did. */
export const ownRun = (q: Sql | Tx) => q`(select o.run || jsonb_build_object('hosting', o.hosting) from own_agents o where o.agent_id = p.lead_id)`;

/** The lead thread of the newest open conversation that `lead`, a person's own agent, leads: where its person is told something. */
export const newestLed = (q: Sql | Tx, lead: ReturnType<Sql>) => q`(select n.lead_thread_id from projects n where n.lead_id = ${lead} and not n.paused and n.concluded_at is null and n.lead_thread_id is not null order by n.id desc limit 1)`;

/** Whether what a person's own agent was given to run is a cloud run that it may no longer have. */
const hostingOver = (snap: Snapshot, run: OwnRun | null): boolean => !!run && serverRun(runKey(run)) && !stillHosted(snap, run.hosting);

/**
 * A lead's run (ADR 0009, 0023): its lead channel's `run:` (under that channel's reroute, if it has one), under the project's
 * `lead_run` or model and effort, then its template's. A person's own agent runs only what they chose (ADR 0027): null
 * until they did, never the channel's nor its options, since it is their machine and subscription. In the cloud it is one the server offers,
 * under the budget of `own_agents.hosted`, and null once it may not run there any more.
 */
export function leadRun(snap: Snapshot, ch: Channel, p: LeadRunRow): EffectiveRun | null {
  const own = ownAgentPerson(snap, p.lead_id) !== null;
  if (!ch.run || (own && (!p.own_run || hostingOver(snap, p.own_run)))) return null;
  const { run, model, effort } = snap.leadTemplates.get(p.lead_template ?? "default") ?? {};
  const { hosting: _, ...mine } = p.own_run ?? ({} as OwnRun);
  const chosen = effectiveRun(ch.run, [...(own ? [{ name: "own_agent" as const, run: { ...mine, options: {} } }] : []), { name: "project", run: p.lead_run, model: p.lead_model, effort: p.lead_effort }, { name: "template", run, model, effort }]);
  if (!own || !serverRun(chosen.key)) return chosen;
  const { budget: _channel, ...unlimited } = chosen;
  const { max, warn_at } = snap.installation.own_agents!.hosted!.budget;
  return max === "unlimited" ? unlimited : { ...unlimited, budget: { max, ...(warn_at === undefined ? {} : { warn_at }) } };
}

/** What `mue why` and the thread page say of a lead thread's run: the one its next wake gets and the layer that chose it (as `runLayer`), and why it cannot wake, or what it waits for. */
export async function leadThreadRun(t: Tx, snap: Snapshot, th: Pick<ThreadRow, "id">, ch: Channel) {
  const [p] = await t<(LeadRunRow & { lead_thread_id: string | null })[]>`
    select lead_id, lead_thread_id, lead_template, lead_model, lead_effort, lead_run, ${ownRun(t)} own_run from projects p where lead_thread_id = ${th.id}`;
  const run = p?.lead_id && snap.members.get(p.lead_id)?.kind === "agent" ? leadRun(snap, ch, p) : null;
  const reroute = snap.reroutes?.get(ch.id), moved = run?.layer === "channel" && reroute && reroutesChoice(reroute.fields, run.key) ? reroute : null;
  const wrapper = stepEnvironment(run) === undefined ? undefined : await wrapperFor(t, p!.lead_id!, run);
  return {
    environment: environmentView(snap, run, wrapper ? [{ agent: snap.members.get(p!.lead_id!)!.handle, advert: wrapper.adverts }] : []),
    run: run && {
      key: run.key, options: run.options, layer: moved ? ("reroute" as const) : run.layer, workspace: run.workspace, channel_run: effectiveRun(configOf(snap).channels.get(ch.id)!.run!).key, channel_options: configOf(snap).channels.get(ch.id)!.run!.options,
      by: moved ? snap.members.get(moved.by)?.handle ?? moved.by : null, at: moved?.at ?? null, skipped: null,
    },
    ...(p ? await leadRunState(t, snap, p) : { problem: null, waiting: null }),
  };
}

/**
 * A lead's wake as the project page shows it, from its
 * latest wake alone: `waking` (offered, not started), `awake` (started), `idle` (it finished), `stopped` (current
 * policy ended it: `leadRunProblem` says why) or `failed` (it did not finish: `reason` is its end, and `retry_at` when
 * the next one may be offered). Null before the first wake.
 */
export interface LeadWakeState {
  state: "waking" | "awake" | "idle" | "stopped" | "failed";
  at: Date;
  reason: string | null;
  retry_at: Date | null;
}

export async function leadWakeState(q: Sql | Tx, threadId: string, trusted: string[], person: string | null): Promise<LeadWakeState | null> {
  const [c] = await q<{ status: string; end_reason: string | null; created_at: Date; started_at: Date | null; ended_at: Date | null; retry_at: Date | null }[]>`
    select status, end_reason, created_at, started_at, ended_at, ${leadRetryAt(q, threadId, trusted, person)} retry_at
    from claims where thread_id = ${threadId} and kind = 'lead' order by created_at desc, id desc limit 1`;
  if (!c) return null;
  if (c.status === "offered") return { state: "waking", at: c.created_at, reason: null, retry_at: null };
  if (c.status !== "ended") return { state: "awake", at: c.started_at ?? c.created_at, reason: null, retry_at: null };
  if (LEAD_DONE.includes(c.end_reason ?? "")) return { state: "idle", at: c.started_at ?? c.created_at, reason: null, retry_at: null };
  if (c.end_reason === LEAD_REVOKED) return { state: "stopped", at: c.ended_at!, reason: c.end_reason, retry_at: null };
  return { state: "failed", at: c.ended_at!, reason: c.end_reason, retry_at: c.retry_at };
}

export type LeadWrapper = WrapperRow & { runner: string | null; adverts: Partial<Advert> };

/** What takes the agent's leads' wakes, the last heard from first: its permanent wrapper (ADR 0014), never an ephemeral one, and its runner's row (ADR 0028). */
const leadWrappers = (q: Sql | Tx, agentId: string) => q<LeadWrapper[]>`
  select h.runner, h.adverts, h.draining_at, h.pruned_at, h.last_seen_at, m.disabled_at from hosts h join members m on m.id = h.member_id
  where h.member_id = ${agentId} and h.leads and h.pruned_at is null order by h.last_seen_at desc nulls last, h.id`;

/** The agent's own wrapper that takes leads' wakes: on somebody's machine, never a runner's. */
export async function leadWrapper(q: Sql | Tx, agentId: string): Promise<LeadWrapper | undefined> {
  return (await leadWrappers(q, agentId)).find((h) => !h.runner);
}

/** The one that would take a lead's wake on `run`: of an agent with a machine and a runner, the run says which. Else the one to name as not offering it. */
export async function wrapperFor(q: Sql | Tx, agentId: string, run: EffectiveRun | null): Promise<LeadWrapper | undefined> {
  const all = await leadWrappers(q, agentId);
  const cloud = serverRun(run?.key ?? null);
  const offers = all.filter((h) => run && !!h.runner === cloud && h.adverts.runs && runKeysFor(h.adverts as Advert).includes(run.key) && !optionProblem(h.adverts as Advert, run.key, run.options) && !environmentProblem(h.adverts, run) && h.adverts.workspaces?.includes(run.workspace));
  return offers.find((h) => wrapperOffline(h) === null) ?? offers[0] ?? all.find((h) => !!h.runner === cloud) ?? all[0];
}

/**
 * Why a runner (ADR 0028) takes no wake of this lead's, whatever its vendor says, or null: the most access it gives, that
 * nothing of a sensitive channel leaves Mue, and the lead's budget. `leadDue` and `leadRunProblem` both ask here.
 */
async function runnerRefuses(t: Tx, snap: Snapshot, { lead_id: agentId, lead_thread_id: threadId }: { lead_id: string; lead_thread_id: string }, ch: Channel, run: EffectiveRun, h: { runner: string; adverts: Partial<Advert> }): Promise<LeadProblem | null> {
  const handle = snap.members.get(agentId)?.handle ?? agentId;
  if (ch.sensitive || await sensitiveLead(t, snap, agentId)) return { code: "runner_sensitive", text: `@${handle} leads in a sensitive channel, and nothing from one is sent to a cloud account, so runner ${h.runner} does not run its leads.` };
  const r = snap.runners.get(h.runner);
  if (r && run.environment !== undefined && !Object.hasOwn(r.environments, run.environment)) return { code: "environment_not_offered", text: `#${ch.path} asks for environment ${run.environment}, and runner ${h.runner} has ${Object.keys(r.environments).join(", ") || "none"}, so @${handle} does not start.` };
  // A person's own agent runs at the runner's ceiling instead, as it does at its machine's.
  if (run.layer !== "own_agent" && runtimeAboveCap(run.runtime_mode, h.adverts.runtime_mode)) return { code: "runner_access", text: `#${ch.path} asks for runtime_mode ${run.runtime_mode}, and runner ${h.runner} gives at most ${h.adverts.runtime_mode}, so @${handle} does not start.` };
  if (r && accessRefused(r, run.runtime_mode)) return { code: "runner_access", text: `#${ch.path} asks for runtime_mode ${run.runtime_mode}, and runner ${h.runner} gives every session ${r.runtime_mode}, so @${handle} does not start.` };
  const spent = run.budget ? await spentBy(t, snap, threadId, agentId) : 0;
  if (run.budget && spent >= run.budget.max) return { code: "budget_spent", text: `@${handle} has used its budget for this month: ${amount(spent, run.budget.max, run.adapter)}. Your messages wait until next month (UTC), or until ${run.layer === "own_agent" ? "an administrator gives each person more (own_agents.hosted)" : `#${ch.path} gives it more (process.run.budget)`}.` };
  return null;
}

/**
 * Why this project's lead cannot wake now, or null when it can (or nothing is meant to run: no lead, or a person).
 * The same rules as `leadOffer`: admission, then the lead channel's `run:`, then a wrapper of the agent's that is
 * connected and offers that run in that workspace.
 */
export async function leadRunProblem(t: Tx, snap: Snapshot, p: LeadRunRow & { lead_thread_id: string | null }): Promise<LeadProblem | null> {
  return (await leadRunState(t, snap, p)).problem;
}

/** `leadRunProblem`, and what a lead that can wake is `waiting` for: a free slot on its runner, which is no fault. */
export async function leadRunState(t: Tx, snap: Snapshot, p: LeadRunRow & { lead_thread_id: string | null }): Promise<{ problem: LeadProblem | null; waiting: string | null }> {
  const held = await leadHeld(t, snap, p);
  return held?.code === "runner_full" ? { problem: null, waiting: held.text } : { problem: held, waiting: null };
}

async function leadHeld(t: Tx, snap: Snapshot, p: LeadRunRow & { lead_thread_id: string | null }): Promise<LeadProblem | null> {
  if (!p.lead_id || snap.members.get(p.lead_id)?.kind !== "agent") return null;
  const handle = snap.members.get(p.lead_id)?.handle ?? p.lead_id;
  if (!p.lead_thread_id) return { code: "no_lead_thread", text: "This project has no lead channel, so its lead has no conversation to wake in. Choose a lead channel." };
  const adm = await admission(t, snap, { member_id: p.lead_id, thread_id: p.lead_thread_id });
  if ("code" in adm) return adm;
  const person = snap.members.get(ownAgentPerson(snap, p.lead_id) ?? "")?.handle;
  const run = leadRun(snap, adm.ch, p);
  if (!adm.ch.run) return { code: "no_run", text: `#${adm.ch.path} has no run settings (process.run), so its lead can never wake. An administrator adds them to that channel.` };
  if (person && hostingOver(snap, p.own_run)) return { code: "not_hosted", text: `@${handle} may not run in the cloud any more. @${person} can connect a machine${hostedOn(snap) ? ", or ask for it again" : ""}.` };
  // A lead has no worktree of its own, so its channel's `prepare.sh` could only be skipped.
  if (run?.prepares) return { code: "environment_prepares", text: `#${adm.ch.path} asks for environment ${run.environment}, whose prepare.sh runs only in a step's own worktree. A lead has none, so @${handle} does not start. An administrator gives that channel another environment, or takes it off.` };
  const h = await wrapperFor(t, p.lead_id, run);
  // Its row is made by the loop's next pass.
  if (person && run && serverRun(run.key) && !h?.runner) return { code: "runner_offline", text: `@${handle} is being set up in the cloud. Your messages wait a moment.` };
  if (h?.runner && run) return runnerProblem(t, snap, adm, { ...p, lead_id: p.lead_id, lead_thread_id: p.lead_thread_id }, run, { ...h, runner: h.runner });
  // The one online rule (`wrapperOffline`); a wrapper that never connected is no wrapper, one with no runs offers none.
  const off = wrapperOffline(h);
  // To a person, their own agent's wrapper is their machine.
  const box = person ? "machine" : "wrapper";
  if (!h?.last_seen_at || off === "none" || off === "pruned") return { code: "no_wrapper", text: `@${handle} has no ${box} connected, so nothing runs its lead.` };
  if (off === "suspended") return { code: "lead_suspended", text: `@${handle} is suspended, so it cannot lead.` };
  if (off === "draining") return { code: "wrapper_draining", text: `@${handle}'s ${box} is shutting down, so nothing runs its lead.` };
  if (off === "offline") return { code: "wrapper_offline", text: `@${handle}'s ${box} is offline, so nothing runs its lead.` };
  const advert = h.adverts as Advert;
  if (!run) return { code: "run_not_chosen", text: `@${person} has not chosen what @${handle} runs yet, so it does not start.` };
  const chose = run.layer === "own_agent" ? `@${person}` : run.layer === "project" ? "this project" : run.layer === "template" ? "its lead template" : `#${adm.ch.path}`;
  if (off === "no_runs" || !runKeysFor(advert).includes(run.key)) return { code: "run_not_offered", text: `@${handle}'s ${box} does not offer ${run.provider} ${run.model} (${run.effort}), which ${chose} runs this lead with.` };
  const options = optionProblem(advert, run.key, run.options);
  if (options) return { code: "option_not_offered", text: `@${handle}'s ${box} does not offer the options #${adm.ch.path} runs this lead with: ${options}.` };
  if (!advert.workspaces?.includes(run.workspace)) return { code: "workspace_not_offered", text: `@${handle}'s ${box} has no workspace ${run.workspace}, which ${chose} runs this lead in.` };
  if (environmentProblem(advert, run)) return { code: "environment_not_offered", text: `@${handle}'s ${box} does not have environment ${run.environment}, which #${adm.ch.path} asks for (process.run.environment).` };
  return null;
}

/** `leadHeld` for a lead a runner would run (ADR 0028). A computer that is paused, being made or gone is no problem: the next wake sees to it. */
async function runnerProblem(t: Tx, snap: Snapshot, adm: Admission, p: { lead_id: string; lead_thread_id: string }, run: EffectiveRun, h: LeadWrapper & { runner: string }): Promise<LeadProblem | null> {
  const handle = snap.members.get(p.lead_id)?.handle ?? p.lead_id;
  const advert = h.adverts as Advert;
  if (h.disabled_at) return { code: "lead_suspended", text: `@${handle} is suspended, so it cannot lead.` };
  if (!runKeysFor(advert).includes(run.key)) return { code: "run_not_offered", text: `Runner ${h.runner} does not offer ${run.key}, which this lead runs with. It offers ${runKeysFor(advert).join(", ")}.` };
  const options = optionProblem(advert, run.key, run.options);
  if (options) return { code: "option_not_offered", text: `Runner ${h.runner} does not offer the options #${adm.ch.path} runs this lead with: ${options}.` };
  if (!advert.workspaces.includes(run.workspace)) return { code: "workspace_not_offered", text: `Runner ${h.runner} has no workspace ${run.workspace}, which this lead runs in. It has ${advert.workspaces.join(", ")}.` };
  const refuses = await runnerRefuses(t, snap, p, adm.ch, run, h);
  if (refuses) return refuses;
  const row = await runnerRow(t, h.runner);
  const reach = reachability(h, { row, machine: null });
  if (reach === "blocked" && row?.stopped_at) return { code: "runner_stopped", text: `@${handle} cannot start: runner ${h.runner} is stopped. Your messages wait. An administrator can start it again.` };
  if (reach === "blocked") {
    const { why, fix } = blockedText(snap.runners.get(h.runner)?.adapter ?? "", row!.blocked!);
    return { code: "runner_blocked", text: `@${handle} cannot start: ${why}. Your messages wait. ${fix}` };
  }
  if (reach === "offline") return { code: "runner_offline", text: row?.ok_at ? `@${handle} cannot start: runner ${h.runner} has had no answer from its vendor for some minutes. Your messages wait.` : `@${handle} cannot start yet: runner ${h.runner} has not reached its vendor. Your messages wait.` };
  const capacity = snap.runners.get(h.runner)?.capacity ?? null;
  if (capacity !== null && await awakeOn(t, h.runner) >= capacity && await waits(t, p, adm)) return { code: "runner_full", text: `@${handle} is waiting for a free slot: runner ${h.runner} runs at most ${capacity} at once. Your messages wait, and whoever was served longest ago goes next.` };
  return null;
}

/** Whether this lead, not awake, would wake now if its runner had room: `leadDue`'s last two questions. */
async function waits(t: Tx, { lead_id: agentId, lead_thread_id: threadId }: { lead_id: string; lead_thread_id: string }, adm: Admission): Promise<boolean> {
  const [p] = await t<{ due: boolean | null }[]>`
    select p.wake_at <= now() due from projects p where p.lead_thread_id = ${threadId} and not exists (select 1 from claims c where c.thread_id = ${threadId} and c.status <> 'ended')`;
  return !!p && !(await retryHolds(t, threadId, adm)) && (!!p.due || await hasNews(t, agentId, threadId, adm));
}

/** Whether the retry pause after a wake that did not finish still holds this lead back, a new trusted post shortening it. */
const retryHolds = async (t: Tx, threadId: string, adm: Admission): Promise<boolean> =>
  (await t`select 1 from (select ${leadRetryAt(t, threadId, [...adm.trusted], adm.person)} at) r where r.at > now()`).length > 0;
/** Whether its thread holds something new that wakes it. */
const hasNews = async (t: Tx, agentId: string, threadId: string, adm: Admission): Promise<boolean> =>
  (await t`select 1 from messages m where m.thread_id = ${threadId} and ${unseenByLead(t, agentId, threadId, [...adm.trusted], adm.person)} limit 1`).length > 0;

/**
 * Whether a claim may still act, read in `t` against `snap` (ADR 0009): a lead claim only while it has not
 * ended and `leadAdmits` admits its wake; other claims use the ordinary claim rules. For privileged writes that must order with
 * a revocation: a caller holding `config_active` sees every activation and project sync that committed before it.
 */
export async function claimMayAct(t: Tx, snap: Snapshot, claimId: string): Promise<boolean> {
  const [c] = await t<{ status: string; kind: string; member_id: string; thread_id: string; lead_trust: LeadTrust | null }[]>`
    select status, kind, member_id, thread_id, lead_trust from claims where id = ${claimId}`;
  if (c?.kind !== "lead") return true;
  return c.status !== "ended" && !!(await leadAdmits(t, snap, c));
}

/**
 * The lead wake a request of an agent's own session acts in (`Mue-Lead-Wake`): the wrapper starts a lead
 * run with its wake's claim ID beside the agent's session, so the lead's posts record which lead thread's wake made
 * them (`messages.claim_id`), as a claim token did. The server, not the client, vouches for it: it must be a `lead`
 * claim of this same agent that has not ended. A conversation that kept the last wake's ID after it went idle is
 * read as its thread's live wake, when this agent has one there; otherwise the wake is over and the run must stop.
 */
export async function leadWakeOf(ctx: Ctx, memberId: string, claimId: string): Promise<string> {
  const [c] = await ctx.sql<{ id: string; status: string; live: string | null }[]>`
    select c.id, c.status,
           (select l.id from claims l where l.thread_id = c.thread_id and l.kind = 'lead' and l.member_id = c.member_id and l.status <> 'ended'
            order by l.created_at desc, l.id desc limit 1) live
    from claims c where c.id = ${claimId} and c.kind = 'lead' and c.member_id = ${memberId}`;
  if (!c) throw forbidden("Mue-Lead-Wake names no lead wake of yours");
  if (c.status !== "ended") return c.id;
  if (c.live) return c.live;
  throw new Problem(409, "claim_superseded", "This lead wake has ended; stop working on it", { try: "stop" });
}

/**
 * A request of an agent's own session that names a wake (`Mue-Lead-Wake`): the wake it acts in (`leadWakeOf`), and,
 * for the session its leads act with (`leadSession`), the channel that may lift its cap (`capped`). That is the wake's
 * thread's current channel, only while current policy admits the wake (`leadAdmits`, with its trust record, read with
 * the active configuration). A wake not admitted leaves the session capped: it acts as a member.
 */
export async function actInWake(ctx: Ctx, actor: Actor, wake: string): Promise<void> {
  actor.leadWake = await leadWakeOf(ctx, actor.memberId, wake);
  if (!actor.leadSession) return;
  const id = actor.leadWake;
  const admitted = await tx(ctx.sql, async (t) => {
    const [c] = await t<{ member_id: string; thread_id: string; lead_trust: LeadTrust | null }[]>`
      select member_id, thread_id, lead_trust from claims where id = ${id} and kind = 'lead' and status <> 'ended'`;
    return c ? leadAdmits(t, await active(ctx, t, true), c) : null;
  });
  if (admitted) {
    actor.claimChannel = admitted.ch.id;
    actor.leadProject = admitted.slug;
  }
}

/**
 * Messages `m` of a lead thread that wake its lead (I4): the root, as a trigger without text (a new project, or a
 * new lead after a `lead:` change), a feed digest (IDs only, from the server), or a post by a trusted author.
 * Never the lead's own, and never one an earlier finished wake of this agent was given (`lead_inputs`): its prompt was
 * built from it, or its host acknowledged it as a follow-up. No timestamp decides it: a message that commits after an
 * offer was built is not that offer's, however early its `created_at`.
 */
export const unseenByLead = (q: Tx, agentId: string, threadId: string, trusted: string[], person: string | null) => q`
  (m.kind in ('root', 'digest') or (m.kind = 'post' and ${byTrusted(q, trusted, person)})) and ${notGiven(q, agentId, threadId)}`;

/**
 * Messages `m` of a lead thread, not this lead's own, that no finished wake of this agent was given. A post is the
 * lead's own when one of this lead thread's `lead` claims made it, or its agent made it outside any claim: by
 * author alone, one agent leading a parent and its child would never hear the parent's wakes in the child's thread.
 * A lead run's post names its wake (`leadWakeOf`), so its `claim_id` says which lead thread's wake made it.
 * What the thread's wakes were given is read once, not looked up for each message: `lead_inputs` holds only messages of
 * its claim's own thread.
 */
const notGiven = (q: Tx, agentId: string, threadId: string) => q`
  m.kind in ('root', 'post', 'digest')
  and not (m.author_id is not distinct from ${agentId}
           and (m.claim_id is null or exists (select 1 from claims o where o.id = m.claim_id and o.kind = 'lead' and o.thread_id = m.thread_id)))
  and m.id not in (select i.message_id from lead_inputs i join claims w on w.id = i.claim_id
                   where w.thread_id = ${threadId} and w.kind = 'lead' and w.member_id = ${agentId} and w.end_reason = any(${LEAD_DONE}))`;

/** Per server, by lead thread: what the last check that found nothing new was made for, and when. */
const quiet = new WeakMap<Ctx, Map<string, { key: string; at: number }>>();
/** A quiet note is not believed for longer, so one that is wrong delays a message and never loses it. */
const QUIET_MS = 10 * 60_000;

/**
 * The newest `message.posted` event of a thread (exported so a test can read its plan). Bounded and ordered by the
 * row `(thread_id, id)`, the key of the index `events_thread`: with `thread_id = …` and `order by id`, the planner may
 * walk `events_pkey` back through every thread's later events instead, and a quiet thread has the most of those.
 * Ordered by the columns, not the text the ID is selected as.
 */
export const newestPosted = (q: Tx, threadId: string) => q`
  select e.id::text id from events e
  where (e.thread_id, e.id) >= (${threadId}, 0) and (e.thread_id, e.id) <= (${threadId}, 9223372036854775807) and e.kind = 'message.posted'
  order by e.thread_id desc, e.id desc limit 1`;

/**
 * Whether lead thread `threadId` is known to hold nothing new for `reader` (the agent between wakes, or its live wake's
 * claim), so its messages need not be read again: null when it is, else what to call once a full check finds nothing.
 * Only a new message or a newly trusted author can make something new: what a finished wake was given stays given, and
 * an edit changes neither author nor kind. So a note holds while the thread's newest `message.posted` event and the
 * trusted members are the same. Whoever posts in a lead thread locks its row first and emits that event after, so
 * these events commit in the order of their IDs and none can appear behind the newest. That one is read here, before
 * the messages: a post that commits in between is read by the check, or makes the next one a full check.
 */
async function unlessQuiet(ctx: Ctx, t: Tx, threadId: string, reader: string, trusted: string[]): Promise<(() => void) | null> {
  let notes = quiet.get(ctx);
  if (!notes) quiet.set(ctx, (notes = new Map()));
  const [e] = await t<{ id: string }[]>`${newestPosted(t, threadId)}`;
  const key = JSON.stringify([reader, e?.id ?? null, trusted.toSorted()]);
  const was = notes.get(threadId);
  if (was?.key === key && Date.now() - was.at < QUIET_MS) return null;
  // Once committed: a heartbeat's check also counts the acknowledgement its own transaction wrote.
  return () => afterCommit(t, () => notes.set(threadId, { key, at: Date.now() }));
}

/** The feed digests among these messages, folded into one block (ADR 0009), or null when there are none, or nothing in them still holds. */
async function foldOf(t: Tx, snap: Snapshot, agentId: string, channelId: string, ids: string[], leadThread: string): Promise<string | null> {
  if (!ids.length) return null;
  const rows = await t<{ message_id: string; events: FeedEvent[] }[]>`select message_id, events from lead_digests where message_id = any(${ids})`;
  const by = new Map(rows.map((r) => [r.message_id, r.events]));
  const events = ids.flatMap((id) => by.get(id) ?? []);
  const now = await budgetsNow(t, snap, agentId, channelId, events);
  if (!now.length && events.length) return null;
  return foldDigests(now, ids.length, leadThread, now.length < events.length);
}

type LeadCandidate = ThreadRow & LeadRunRow & {
  slug: string; head_sha: string | null;
  wake_due: boolean | null; wake_at: Date | null; wake_note: string | null; wake_by: string | null;
  /** `wake_at` as the database holds it (to the microsecond), which the wake records as the timer it carries. */
  wake_key: string | null;
};

/** A file's last writer at S, trusted or not (I4): its commit's author, joined on repo and SHA; none is untrusted. */
async function writerOf(ctx: Ctx, path: string, at: string, trusted: ReadonlySet<string>): Promise<{ trusted: boolean; author: string | null }> {
  const w = await (await workspace(ctx)).lastWriter(path, at);
  return { trusted: !!w?.author_id && trusted.has(w.author_id), author: w?.author_id ?? null };
}

/**
 * What a wake is given (I4, I5, I10): the project files at its last projected commit S, their text only when their
 * last writer is trusted, and the trusted posts and files; the root body and stored titles never. Returns the full
 * prompt, its step and files, and every author whose text it carries.
 */
async function wakeInput(ctx: Ctx, t: Tx, snap: Snapshot, agentId: string, adm: Admission, th: LeadCandidate, timer: { at: Date; note: string | null } | null, environment: StepEnvironment | null) {
  const repo = await workspace(ctx);
  const at = th.head_sha ?? (await repo.head());
  // Given only what the wake may read as it acts (`leadActor`): an admin agent in an unrestricted channel, as a member.
  const agent = leadActor(snap, agentId, adm.ch.id);
  const yamlPath = `projects/${th.slug}/project.yaml`;
  const notesPath = `projects/${th.slug}/lead.md`;
  const authors = new Set<string>();
  const leftOut: string[] = [];
  const person = snap.members.get(ownAgentPerson(snap, agentId) ?? "")?.handle;
  const outsider = person ? `is neither @${person}, whose own agent you are, nor an installation admin` : `may not post in ${adm.ch.path} now`;
  const vouch = (path: string) => `${person ? `@${person}` : "A member who may post there"} can vouch for it by replacing the whole file with the text they want (\`mue doc-write ${path} --file <file> --base <rev>\`).`;
  let title = th.slug;
  let goal: string | null = null;
  let leadPrompt: string | null = null;
  const yaml = await repo.read(yamlPath, at);
  if (yaml !== null) {
    const w = await writerOf(ctx, yamlPath, at, adm.trusted);
    if (w.trusted) {
      try {
        const decl = parseProject(yaml);
        title = decl.title?.trim() || th.slug;
        goal = decl.goal ?? null;
        leadPrompt = decl.lead_prompt ?? null;
        authors.add(w.author!);
      } catch {
        // A file that no longer parses adds nothing.
      }
    } else {
      leftOut.push(`\`${yamlPath}\` (its title, goal and lead_prompt): its last writer ${outsider}. ${vouch(yamlPath)}`);
    }
  }
  let notes: string | null = null;
  if (!canReadPath(snap, agent, "workspace", notesPath)) {
    leftOut.push(`\`${notesPath}\`: you may not read it under this workspace's path rules. An admin can change that in the path rules (\`taxonomy/tags.yaml\` in the configuration).`);
  } else {
    const text = await repo.read(notesPath, at);
    if (text !== null) {
      const w = await writerOf(ctx, notesPath, at, adm.trusted);
      if (w.trusted) {
        notes = text;
        authors.add(w.author!);
      } else leftOut.push(`\`${notesPath}\`: its last writer ${outsider}. ${vouch(notesPath)}`);
    }
  }
  const trusted = [...adm.trusted];
  // What this wake is given, read first (each statement sees what has committed by then, so nothing read later is
  // missing from it): what no finished wake was given, the posts of authors it does not trust included (they are
  // counted as left out, as before). These are its inputs; anything that commits after this is not, and reaches the
  // wake as a follow-up. Outside context is shown, fenced, but is never direction (ADR 0016's amendment to I4).
  const given = await t<{ id: string; kind: string; author_id: string | null; via: string | null; body: string; trusted: boolean; outside: boolean }[]>`
    select m.id, m.kind, m.author_id, m.via, m.body, (m.kind <> 'post' or ${byTrusted(t, trusted, adm.person)}) trusted, ${outsideContext(t)} outside
    from messages m where m.thread_id = ${th.id} and ${notGiven(t, agentId, th.id)}
    order by m.created_at, m.id`;
  const unseen = given.filter((m) => m.trusted);
  // Feed digests carry no one's text, and stand apart from the members' posts: every unseen one is folded into one
  // block, so they never crowd the posts out of the prompt's window.
  const feed = await foldOf(t, snap, agentId, adm.ch.id, unseen.filter((m) => m.kind === "digest").map((m) => m.id), th.id);
  // Filtered in SQL, before the prompt's own limits: the trusted members' posts, and the outside context in order with them.
  const posts = await t<{ id: string; author_id: string | null; via: string | null; body: string; outside: boolean }[]>`
    select m.id, m.author_id, m.via, m.body, ${outsideContext(t)} outside from messages m
    where m.thread_id = ${th.id} and m.kind = 'post' and (${byTrusted(t, trusted, adm.person)} or ${outsideContext(t)})
    order by m.created_at, m.id`;
  const [left] = await t<{ n: number }[]>`
    select count(*)::int n from messages m where m.thread_id = ${th.id} and ${leftOutPost(t, trusted, adm.person)}`;
  for (const m of posts) if (m.author_id) authors.add(m.author_id);
  const attached = await filesOf(t, posts.map((m) => m.id), trusted);
  // A lead thread lives as long as its project: a wake gets only the files no finished wake of this agent was given,
  // and only those on the posts its prompt shows. A file given before (to a conversation since ended by `too_long`,
  // say) is named on its post with how to fetch it, never sent again; one whose post scrolled out is not sent at all.
  const fresh = new Set(unseen.map((m) => m.id));
  const handle = (id: string) => snap.members.get(id)?.handle ?? id;
  const template = snap.leadTemplates.get(th.lead_template ?? "default");
  const tpl = template ? { name: template.name, title: template.title, body: template.body } : null;
  const also = adm.ch.sensitive ? null : await sensitiveLead(t, snap, agentId);
  const alsoNamed = also && namedLead(snap, agent, also);
  const input: LeadPromptInput = {
    threadId: th.id, channel: adm.ch.path, agentHandle: handle(agentId), project: { slug: th.slug, title, goal, leadPrompt }, template: tpl, notes, leftOut,
    // A sensitive channel's lead writes no workspace content (`sensitiveClaim`), its notes included; nor does any other
    // lead of an agent that leads one there, since all its leads share one session (named only if this agent may read it).
    cannotEditNotes: adm.ch.sensitive ? "sensitive" : also ? (alsoNamed ? { alsoLeads: alsoNamed.slug, channel: alsoNamed.path } : { alsoLeads: null }) : !canEditPath(snap, agent, "workspace", notesPath) ? "path_rules" : !canWriteDoc(snap, agent, notesPath) ? "capped" : false,
    messages: posts.map((m) => m.outside ? outsideMessage(m) : { author: handle(m.author_id!), body: m.body, ...(fresh.has(m.id) ? {} : { files: attached.get(m.id) ?? [] }) }), omitted: left?.n ?? 0, ownAgentOf: person ?? null,
    feed, timer, environment,
  };
  const shown = posts.slice(leadShownFrom(input));
  const files = shown.filter((m) => fresh.has(m.id)).flatMap((m) => attached.get(m.id) ?? []);
  await uploadersOf(t, [...files, ...shown.filter((m) => !fresh.has(m.id)).flatMap((m) => attached.get(m.id) ?? [])], authors);
  // The last finished wake went idle under a trust that still holds: its conversation continues with what is new (I4b).
  const [prev] = await t<{ id: string; member_id: string; end_reason: string; lead_trust: LeadTrust | null }[]>`
    select id, member_id, end_reason, lead_trust from claims where thread_id = ${th.id} and kind = 'lead' and end_reason = any(${LEAD_DONE})
    order by created_at desc, id desc limit 1`;
  let continuation: Offer["continuation"] | undefined;
  if (prev?.member_id === agentId && prev.end_reason === "lead_idle" && trustHolds(prev.lead_trust, adm.now, adm.trusted)) {
    const news = given.filter((m) => m.kind === "post" && (m.outside || (m.trusted && m.author_id !== null)));
    const [skipped] = await t<{ n: number }[]>`
      select count(*)::int n from messages m where m.thread_id = ${th.id} and ${leftOutPost(t, trusted, adm.person)}
        and m.created_at > (select p.created_at from claims p where p.id = ${prev.id})`;
    for (const m of news) if (m.author_id) authors.add(m.author_id);
    for (const a of prev.lead_trust!.authors) authors.add(a);
    const next = { ...input, messages: news.map((m) => m.outside ? outsideMessage(m) : { author: handle(m.author_id!), body: m.body }), omitted: skipped?.n ?? 0 };
    const newFiles = news.slice(leadShownFrom(next, true)).flatMap((m) => attached.get(m.id) ?? []);
    await uploadersOf(t, newFiles, authors);
    continuation = { after: prev.id, prompt: renderLeadContinuation(next), files: newFiles };
  }
  return {
    title, prompt: renderLeadPrompt(input), step: leadFingerprint(input, leadSkill(snap.skill)), files, continuation, authors: [...authors],
    inputs: given.map((m) => m.id),
  };
}

/**
 * Messages `m` that are outside context (ADR 0016): text a chat connector took in that no member vouches for, posted
 * by the system as untrusted. A wake shows it, fenced, in order with the members' posts; it never wakes the lead
 * (`unseenByLead`) and never counts as direction (I4, as ADR 0016 amends it).
 */
const outsideContext = (q: Tx) => q`(m.kind = 'post' and m.author_kind = 'system' and m.trust = 'untrusted')`;

/** Posts `m` a wake leaves out: a member's that `byTrusted` does not take, as when its author may not post in the lead channel now (I4). */
const leftOutPost = (q: Tx, trusted: string[], person: string | null) => q`m.kind = 'post' and m.author_kind = 'member' and not ${byTrusted(q, trusted, person)}`;

/** A wake's entry for outside context: named by the connector it came through, its stored body fenced again by the prompt. */
const outsideMessage = (m: { via: string | null; body: string }) => ({ author: m.via ?? "an outside source", body: m.body, outside: true });

/** Add the uploaders of these files to `authors`. A file the server stored for nobody (an email's, ADR 0019) adds none. */
async function uploadersOf(t: Tx, files: FileMeta[], authors: Set<string>): Promise<void> {
  if (!files.length) return;
  for (const r of await t<{ uploader_id: string }[]>`select uploader_id from files where id = any(${files.map((f) => f.id)}) and uploader_id is not null`) authors.add(r.uploader_id);
}

/**
 * The first of this agent's lead threads to wake: admitted now (I3), with something new it may read, and a run and
 * workspace this wrapper offers. Candidates are this agent's lead threads only, with no limit before the run and
 * workspace filter (I7). `lock` holds the wrapper's row and the threads for the offer that follows.
 */
async function leadDue(ctx: Ctx, t: Tx, { memberId: agentId, hostId }: HostRef, lock: boolean) {
  const snap = await active(ctx, t, lock);
  if (!snap.members.has(agentId)) throw notFound("agent");
  // A draining host gets no new wake; a live one continues (draining is not part of admission).
  const [h] = await t<{ adverts: Partial<Advert>; draining_at: Date | null; leads: boolean; runner: string | null }[]>`select adverts, draining_at, leads, runner from hosts where id = ${hostId} and pruned_at is null ${lock ? t`for update` : t``}`;
  if (!h || !h.leads || h.draining_at || !h.adverts.runs) return null;
  const advert = h.adverts as Advert;
  const holds = await heldProviders(t, await holderOf(t, hostId));
  const runs = runKeysFor(advert).filter((k) => !holds.some((x) => k.startsWith(`${x.provider}:`)));
  const candidates = await t<LeadCandidate[]>`
    select t.*, p.slug, p.head_sha, p.lead_id, p.lead_template, p.lead_model, p.lead_effort, p.lead_run, ${ownRun(t)} own_run,
           p.wake_at <= now() wake_due, p.wake_at, p.wake_at::text wake_key, p.wake_note, p.wake_by
    from threads t join projects p on p.lead_thread_id = t.id
    where t.state = 'lead' and p.lead_id = ${agentId} and not p.paused
      and not exists (select 1 from claims c where c.thread_id = t.id and c.status <> 'ended')
    order by t.updated_at, t.id
    ${lock ? t`for no key update of t skip locked` : t``}`;
  for (const th of candidates) {
    const adm = await leadAdmits(t, snap, { member_id: agentId, thread_id: th.id });
    const run = adm ? leadRun(snap, adm.ch, th) : null;
    if (!adm || !run || !runs.includes(run.key) || optionProblem(advert, run.key, run.options) || !advert.workspaces.includes(run.workspace) || run.prepares || environmentProblem(advert, run)) continue;
    // A cloud run is a runner's, whatever a wrapper says it offers, and nothing else is.
    if (serverRun(run.key) !== !!h.runner) continue;
    if (h.runner && await runnerRefuses(t, snap, { lead_id: agentId, lead_thread_id: th.id }, adm.ch, run, { runner: h.runner, adverts: h.adverts })) continue;
    if (await retryHolds(t, th.id, adm)) continue;
    // Something new wakes the lead, and so does the timer it set itself (`mue lead-wake`).
    if (!th.wake_due) {
      const nothing = await unlessQuiet(ctx, t, th.id, agentId, [...adm.trusted]);
      if (!nothing) continue;
      if (!(await hasNews(t, agentId, th.id, adm))) {
        nothing();
        continue;
      }
    }
    // A person's own agent (ADR 0027) runs at its machine's or runner's runtime_mode when the channel asks for more, instead of refusing.
    const own = run.layer === "own_agent" && runtimeAboveCap(run.runtime_mode, advert.runtime_mode);
    return { snap, th, adm, advert, run: own ? { ...run, runtime_mode: advert.runtime_mode! } : run };
  }
  return null;
}

/**
 * A lead's next wake (ADR 0009): `leadDue`'s thread, run as `leadRun` says: the leads channel's `run:` under the
 * project's, then the template's settings. After a wake that went idle under a trust that still holds, the offer
 * carries a continuation; otherwise the wrapper starts a fresh conversation and releases the parked one.
 */
export async function leadOffer(ctx: Ctx, host: HostRef | string): Promise<Offer | null> {
  const ref = hostRefOf(host);
  const { memberId: agentId, hostId } = ref;
  // Most polls find nothing: they look without a lock, so they never wait on the work lane's lock of the wrapper's row.
  if (!(await tx(ctx.sql, (t) => leadDue(ctx, t, ref, false)))) return null;
  return tx(ctx.sql, async (t) => {
    const due = await leadDue(ctx, t, ref, true);
    if (!due) return null;
    const { snap, th, adm, run } = due;
    const environment = claimEnvironment(snap, run, due.advert);
    // The wake carries a due timer (`claims.lead_timer_at`); it is spent only when a wake that carried it finishes
    // (endClaim), so one that lapses or fails is offered again with it. Its note enters the prompt only from someone
    // the lead trusts now (I4).
    const timer = th.wake_due ? { at: th.wake_at!, note: th.wake_by && adm.trusted.has(th.wake_by) ? th.wake_note : null } : null;
    const wake = await wakeInput(ctx, t, snap, agentId, adm, th, timer, environment);
    const trust: LeadTrust = { ...adm.now, authors: [...new Set([...wake.authors, ...(timer?.note && th.wake_by ? [th.wake_by] : [])])] };
    const cid = newId("cl");
    await t`insert into claims (id, thread_id, channel_id, member_id, host_id, kind, staged, status, offered_until, secrets, config_rev, run_key, run_workspace, reroute_id, lead_trust, lead_timer_at, environment, environment_hash, environment_running)
            values (${cid}, ${th.id}, ${adm.ch.id}, ${agentId}, ${hostId}, 'lead', false, 'offered', now() + ${OFFER}::interval, ${[] as string[]},
                    ${snap.rev}, ${run.key}, ${run.workspace}, ${run.layer === "channel" ? snap.reroutes?.get(adm.ch.id)?.id ?? null : null}, ${t.json(trust as never)}, ${timer ? th.wake_key : null}::text::timestamptz,
                    ${environment?.name ?? null}, ${environment?.hash ?? null}, ${environment?.running ?? null})`;
    if (wake.inputs.length) await t`insert into lead_inputs (claim_id, message_id) select ${cid}, unnest(${wake.inputs}::text[])`;
    await emit(t, { kind: "claim.offered", thread_id: th.id, channel_id: adm.ch.id, claim_id: cid, actor_id: agentId, payload: { host: hostId, lead: th.slug } });
    const tr = runTranscript(adm.ch, adm.ch);
    // No claim token: the lead acts with its agent's own CLI session, which its wrapper holds
    // (`host.agent_session`). The claim stays the server's record of the wake: its inputs, its run, idle and retry.
    return {
      claim_id: cid, claim_token: null, status: "offered", offered_until: null,
      thread: { id: th.id, title: `Lead: ${wake.title}`, channel: adm.ch.id, channel_path: adm.ch.path, config_rev: snap.rev, trust: th.trust, sensitive: tr.sensitive, transcript: tr.level },
      prompt: wake.prompt, run: { workspace: run.workspace, provider: run.provider, model: run.model, effort: run.effort, ...offeredOptions(run), worktree: false, ...(run.runtime_mode ? { runtime_mode: run.runtime_mode } : {}), ...(run.environment !== undefined ? { environment: run.environment } : {}) },
      skill: leadSkill(snap.skill), secrets: [], files: wake.files, step: wake.step,
      ...(wake.continuation ? { continuation: wake.continuation } : {}),
      lead: { project: th.slug },
    } satisfies Offer;
  });
}

/**
 * Follow-ups for a lead's wake (I4): trusted posts and feed digests only, filtered before the limit, that neither this
 * wake (its prompt, or a follow-up its host acknowledged) nor an earlier finished one was given: a message that
 * committed after the offer read its inputs is one, whatever its `created_at`. It stays one until acknowledged.
 * Their authors, and their files' uploaders, are recorded in the claim's trust as they are delivered; a digest
 * has none.
 */
export async function leadFollowUps(ctx: Ctx, t: Tx, c: ClaimRow, adm: Admission) {
  const trusted = [...adm.trusted];
  const nothing = await unlessQuiet(ctx, t, c.thread_id, c.id, trusted);
  if (!nothing) return [];
  const follow = await t<{ id: string; author_id: string | null; body: string }[]>`
    select m.id, m.author_id, m.body from messages m
    where m.thread_id = ${c.thread_id} and m.kind in ('post', 'digest') and (m.claim_id is distinct from ${c.id})
      and ${unseenByLead(t, c.member_id, c.thread_id, trusted, adm.person)}
      and not exists (select 1 from lead_inputs i where i.claim_id = ${c.id} and i.message_id = m.id)
    order by m.created_at, m.id limit 10`;
  if (!follow.length) nothing();
  const files = await filesOf(t, follow.map((f) => f.id), trusted);
  if (follow.length) {
    const authors = new Set(c.lead_trust?.authors ?? []);
    for (const f of follow) if (f.author_id) authors.add(f.author_id);
    await uploadersOf(t, follow.flatMap((f) => files.get(f.id) ?? []), authors);
    await t`update claims set lead_trust = ${t.json({ ...c.lead_trust!, authors: [...authors] } as never)} where id = ${c.id}`;
  }
  return follow.map((f) => ({ id: f.id, author: f.author_id ?? "system", body: f.body, files: files.get(f.id) ?? [] }));
}

/**
 * A lead claim its host may still act for (I11): this host's, `lead`, within its offer or lease, and admitted now.
 * Files go through it; a lead claim gets no secrets.
 */
export async function liveLeadClaim(ctx: Ctx, hostId: string, claimId: string): Promise<{ thread_id: string; trusted: string[] }> {
  return tx(ctx.sql, async (t) => {
    const [c] = await t<(ClaimRow & { live: boolean })[]>`
      select c.*, ((c.status = 'active' and c.lease_until > now()) or (c.status = 'offered' and c.offered_until > now())) live
      from claims c where c.id = ${claimId}`;
    if (!c || c.host_id !== hostId) throw notFound("claim");
    if (c.kind !== "lead" || !c.live) throw forbidden("only a live lead wake acts for its lead thread");
    const adm = await leadAdmits(t, await active(ctx, t), c);
    if (!adm) throw forbidden("current policy no longer admits this lead's wake");
    return { thread_id: c.thread_id, trusted: [...adm.trusted] };
  });
}
