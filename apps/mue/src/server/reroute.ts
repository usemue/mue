// Channel reroutes (ADR 0023): `mue reroute` sends one channel's work to other agents, on another run or prompt, until it
// is lifted. A reroute is a layer over the configuration (`overlay`): `active` and `pinnedFor` read every channel under
// it, whatever revision a thread is pinned to. What is stored on a thread that has not started (its run key and
// workspace, which offers match on) is written again at each set and lift; a claim keeps what it started with.
import { admissionOf, can, holds, isChannelAdmin, mayReroute, opensToLead, overrideReaches, ownAgentPerson, ownAgentSkips, ownerAgents, planReadable, refuse, visible, workScopeReaches, type Actor } from "../domain/access.ts";
import type { Channel, Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound, type Problem } from "../domain/problem.ts";
import { configOf, onModel, optionsAlone, overlay, PROMPT_BUDGET, rerouteChanges, rerouteChannel, RerouteFields, reroutedRun, reroutesRun, spentOn, withReroute, type Reroute, type RerouteChange, type StoredFields } from "../domain/reroute.ts";
import { modelOf, optionsByModel, optionsText, runKeysFor, type RunOptions, withOptions } from "../domain/run-key.ts";
import { readRun } from "../domain/runs.ts";
import { RUNTIME_MODES, runtimeAboveCap } from "../domain/runtime-mode.ts";
import { decode } from "../schema/config.ts";
import { active, ownerRunWarnings, pinnedFor, snapshotFor } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { leadRun, leadRunProblem, ownRun, type LeadRunRow } from "./leadlane.ts";
import { offeredKeys, offeringAdverts, optionsRefused, startedKeys, takesStep, threadRun } from "./override.ts";
import { scrubberForClaim, scrubJson } from "./secrets.ts";
import { wrapperOffline, type WrapperRow } from "./wrapper-online.ts";
import { admitsAgent, clearAffinity, isTerminal, movedOff, type Advert, type ThreadRow } from "./work.ts";

interface RerouteRow { id: string; channel_id: string; fields: StoredFields; reason: string; by_id: string; lead_project: string | null; created_at: Date; until: Date | null }

const ofRow = (r: RerouteRow): Reroute => ({
  id: r.id, channel: r.channel_id, fields: r.fields, reason: r.reason, by: r.by_id, lead: r.lead_project, at: r.created_at.toISOString(), until: r.until?.toISOString() ?? null,
});

// ---- reading ----------------------------------------------------------------------------------

const NONE: ReadonlyMap<string, Reroute> = new Map();

/** The active reroutes, given `config_active.reroutes`: read from the table only when that says they changed. */
export async function activeReroutes(ctx: Ctx, q: Sql | Tx, at: string | null): Promise<ReadonlyMap<string, Reroute>> {
  if (!at) return NONE;
  if (ctx.reroutes?.at === at) return ctx.reroutes.list;
  // In one statement with the ID they are kept under, so what a set or a lift commits meanwhile is never kept as `at`'s.
  const rows = await q<(RerouteRow & { at: string | null })[]>`
    select a.reroutes at, r.id, r.channel_id, r.fields, r.reason, r.by_id, r.lead_project, r.created_at, r.until
    from config_active a join channel_reroutes r on r.lifted_at is null order by r.channel_id`;
  if (!rows[0]?.at) return NONE;
  const list = new Map(rows.map((r) => [r.channel_id, ofRow(r)]));
  ctx.reroutes = { at: rows[0].at, list };
  return list;
}

/** Each revision under one set of reroutes, worked out once. */
const overlaid = new WeakMap<ReadonlyMap<string, Reroute>, Map<string, Snapshot>>();

/** A configured revision under these reroutes; the revision itself when there are none. */
export function under(snap: Snapshot, reroutes: ReadonlyMap<string, Reroute> | undefined): Snapshot {
  if (!reroutes?.size) return snap;
  const by = overlaid.get(reroutes) ?? new Map<string, Snapshot>();
  overlaid.set(reroutes, by);
  const hit = by.get(snap.rev);
  if (hit) return hit;
  const out = overlay(snap, reroutes);
  by.set(snap.rev, out);
  return out;
}

/** The reroute a thread's last claim was offered under, or null. */
async function claimReroute(q: Sql | Tx, threadId: string): Promise<Reroute | null> {
  const [r] = await q<(RerouteRow & { id: string | null })[]>`
    select r.* from claims c left join channel_reroutes r on r.id = c.reroute_id
    where c.thread_id = ${threadId} and c.kind <> 'human' order by c.created_at desc, c.id desc limit 1`;
  return r?.id ? ofRow(r) : null;
}

/** `snap` as a claim offered under reroute `id` (null: none) in `channelId` sees it: what it started with holds until it ends, but for an agent configuration no longer admits (`standing`). */
export async function claimSnapshot(q: Sql | Tx, snap: Snapshot, channelId: string, id: string | null): Promise<Snapshot> {
  if ((snap.reroutes?.get(channelId)?.id ?? null) === id) return snap;
  const [r] = id ? await q<RerouteRow[]>`select * from channel_reroutes where id = ${id}` : [];
  const base = configOf(snap), ch = base.channels.get(channelId), was = r ? ofRow(r) : null;
  return withReroute(snap, channelId, was && ch ? standing(base, ch, was) : was);
}

/**
 * `snap` as this thread's run sees it: work that has not started, under its channel's reroute now; a claimed or finished
 * thread, under the one its last claim was offered under.
 */
export async function threadSnapshot(q: Sql | Tx, snap: Snapshot, th: Pick<ThreadRow, "id" | "channel_id" | "state">): Promise<Snapshot> {
  return th.state === "claimed" || isTerminal(th.state) ? withReroute(snap, th.channel_id, await claimReroute(q, th.id)) : snap;
}

/**
 * The reroute a thread's run is under in `snap` (`threadSnapshot`), for `mue why` and its page: it may have chosen its run, agents
 * and prompt. What it changes of the run is said of the run the thread is pinned to (a lead's is its channel's now); null
 * when that leaves nothing.
 */
export async function threadReroute(ctx: Ctx, snap: Snapshot, th: Pick<ThreadRow, "channel_id" | "config_rev" | "lead_of">) {
  const r = snap.reroutes?.get(th.channel_id), was = configOf(snap).channels.get(th.channel_id);
  if (!r) return null;
  const pin = th.lead_of ? undefined : (await snapshotFor(ctx, th.config_rev)).channels.get(th.channel_id);
  if (!was || !pin?.process.run) return rerouteView(snap, r);
  const view = rerouteView(snap, r, { ...was, process: { ...was.process, run: pin.process.run }, run: pin.run, runKey: pin.runKey, runWorkspace: pin.runWorkspace });
  return view.changes.length ? view : null;
}

/** A reroute as the pages and the CLI show it: who, why, until when, and what it changes on its channel (`was`, as configured). */
export function rerouteView(snap: Snapshot, r: Reroute, was = configOf(snap).channels.get(r.channel)) {
  const base = configOf(snap);
  return {
    id: r.id, channel: { id: r.channel, path: was?.path ?? r.channel }, reason: r.reason, by: snap.members.get(r.by)?.handle ?? r.by, at: r.at, until: r.until,
    changes: was ? changesOf(base, was, r) : [], prompt: r.fields.prompt ?? null, prompt_add: r.fields.prompt_add ?? null,
  };
}

const changesOf = (base: Snapshot, was: Channel, r: Reroute): RerouteChange[] =>
  rerouteChanges(was, rerouteChannel(base, was, r.fields), r.fields, workAgents(base, was), (id) => base.members.get(id)?.handle ?? id);

/** The agents that hold `work` in a channel, by member ID. */
const workAgents = (snap: Snapshot, ch: Channel): string[] => [...snap.members.values()].filter((m) => m.kind === "agent" && holds(snap, m.id, "work", ch)).map((m) => m.id);

/** `mue reroute`: the active reroutes of the channels you see, and whether you may lift each. */
export async function listReroutes(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  return [...(snap.reroutes?.values() ?? [])].flatMap((r) => {
    const ch = snap.channels.get(r.channel);
    return ch && visible(snap, actor, ch) ? [{ ...rerouteView(snap, r), can_lift: !!mayReroute(snap, actor, ch) }] : [];
  });
}

// ---- who, and what may be asked ---------------------------------------------------------------

function channelAt(snap: Snapshot, actor: Actor, ref: string): Channel {
  const ch = snap.channels.get(ref) ?? snap.channels.get(snap.byPath.get(ref) ?? "");
  if (!ch || !visible(snap, actor, ch)) throw notFound("channel");
  return ch;
}

/** As what the actor may reroute `ch` (`mayReroute`), or the refusal. */
function rightTo(snap: Snapshot, actor: Actor, ch: Channel): "admin" | "lead" {
  const as = mayReroute(snap, actor, ch);
  if (as) return as;
  if (actor.claimChannel === ch.id) throw forbidden(`${ch.path} is the channel this ${actor.leadSession ? "wake" : "claim"} works in: it never reroutes it. Ask a channel admin`);
  throw refuse(snap, actor, `rerouting ${ch.path}, or lifting its reroute, needs a channel admin${ch.ops.reroute === "lead" ? `, or the lead of ${ch.project ? `project ${ch.project}` : "a project"} in its wake` : " (ops.reroute: lead opens it to project leads)"}`, ch);
}

/** Why no reroute may be on this channel at all, or null. */
function closed(ch: Channel): Problem | null {
  if (ch.ops.run_override === "deny") return conflict("override_denied", `${ch.path} takes no run override and no reroute (ops.run_override: deny)`);
  if (!ch.process.run && !ch.process.script) return conflict("nothing_to_run", `no agent runs in ${ch.path}: there is nothing to reroute`);
  return null;
}

/** `r` with only the agents that configuration still admits to its channel, judged as when it was set: a lead's are in `work` or `overflow`. */
function standing(base: Snapshot, ch: Channel, r: Reroute): Reroute {
  const agents = r.fields.agents?.filter((id) => base.members.get(id)?.kind === "agent" && !keepsOut(base, ch, id) && (r.lead === null || overrideReaches(base, id, ch)));
  return agents && agents.length < r.fields.agents!.length ? { ...r, fields: { ...r.fields, agents } } : r;
}

/**
 * What stands of a reroute in this configuration (`standing`), or null when nothing does: the channel is gone, takes none,
 * no longer runs what it changed (a script, or for option changes alone another model) or has none of its agents left; or a lead set it, and the channel no longer opens to
 * that project's lead, or gives less access than it took.
 */
function settled(base: Snapshot, r: Reroute): Reroute | null {
  const ch = base.channels.get(r.channel), f = r.fields;
  if (!ch || closed(ch)) return null;
  if (!ch.process.run && (reroutesRun(f) || f.prompt !== undefined || f.prompt_add !== undefined)) return null;
  if (ch.process.run && spentOn(f, ch.process.run)) return null;
  if (r.lead !== null && (!opensToLead(ch, r.lead) || raisesMode(ch, f))) return null;
  const now = standing(base, ch, r);
  return now.fields.agents?.length === 0 ? null : now;
}

/** The longest note `--prompt-add` takes: it is paid for by the thread's own text in the prompt. */
const NOTE_MAX = 2048;

/** What was asked, checked against the channel as configured, with its agents as member IDs. */
function readFields(base: Snapshot, ch: Channel, input: unknown): StoredFields {
  let f: StoredFields;
  try {
    f = decode(RerouteFields, input);
  } catch (e) {
    throw invalid("bad_reroute", (e as Error).message.replace(/^SchemaError\(|\)$/g, ""));
  }
  if (!Object.keys(f).length) throw invalid("missing_field", "say what to change: a run, its options, a workspace, a worktree, a runtime_mode, agents, a prompt, max_concurrent or runs_on");
  if (!ch.process.run && (reroutesRun(f) || f.prompt !== undefined || f.prompt_add !== undefined || f.runs_on)) {
    throw invalid("script_channel", `${ch.path} runs a script: only its agents and max_concurrent can change`);
  }
  if (ch.process.run && reroutesRun(f)) {
    f = onModel(f, ch.process.run);
    const { problems } = readRun(reroutedRun(ch.process.run, f), "run");
    if (problems.length) throw invalid("bad_run", problems.join("; "));
    if (f.runtime_mode !== undefined && !(RUNTIME_MODES as readonly string[]).includes(f.runtime_mode)) throw invalid("bad_run", `runtime_mode is one of ${RUNTIME_MODES.join(", ")}`);
  }
  if (f.max_concurrent !== undefined && (!Number.isSafeInteger(f.max_concurrent) || f.max_concurrent < 1)) throw invalid("bad_field", "max_concurrent is a whole number of at least 1: to stop a channel, pause it");
  if (f.prompt !== undefined && f.prompt_add !== undefined) throw invalid("bad_field", "replace the prompt or add a note to it, not both");
  for (const k of ["prompt", "prompt_add"] as const) if (f[k] !== undefined && !f[k].trim()) throw invalid("bad_field", `${k} is empty`);
  const room = Math.max(PROMPT_BUDGET, ch.process.prompt_budget ?? PROMPT_BUDGET);
  if (Buffer.byteLength(f.prompt ?? "") > room) throw invalid("bad_field", `the prompt is over ${room} bytes, what this channel's runs are shown of one`);
  if (Buffer.byteLength(f.prompt_add ?? "") > NOTE_MAX) throw invalid("bad_field", `a note is at most ${NOTE_MAX} bytes: replace the prompt instead`);
  if (!f.agents) return f;
  if (!f.agents.length) throw invalid("bad_field", "name at least one agent: to stop a channel, pause it");
  const agents = [...new Set(f.agents.map((h) => {
    const handle = h.replace(/^@/, ""), id = base.byHandle.get(handle);
    if (!id || base.members.get(id)?.kind !== "agent") throw invalid("bad_agent", `@${handle} is not an agent`);
    const why = keepsOut(base, ch, id);
    if (why) throw conflict("agent_not_admitted", `@${handle} ${why}`);
    return id;
  }))];
  return { ...f, agents };
}

/** Why an agent cannot stand in on a channel, or null. One in its `work` or `overflow` already may work there. */
function keepsOut(base: Snapshot, ch: Channel, id: string): string | null {
  if (!admitsAgent(ch, base.members.get(id)!.handle)) return `is not on ${ch.path}'s allow-list (ops.agents, a sensitive channel)`;
  if (ownAgentPerson(base, id) !== null && !overrideReaches(base, id, ch)) return `is a person's own agent: it works in ${ch.path} only where a work or overflow grant names it`;
  if (!workScopeReaches(base, id, ch)) return `does not take work from ${ch.path} (its work_filter)`;
  if (!overrideReaches(base, id, ch) && !can(base, { memberId: id, sessionKind: "claim", claimChannel: ch.id }, "read", ch)) return `cannot read ${ch.path}`;
  return null;
}

/** What a project lead may not do that a channel admin may. */
function leadLimits(base: Snapshot, ch: Channel, f: RerouteFields): void {
  const outside = (f.agents ?? []).filter((id) => !overrideReaches(base, id, ch));
  if (outside.length) throw forbidden(`a project lead picks agents from ${ch.path}'s work and overflow only, not ${outside.map((id) => `@${base.members.get(id)!.handle}`).join(", ")}: ask a channel admin`);
  if (raisesMode(ch, f)) throw forbidden(`a project lead does not raise runtime_mode above the channel's (${ch.run?.runtime_mode ?? "not set: the wrapper's"}): ask a channel admin`);
}

/** Whether a reroute asks for a runtime_mode above the one configured in `ch`. */
const raisesMode = (ch: Channel, f: RerouteFields): boolean => f.runtime_mode !== undefined && (!ch.run?.runtime_mode || !!runtimeAboveCap(f.runtime_mode, ch.run.runtime_mode));

/** `refuses`: it offers the run, and not with these options. */
interface AgentOffer { handle: string; offers: boolean; offline: string | null; runs: string[]; refuses?: string }
type Wrapper = WrapperRow & { member_id: string; leads: boolean; runner: string | null; adverts: Partial<Advert> };

/** The wrappers of these agents, offline ones too: they come back. */
const wrappersOf = (t: Tx | Sql, agents: string[]) => t<Wrapper[]>`
  select h.member_id, h.leads, h.runner, h.adverts, h.draining_at, h.pruned_at, h.last_seen_at, m.disabled_at from hosts h join members m on m.id = h.member_id
  where h.member_id = any(${agents}) and h.pruned_at is null`;

const advertsOf = (ws: Wrapper[]): Advert[] => ws.filter((w) => !w.disabled_at && w.adverts?.runs).map((w) => w.adverts as Advert);

interface AskedRun { key: string; workspace: string; runtime_mode?: string | undefined; options: RunOptions }

/** The adverts a run could start on: in its workspace, within their runtime_mode ceiling. */
const startsOn = (ws: Wrapper[], run: AskedRun): Advert[] =>
  advertsOf(ws).filter((a) => (run.workspace === "_none" || a.workspaces?.includes(run.workspace)) && !runtimeAboveCap(run.runtime_mode, a.runtime_mode));

/** What one agent's wrappers offer for `run` where it runs (`startsOn`), and whether one offers that run with its options. */
function offerOf(ws: Wrapper[], run: AskedRun): Omit<AgentOffer, "handle"> {
  const states = ws.map((w) => wrapperOffline(w)), adverts = startsOn(ws, run);
  const runs = [...new Set(adverts.flatMap(startedKeys).filter((k) => (k === "script") === (run.key === "script")))].sort();
  const refuses = optionsRefused(adverts, run.key, run.options);
  return { offers: runs.includes(run.key) && !refuses, offline: states.includes(null) ? null : states[0] ?? "none", runs, ...(refuses ? { refuses } : {}) };
}

const runOf = (ch: Channel): AskedRun => ({ key: ch.runKey ?? "", workspace: ch.runWorkspace, runtime_mode: ch.run?.runtime_mode, options: ch.run?.options ?? {} });
const byHandle = (a: { handle: string }, b: { handle: string }): number => a.handle.localeCompare(b.handle);

/** The rows of these agents that take a channel's work: a cloud runner's only where it takes the step (ADR 0028). */
async function workRows(t: Tx | Sql, snap: Snapshot, ch: Channel, agents: string[]): Promise<Wrapper[]> {
  const out: Wrapper[] = [];
  for (const r of await wrappersOf(t, agents)) if (!r.runner || await takesStep(t, snap, r.runner, r.member_id, ch, ch)) out.push(r);
  return out;
}

/** What each of a channel's agents offers for its runs (`offerOf`). */
async function agentOffers(t: Tx | Sql, snap: Snapshot, ch: Channel, agents: string[]): Promise<AgentOffer[]> {
  const rows = await workRows(t, snap, ch, agents);
  return agents.map((id) => ({ handle: snap.members.get(id)!.handle, ...offerOf(rows.filter((r) => r.member_id === id), runOf(ch)) })).sort(byHandle);
}

/** The live projects led by an agent from a channel. */
async function ledFrom(t: Tx | Sql, snap: Snapshot, ch: Channel) {
  const rows = await t<(LeadRunRow & { slug: string; lead_id: string; lead_thread_id: string })[]>`
    select p.slug, p.lead_id, p.lead_thread_id, p.lead_template, p.lead_model, p.lead_effort, p.lead_run, ${ownRun(t)} own_run from projects p join threads t on t.id = p.lead_thread_id
    where t.channel_id = ${ch.id} and not p.paused and p.lead_id is not null order by p.slug`;
  return rows.filter((p) => snap.members.get(p.lead_id)?.kind === "agent");
}

interface LeadOffer extends AgentOffer {
  /** Its project, for whoever may read it. */
  project: string | null;
  /** Why it could not wake (`leadRunProblem`), or null. */
  why: string | null;
}

/**
 * The leads whose run a reroute changes, `now` being the channel under it in `next`: those with no run of their own, those
 * whose own is the channel's model where it changes the options, and where it moves the workspace, every one. Only a wrapper that takes leads' wakes counts, and as in their offer no
 * runtime_mode ceiling does.
 */
async function leadOffers(t: Tx, actor: Actor, next: Snapshot, now: Channel): Promise<LeadOffer[]> {
  const base = configOf(next), was = base.channels.get(now.id)!;
  const led = await ledFrom(t, next, now), rows = await wrappersOf(t, led.map((p) => p.lead_id));
  const out: LeadOffer[] = [];
  for (const p of led) {
    const run = leadRun(next, now, p);
    if (!run || (run.layer !== "channel" && run.workspace === was.runWorkspace && optionsText(run.options) === optionsText(leadRun(base, was, p)?.options ?? {}))) continue;
    out.push({
      handle: next.members.get(p.lead_id)!.handle, project: planReadable(base, actor, p.slug) ? p.slug : null,
      ...offerOf(rows.filter((r) => r.member_id === p.lead_id && r.leads), { key: run.key, workspace: run.workspace, options: run.options }), why: (await leadRunProblem(t, next, p))?.text ?? null,
    });
  }
  return out.sort(byHandle);
}

const offerText = (a: AgentOffer): string => `@${a.handle}${a.offline ? ` (${a.offline === "none" ? "no wrapper" : a.offline})` : ""}: ${a.runs.join(", ") || "nothing"}`;

/**
 * What a channel can be rerouted to, for its page and `mue reroute <channel>`: the reroute on it, and the agents this
 * actor may pick, with what each offers as the channel runs now (`runs`) and what each of its wrappers advertises, for
 * another workspace or runtime_mode; `options` are what its models take beside the effort (`optionsByModel`). `leads`: the leads that follow this channel's run, the same way. Whoever may not reroute it sees the reroute alone.
 */
export async function rerouteOptions(ctx: Ctx, actor: Actor, ref: string) {
  const snap = await active(ctx);
  const ch = channelAt(snap, actor, ref);
  const now = snap.reroutes?.get(ch.id);
  const base = configOf(snap), was = base.channels.get(ch.id)!;
  const as = closed(ch) ? null : mayReroute(snap, actor, ch);
  const ids = !as ? [] : [...base.members.values()].filter((m) => m.kind === "agent" && !keepsOut(base, was, m.id) && (as === "admin" || overrideReaches(base, m.id, was))).map((m) => m.id);
  const led = as && !was.process.script ? (await ledFrom(ctx.sql, base, was)).filter((p) => leadRun(base, was, p)?.layer === "channel") : [];
  const rows = await workRows(ctx.sql, base, was, ids), leading = await wrappersOf(ctx.sql, led.map((p) => p.lead_id));
  const offered = (ws: Wrapper[], run: AskedRun) => ({
    offline: !ws.some((w) => !wrapperOffline(w)), runs: offerOf(ws, run).runs.filter((k) => k !== "script"), options: optionsByModel(startsOn(ws, run)),
    wrappers: advertsOf(ws).map((a) => ({ runs: runKeysFor(a).filter((k) => k !== "script"), options: optionsByModel([a]), workspaces: a.workspaces ?? [], runtime_mode: a.runtime_mode ?? null })),
  });
  return {
    channel: { id: ch.id, path: ch.path }, active: now ? rerouteView(snap, now) : null, may: as, script: !!was.process.script,
    run_key: was.runKey, options: was.run?.options ?? {}, workspace: was.runWorkspace,
    agents: ids.map((id) => ({ handle: base.members.get(id)!.handle, works: holds(base, id, "work", was), ...offered(rows.filter((r) => r.member_id === id), runOf(was)) })).sort(byHandle),
    leads: led.map((p) => ({
      handle: base.members.get(p.lead_id)!.handle, project: planReadable(base, actor, p.slug) ? p.slug : null,
      ...offered(leading.filter((r) => r.member_id === p.lead_id && r.leads), { ...runOf(was), runtime_mode: undefined }),
    })).sort(byHandle),
  };
}

// ---- setting and lifting ----------------------------------------------------------------------

export interface RerouteResult {
  id: string | null;
  channel: string;
  checked?: true;
  changes: RerouteChange[];
  until: string | null;
  /** The agents that take the channel's work now. */
  agents: Omit<AgentOffer, "runs">[];
  /** The leads that wake in the channel and whose run it changes. */
  leads: Omit<LeadOffer, "runs">[];
  /** Threads that have not started and move with it, and runs under way that finish as they are. */
  waiting: number;
  running: number;
  /** Threads with a run of their own, staged for one agent, or for their lineage owner's agents alone (`runs_on`), that no agent can take now. */
  stuck: { thread: string; why: string }[];
  /** The reroute this one took the place of. */
  replaced: { id: string; by: string; reason: string } | null;
  warnings: string[];
}

/** Every reader and writer of the active configuration waits for this, as for a merge. */
const lock = (t: Tx) => t`select revision_id from config_active for update`;

/** Note that the active reroutes changed (`activeReroutes`). Caller holds `lock`. */
const changed = (t: Tx) => t`update config_active set reroutes = case when exists (select 1 from channel_reroutes where lifted_at is null) then ${newId("rr")} end`;

type LiftedWhy = "lifted" | "replaced" | "expired" | "configuration" | "rollback";

async function markLifted(t: Tx, r: Reroute, by: string | null, why: LiftedWhy): Promise<void> {
  await t`update channel_reroutes set lifted_at = now(), lifted_by = ${by}, lifted_why = ${why} where id = ${r.id}`;
  await emit(t, { kind: "reroute.lifted", channel_id: r.channel, actor_id: by, payload: { id: r.id, why } });
}

/** `mue reroute <channel> …` (ADR 0023): put a reroute on a channel, in place of the one it has. `check`: say what would change, and change nothing. */
export async function setReroute(ctx: Ctx, actor: Actor, ref: string, input: { fields: unknown; reason: string; until?: string | null; check?: boolean }): Promise<RerouteResult> {
  // Its text is shown to the channel's readers: a claim's is scrubbed of the values its process received, as an exit's is.
  if (actor.claimId) {
    const { check, until, ...text } = input;
    input = { ...scrubJson(text, await scrubberForClaim(ctx, actor.claimId)), ...(check ? { check } : {}), ...(until ? { until } : {}) };
  }
  const reason = input.reason.trim();
  if (!reason && !input.check) throw invalid("missing_reason", "A reroute needs a reason", { missing: ["reason"] });
  const until = input.until ? new Date(input.until) : null;
  if (until && Number.isNaN(until.getTime())) throw invalid("bad_field", `until is a time (${input.until})`);
  if (until && until.getTime() <= Date.now()) throw invalid("bad_field", `until is in the past (${until.toISOString()})`);
  const out = await tx(ctx.sql, async (t): Promise<RerouteResult> => {
    if (!input.check) await lock(t);
    const snap = await active(ctx, t, true, admissionOf(actor));
    const ch = channelAt(snap, actor, ref);
    const as = rightTo(snap, actor, ch);
    const no = closed(ch);
    if (no) throw no;
    const base = configOf(snap), was = base.channels.get(ch.id)!;
    const fields = readFields(base, was, input.fields);
    if (as === "lead") leadLimits(base, was, fields);
    const r: Reroute = { id: newId("rr"), channel: ch.id, fields, reason, by: actor.memberId, lead: as === "lead" ? actor.leadProject! : null, at: new Date().toISOString(), until: until?.toISOString() ?? null };
    const next = withReroute(snap, ch.id, r), now = next.channels.get(ch.id)!;
    const changes = changesOf(base, was, r);
    if (!changes.length) throw conflict("nothing_changes", `${ch.path} is configured that way already`);
    const agents = await agentOffers(t, next, now, workAgents(next, now));
    const leads = reroutesRun(fields) ? await leadOffers(t, actor, next, now) : [];
    // Where nobody works, as on a lead channel, its leads are who the run is for.
    const takers: AgentOffer[] = agents.length ? agents : leads;
    if ((reroutesRun(fields) || fields.agents) && !takers.some((a) => a.offers)) {
      const who = agents.length || !leads.length ? "agent chosen for" : "lead in", near = takers.filter((a) => a.refuses);
      if (near.length) throw conflict("option_not_offered", `no ${who} ${ch.path} runs ${now.runKey} with ${optionsText(now.run?.options ?? {})}: ${near.map((a) => `@${a.handle}: ${a.refuses}`).join("; ")}`);
      throw conflict("run_not_offered", `no ${who} ${ch.path} offers ${now.runKey === "script" ? "scripts" : `${now.runKey} in workspace ${now.runWorkspace}`}; offered there: ${takers.map(offerText).join("; ") || "nothing, since no agent works it and no lead there follows its run"}`, { offered: takers.map(({ handle, offers, offline, runs }) => ({ handle, offers, offline, runs })) });
    }
    const old = snap.reroutes?.get(ch.id);
    if (!input.check) {
      if (old) await markLifted(t, old, actor.memberId, "replaced");
      await t`insert into channel_reroutes (id, channel_id, fields, reason, by_id, lead_project, created_at, until)
              values (${r.id}, ${ch.id}, ${t.json(fields as never)}, ${reason}, ${r.by}, ${r.lead}, ${r.at}, ${until})`;
      await changed(t);
      await emit(t, { kind: "reroute.set", channel_id: ch.id, actor_id: actor.memberId, payload: { id: r.id, fields: Object.keys(fields).filter((k) => k !== "options_on"), ...(old ? { replaced: old.id } : {}) } });
      await restamp(ctx, t, next, ch.id, { from: snap });
      await syncSlots(t, now);
    }
    const [n] = await t<{ waiting: number; running: number }[]>`
      select count(*) filter (where state in ('blocked', 'ready', 'waiting'))::int waiting, count(*) filter (where state = 'claimed')::int running
      from threads where channel_id = ${ch.id} and run_key is not null and state in ('blocked', 'ready', 'waiting', 'claimed')`;
    const kept = await keepOptions(ctx, t, next, r);
    return {
      id: input.check ? null : r.id, channel: ch.path, ...(input.check ? { checked: true as const } : {}), changes, until: r.until,
      agents: agents.map(({ runs: _, ...a }) => a), leads: leads.map(({ runs: _, ...l }) => l), waiting: n!.waiting - (optionsAlone(fields) ? kept : 0), running: n!.running, stuck: await stuck(ctx, t, next, now),
      replaced: old ? { id: old.id, by: snap.members.get(old.by)?.handle ?? old.by, reason: old.reason } : null,
      // Putting work on people's own machines: said as a merge says it, to who could merge it.
      warnings: [...(fields.runs_on === "owner" && isChannelAdmin(snap, actor, ch) ? ownerRunWarnings(next).filter((w) => !ownerRunWarnings(base).includes(w)) : []), ...(kept ? [keptText(kept, fields.options_on!)] : [])],
    };
  });
  if (!input.check) ctx.wake("ready");
  return out;
}

/** How much work not started a reroute's option changes do not reach: it is pinned to a run on another model than theirs (`options_on`). */
async function keepOptions(ctx: Ctx, t: Tx, snap: Snapshot, r: Reroute): Promise<number> {
  const on = r.fields.options_on;
  if (!on) return 0;
  const pins = await t<{ config_rev: string; n: number }[]>`
    select config_rev, count(*)::int n from threads
    where channel_id = ${r.channel} and state in ('blocked', 'ready', 'waiting') and run_key is not null and run_key <> 'script' and lead_of is null and run_override is null
    group by config_rev`;
  let n = 0;
  for (const p of pins) {
    const key = (await pinnedFor(ctx, snap, p.config_rev, t)).channels.get(r.channel)?.runKey;
    if (key && modelOf(key) !== on) n += p.n;
  }
  return n;
}

const keptText = (n: number, on: string): string =>
  `${n} not started ${n === 1 ? "is" : "are"} pinned to another model than ${on}, and ${n === 1 ? "keeps its" : "keep their"} options: mue repin moves ${n === 1 ? "it" : "them"} to the channel's run`;

/** `mue reroute <channel> --lift`: the channel is as configured again, for everything that has not started. */
export async function liftReroute(ctx: Ctx, actor: Actor, ref: string): Promise<{ id: string; channel: string }> {
  const out = await tx(ctx.sql, async (t) => {
    await lock(t);
    const snap = await active(ctx, t, true, admissionOf(actor));
    const ch = channelAt(snap, actor, ref);
    rightTo(snap, actor, ch);
    const r = snap.reroutes?.get(ch.id);
    if (!r) throw conflict("not_rerouted", `${ch.path} has no reroute`);
    await liftOne(ctx, t, snap, r, actor.memberId, "lifted");
    return { id: r.id, channel: ch.path };
  });
  ctx.wake("ready");
  return out;
}

/** Caller holds `lock`. */
async function liftOne(ctx: Ctx, t: Tx, snap: Snapshot, r: Reroute, by: string | null, why: LiftedWhy): Promise<void> {
  await markLifted(t, r, by, why);
  await changed(t);
  const next = withReroute(snap, r.channel, null);
  await restamp(ctx, t, next, r.channel, { from: snap });
  const ch = next.channels.get(r.channel);
  if (ch) await syncSlots(t, ch);
}

/** The sweeper's part: a reroute whose `--until` has passed is lifted. */
export async function expireReroutes(ctx: Ctx, each: (what: string, fn: () => Promise<unknown>) => Promise<void>): Promise<void> {
  const due = (q: Sql | Tx) => q<{ id: string; channel_id: string }[]>`select id, channel_id from channel_reroutes where lifted_at is null and until <= now()`;
  for (const { id, channel_id } of await due(ctx.sql)) {
    await each(id, () => tx(ctx.sql, async (t) => {
      await lock(t);
      const snap = await active(ctx, t);
      const r = snap.reroutes?.get(channel_id);
      if (r?.id === id) await liftOne(ctx, t, snap, r, null, "expired");
    }));
  }
}

/**
 * The reroutes after a merge (`next`, just activated), which stay on top of it as far as it still allows them (`settled`):
 * an agent it no longer admits drops off for good, and one of which nothing stands is lifted. Returns `next` under those
 * that stand. The caller syncs every channel's slots. Caller holds `lock`.
 */
export async function settleReroutes(ctx: Ctx, t: Tx, next: Snapshot, actorId: string | null): Promise<Snapshot> {
  const all = (await t<RerouteRow[]>`select * from channel_reroutes where lifted_at is null`).map(ofRow);
  if (!all.length) return next;
  const stand = new Map<string, Reroute>(), touched: string[] = [];
  for (const r of all) {
    const now = settled(next, r);
    if (now) stand.set(r.channel, now);
    if (now === r) continue;
    touched.push(r.channel);
    if (!now) await markLifted(t, r, actorId, "configuration");
    else {
      await t`update channel_reroutes set fields = ${t.json(now.fields as never)} where id = ${r.id}`;
      await emit(t, { kind: "reroute.narrowed", channel_id: r.channel, actor_id: actorId, payload: { id: r.id, dropped: r.fields.agents!.filter((id) => !now.fields.agents!.includes(id)) } });
    }
  }
  if (touched.length) await changed(t);
  const live = overlay(next, stand), from = overlay(next, new Map(all.map((r) => [r.channel, r])));
  for (const id of touched) await restamp(ctx, t, live, id, { from });
  return live;
}

/**
 * Every reroute goes, for a rollback (`dropReroutes`): the older server starts the channel's run whatever `run_key` says,
 * so no thread it could start, a claimed or finished one put back to work included, may keep a reroute's. What a finished
 * thread ran on stays on its claims. Returns how many were active. Caller holds `lock`.
 */
export async function liftAll(ctx: Ctx, t: Tx): Promise<number> {
  const all = (await t<RerouteRow[]>`select * from channel_reroutes where lifted_at is null`).map(ofRow);
  for (const r of all) await markLifted(t, r, null, "rollback");
  await changed(t);
  const base = configOf(await active(ctx, t));
  // Also those lifted before: a finished thread keeps the key it ran on.
  for (const { channel_id } of await t<{ channel_id: string }[]>`select distinct channel_id from channel_reroutes`) {
    await restamp(ctx, t, base, channel_id, { all: true });
    const ch = base.channels.get(channel_id);
    if (ch) await syncSlots(t, ch);
  }
  return all.length;
}

/**
 * Write a channel's run, as `snap` has it now, on its threads that have not started (`all`: on every one): the key and
 * workspace offers match on. A thread's own or its lineage's override stays. A pin to the last wrapper goes with the run
 * it was for (its options too, where `from` says what they were), or with its agent's work here: it would only hold the
 * thread back.
 */
async function restamp(ctx: Ctx, t: Tx, snap: Snapshot, channelId: string, { all = false, from }: { all?: boolean; from?: Snapshot } = {}): Promise<void> {
  const rows = await t<(ThreadRow & { host_member: string | null })[]>`
    select th.*, h.member_id host_member from threads th left join hosts h on h.id = th.resume_host_id
    where th.channel_id = ${channelId} and th.run_key is not null and th.lead_of is null
      and (${all}::boolean or th.state in ('blocked', 'ready', 'waiting')) order by th.id for no key update of th`;
  for (const th of rows) {
    await stampRun(ctx, t, snap, th);
    if (!th.host_member) continue;
    if ((!th.run_for && movedOff(snap, th.host_member, th)) || (from && await optionsOn(ctx, t, from, th) !== await optionsOn(ctx, t, snap, th))) await clearAffinity(t, th.id);
  }
}

/** The options `th` runs with in `snap`, in words. */
export async function optionsOn(ctx: Ctx, t: Tx, snap: Snapshot, th: ThreadRow): Promise<string> {
  const run = (await pinnedFor(ctx, snap, th.config_rev, t)).channels.get(th.channel_id)?.run;
  return optionsText(run ? threadRun(run, th).options : {});
}

/** The run key and workspace of one thread, as `snap` has its channel's run now, under its override. `th` is brought up to date. Caller holds its lock. */
export async function stampRun(ctx: Ctx, t: Tx, snap: Snapshot, th: ThreadRow): Promise<void> {
  const run = (await pinnedFor(ctx, snap, th.config_rev, t)).channels.get(th.channel_id)?.run;
  if (!run || !th.run_key || th.run_key === "script") return;
  const eff = threadRun(run, th);
  if (eff.key === th.run_key && eff.workspace === th.run_workspace) return;
  th.run_key = eff.key;
  th.run_workspace = eff.workspace;
  await t`update threads set run_key = ${eff.key}, run_workspace = ${eff.workspace} where id = ${th.id}`;
  await clearAffinity(t, th.id);
}

/** The threads a reroute leaves nobody for: those that keep a run of their own (an override) or one agent (a stage), and with `runs_on: owner` those whose owner manages no agent there that offers its run and options. */
async function stuck(ctx: Ctx, t: Tx, snap: Snapshot, ch: Channel): Promise<RerouteResult["stuck"]> {
  const out: RerouteResult["stuck"] = [];
  const rows = await t<(ThreadRow & { owner_id: string | null; swarm: boolean })[]>`
    select th.*, l.owner_id, exists (select 1 from swarm_threads s where s.thread_id = th.id) swarm from threads th left join lineages l on l.root_id = th.lineage_id
    where th.channel_id = ${ch.id} and th.state in ('blocked', 'ready', 'waiting') and th.run_key is not null and th.run_key <> 'script' and th.lead_of is null
      and (th.run_override is not null or th.run_for is not null or ${ch.ops.runs_on === "owner"}::boolean) order by th.id`;
  const wrappers = ch.ops.runs_on === "owner" ? await wrappersOf(t, workAgents(snap, ch)) : [];
  for (const th of rows) {
    const pch = (await pinnedFor(ctx, snap, th.config_rev, t)).channels.get(ch.id), run = pch?.run;
    if (!run) continue;
    const eff = threadRun(run, th);
    if (!th.run_override && !th.run_for) {
      const theirs = ownerAgents(snap, ch, th.owner_id, false), rows: Wrapper[] = [];
      for (const w of wrappers) if (theirs.includes(w.member_id) && (!w.runner || (!th.swarm && await takesStep(t, snap, w.runner, w.member_id, ch, pch)))) rows.push(w);
      const { offers, refuses } = offerOf(rows, { key: eff.key, workspace: eff.workspace, runtime_mode: run.runtime_mode, options: eff.options });
      if (offers) continue;
      out.push({ thread: th.id, why: `runs_on: owner, and ${th.owner_id ? `none of @${snap.members.get(th.owner_id)?.handle ?? th.owner_id}'s agents` : "with no owner, no pooled agent"} here offers ${eff.key}${refuses ? `${withOptions(eff.options)}: ${refuses}` : ""}` });
      continue;
    }
    const own = th.run_for ? ownAgentSkips(snap, th.run_for, ch, th.run_by) : null;
    if (own) {
      out.push({ thread: th.id, why: own });
      continue;
    }
    const adverts = await offeringAdverts(t, snap, ch, run, { ...th, run_workspace: eff.workspace }), refuses = optionsRefused(adverts, eff.key, eff.options);
    if (refuses) {
      out.push({ thread: th.id, why: `none of the agents that may take it runs ${eff.key} with ${optionsText(eff.options)}: ${refuses}` });
      continue;
    }
    if (offeredKeys(adverts).includes(eff.key)) continue;
    out.push({ thread: th.id, why: th.run_for ? `staged for @${snap.members.get(th.run_for)?.handle ?? th.run_for}, which does not offer ${eff.key} there` : `its own override ${eff.key} is offered by none of the agents` });
  }
  return out;
}

/** Capacity slots follow a channel's max_concurrent. */
export async function syncSlots(t: Tx, ch: Channel): Promise<void> {
  const cap = ch.ops.max_concurrent;
  if (cap === undefined) {
    await t`update channel_slots set retired = true where channel_id = ${ch.id}`;
    return;
  }
  await t`insert into channel_slots (channel_id, slot) select ${ch.id}, s from generate_series(0, ${cap - 1}::int) s
          on conflict (channel_id, slot) do update set retired = false`;
  await t`update channel_slots set retired = true where channel_id = ${ch.id} and slot >= ${cap}`;
}
