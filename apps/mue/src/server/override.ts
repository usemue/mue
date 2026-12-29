// Run overrides (ADR 0023): another whole run for one thread, or for a lineage's later steps too (`mue override`).
// `threads.run_key` is always the run in effect, so offers, holds and claims read it as before; what chose it is
// `threads.run_override`. The workspace, worktree, runtime_mode and budget stay the channel's, and so do its options on
// the same model unless the override has its own.
import { admissionOf, mayOverrideRun, overrideReaches, refuse, visible, workScopeReaches, type Actor } from "../domain/access.ts";
import type { Channel, Snapshot } from "../domain/config.ts";
import { conflict, forbidden, invalid, Problem } from "../domain/problem.ts";
import { configOf, OptionChangesSpec, reroutesChoice } from "../domain/reroute.ts";
import { changedOptions, optionProblem, type OptionChanges, optionsText, runKeysFor, type RunOptions } from "../domain/run-key.ts";
import { effectiveRun, readLeadRun, readOptions, runKey, serverRun, type EffectiveRun, type LeadRun, type Run, type RunChoice, type RunLayer, type RunLayerName } from "../domain/runs.ts";
import { runtimeAboveCap } from "../domain/runtime-mode.ts";
import { decode } from "../schema/config.ts";
import { active, pinnedFor } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { sensitiveLead } from "./leadlane.ts";
import { stampRun, threadSnapshot } from "./reroute.ts";
import { stepRefused, takesNoWork } from "./runners/work.ts";
import { admitsAgent, channelOf, clearAffinity, getThread, isTerminal, leadTags, ownerOfLineage, runsOnSkip, workFilterSkip, type Advert, type ThreadRow } from "./work.ts";

/** An override as a thread or a lineage stores it. */
export interface RunOverride extends RunChoice {
  /** `lineage`: set with `--lineage`; on a thread, taken from its lineage. */
  layer: "thread" | "lineage";
  by: string;
  at: string;
  /** The session it was set from: a later step judges the setter with the same limits (a wake's, a claim's), never wider. */
  as: Pick<Actor, "sessionKind" | "claimChannel" | "leadSession" | "leadProject">;
  /**
   * Taken off (cleared, replaced, denied, or refused after a hand-off) while its thread was claimed or finished: what ran
   * keeps it, and it goes when the thread goes back to work (`backToWork`).
   */
  ended?: true;
}

/** Work that has not started: an override is put on it or taken off at once. A claimed or finished thread keeps what it ran on. */
const notStarted = (state: string): boolean => state === "blocked" || state === "ready" || state === "waiting";

/** Whether a thread's override no longer holds for a run that has not started: it was taken off, or its channel now denies them. */
export const overrideEnded = (snap: Snapshot, th: Pick<ThreadRow, "run_override" | "channel_id">): boolean =>
  !!th.run_override && (!!th.run_override.ended || snap.channels.get(th.channel_id)?.ops.run_override === "deny");

/** The layer an override is to `effectiveRun`, if there is one. */
export const overrideLayer = (o: RunOverride | null | undefined): RunLayer[] =>
  (o ? [{ name: o.layer, run: { adapter: o.adapter, provider: o.provider, model: o.model, effort: o.effort, ...(o.options ? { options: o.options } : {}) } }] : []);

/** The run a thread starts, on its pinned channel's `process.run`. */
export const threadRun = (run: Run, th: Pick<ThreadRow, "run_override">): EffectiveRun => effectiveRun(run, overrideLayer(th.run_override));

/** The overridable thread: agent work, whoever is asked to run it. */
type Target = Pick<ThreadRow, "id" | "channel_id" | "lineage_id" | "run_for" | "run_by" | "run_key" | "run_workspace">;

/**
 * The adverts of the wrappers `th` could be overridden to run on: of the agents that may take it. Those agents are
 * the channel's `work` and `overflow`, or the one it is staged for, under the same per-agent rules an offer applies
 * (sensitive channels, work filter, `runs_on`) and the thread's own workspace and runtime_mode. A wrapper that is offline or draining still
 * counts: it comes back.
 */
export async function offeringAdverts(t: Tx | Sql, snap: Snapshot, ch: Channel, run: Run, th: Target): Promise<Advert[]> {
  // A swarm's engine thread runs for its seat's agent alone, also while its stage is spent (ADR 0017).
  const [seat] = th.run_for ? [] : await t<{ run_for: string | null }[]>`select run_for from swarm_threads where thread_id = ${th.id}`;
  const only = th.run_for ?? seat?.run_for;
  const agents: string[] = [];
  for (const m of snap.members.values()) {
    if (only ? m.id !== only : !overrideReaches(snap, m.id, ch)) continue;
    if (!admitsAgent(ch, m.handle) || !workScopeReaches(snap, m.id, ch)) continue;
    if (await workFilterSkip(t, snap, m.id, th, null) || await runsOnSkip(t, snap, m.id, th)) continue;
    agents.push(m.id);
  }
  const swarm = (await t`select 1 from swarm_threads where thread_id = ${th.id}`).length > 0;
  const rows = await t<{ adverts: Partial<Advert>; member_id: string }[]>`
    select h.adverts, h.member_id from hosts h join members m on m.id = h.member_id
    where h.member_id = any(${agents}) and h.pruned_at is null and m.disabled_at is null and h.adverts ? 'runs'`;
  const out: Advert[] = [];
  for (const r of rows) {
    const a = r.adverts as Advert;
    if (!a.workspaces?.includes(th.run_workspace) || runtimeAboveCap(run.runtime_mode, a.runtime_mode)) continue;
    if (a.runner === undefined || (!swarm && await takesStep(t, snap, a.runner, r.member_id, ch, { ...ch, run }))) out.push(a);
  }
  return out;
}

/** The runs an advert offers that it may start: a cloud run is a runner's, whatever a wrapper says it offers, and nothing else is. */
export const startedKeys = (a: Advert): string[] => runKeysFor(a).filter((k) => serverRun(k) === (a.runner !== undefined));

/** The runs these adverts offer, which an override may name. */
export const offeredKeys = (adverts: Advert[]): string[] => [...new Set(adverts.flatMap(startedKeys).filter((k) => k !== "script"))].sort();

/** Why none of these adverts, some of which offer `key`, takes `options` on it; null when one does. */
export function optionsRefused(adverts: { runs: Advert["runs"] }[], key: string, options: RunOptions): string | null {
  const why = adverts.filter((a) => runKeysFor(a).includes(key)).map((a) => optionProblem(a, key, options));
  return why.includes(null) ? null : why[0] ?? null;
}

/** Whether a cloud runner takes a channel's step for this agent, its run key aside (ADR 0028): `pch` is the channel as the step is pinned to it. */
export async function takesStep(q: Tx | Sql, snap: Snapshot, runner: string, agentId: string, ch: Channel, pch: Channel): Promise<boolean> {
  const r = snap.runners.get(runner);
  return !!r && !takesNoWork(r) && !stepRefused(r, ch, pch) && !(await sensitiveLead(q, snap, agentId));
}

/** Why `actor` may neither put an override on `th` in `ch` nor take one off, as the refusal, or null. */
async function rightProblem(t: Tx, snap: Snapshot, actor: Actor, ch: Channel, th: Pick<ThreadRow, "id" | "lineage_id">): Promise<Problem | null> {
  if (mayOverrideRun(snap, actor, ch, await ownerOfLineage(t, th.lineage_id), await leadTags(t, actor, { id: th.id, lead_of: null }))) return null;
  return refuse(snap, actor, `overriding a run, or taking an override off, needs a channel admin, an operator or the project's lead${ch.ops.runs_on === "owner" ? ", or the lineage's owner in their own session" : ""}`, ch);
}

/**
 * Why `actor` may not put `choice` on `th` in `ch`, as the refusal, or null. The one judgement for the verb and for each
 * later step of an overridden lineage. `run` is the thread's pinned `process.run`; null for a script or people's step.
 */
async function overrideProblem(t: Tx, snap: Snapshot, actor: Actor, ch: Channel, run: Run | null, th: Target, choice: RunChoice): Promise<Problem | null> {
  const refused = await rightProblem(t, snap, actor, ch, th);
  if (refused) return refused;
  if (!run) return invalid("nothing_to_run", `${ch.path} has no process.run: there is no run to override`);
  if (ch.ops.run_override === "deny") return conflict("override_denied", `${ch.path} takes no run override (ops.run_override: deny)`);
  const adverts = await offeringAdverts(t, snap, ch, run, th), offered = offeredKeys(adverts);
  const { key, options } = effectiveRun(run, [{ name: "thread", run: choice }]);
  if (offered.includes(key)) {
    const why = optionsRefused(adverts, key, options);
    return why === null ? null : conflict("option_not_offered", `no agent that may take this thread in ${ch.path} runs ${key} with ${optionsText(options)}: ${why}`, { offered });
  }
  return conflict("run_not_offered", `no agent that may take this thread in ${ch.path} offers ${key} in workspace ${th.run_workspace}; offered: ${offered.join(", ") || "nothing"}`, { offered });
}

/** Set, replace or (null) take off a thread's override, and the run key that follows from it. Caller holds the thread lock. */
async function setThreadRun(t: Tx, th: ThreadRow, run: Run | null, o: RunOverride | null, actorId: string | null): Promise<void> {
  const from = th.run_key, was = run ? threadRun(run, th) : null;
  const eff = run ? effectiveRun(run, overrideLayer(o)) : null;
  if (eff) th.run_key = eff.key;
  th.run_override = o;
  await t`update threads set run_override = ${o ? t.json(o as never) : null}, run_key = ${th.run_key}, version = version + 1, updated_at = now() where id = ${th.id}`;
  // As a re-pin to another run does: the last wrapper's conversation cannot continue, so its pin would only hold the thread back.
  if (th.run_key !== from || (was && eff && optionsText(was.options) !== optionsText(eff.options))) await clearAffinity(t, th.id);
  await emit(t, { kind: "thread.run_overridden", thread_id: th.id, lineage_id: th.lineage_id, channel_id: th.channel_id, actor_id: actorId,
                  payload: { from, to: th.run_key, layer: eff?.layer ?? "channel" } });
}

/** Take an override off a thread that is claimed or finished: only noted, so the run it had, its admission and its dates stay. */
async function endLater(t: Tx, th: ThreadRow): Promise<boolean> {
  if (!th.run_override || th.run_override.ended) return false;
  th.run_override = { ...th.run_override, ended: true };
  await t`update threads set run_override = ${t.json(th.run_override as never)} where id = ${th.id}`;
  return true;
}

/** The `process.run` of a thread, pinned and under its channel's reroute in `snap`; null for a script's or people's step. */
async function pinnedRun(ctx: Ctx, t: Tx, snap: Snapshot, th: ThreadRow): Promise<Run | null> {
  return (await pinnedFor(ctx, snap, th.config_rev, t)).channels.get(th.channel_id)?.run ?? null;
}

/**
 * `run`: null takes the override off; left out, the thread keeps the run it has and only its options change. `options` are
 * changes to those the run would have (`clear_options`: to none).
 */
export interface OverrideInput { run?: { adapter?: string; provider?: string; model: string; effort?: string } | null; options?: unknown; clear_options?: boolean; lineage?: boolean }
export interface OverrideResult {
  thread: string; run_key: string | null; layer: RunLayerName;
  /** The options the thread's run has now. */
  options: RunOptions;
  /** With `lineage`: the run its later steps are now overridden to, if any. */
  lineage_run?: string | null;
  /** With `lineage`: the options stored with that run, its first channel's own included; left out, each step's channel says. */
  lineage_options?: RunOptions;
  /** With `lineage`: the lineage's other threads that changed, and those that did not, with why; of the channels the actor sees. */
  threads: string[]; skipped: { thread: string; why: string }[];
}

/**
 * `mue override` (ADR 0023): put another whole run on a thread that no one holds, or take it off (`run: null`); with
 * `lineage`, on the lineage: this thread and its other threads not started yet, and every step created later, each judged
 * in its own channel (`takeLineageRun`). A thread's own override is stronger than its lineage's.
 *
 * What `lineage` does to each thread of the lineage that has no override of its own, by its state:
 * - blocked, ready, waiting: it takes the new run, or loses the lineage's old one, now;
 * - claimed, or finished: it keeps the run it has. The lineage's old override is noted as ended, and the thread is judged
 *   again when it goes back to work (`backToWork`).
 * Taking off is judged in the thread's own channel as setting is: where the actor may not, the thread keeps what it has,
 * and someone with rights there clears it (`--clear`), also once the lineage has no override.
 */
export async function overrideRun(ctx: Ctx, actor: Actor, threadId: string, input: OverrideInput): Promise<OverrideResult> {
  const lineage = !!input.lineage;
  const named = input.run ? readChoice(input.run) : null;
  const changes = readChanges(input);
  if (input.run === null && changes) throw invalid("bad_field", "taking an override off takes no options");
  if (!named && changes && lineage) throw invalid("missing_field", "options for a whole lineage need the run they are for: its later steps may run other models", { missing: ["run"] });
  const out = await tx(ctx.sql, async (t): Promise<OverrideResult> => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const th = await getThread(t, threadId, true);
    const ch = channelOf(snap, actor, th);
    if (th.lead_of) throw conflict("lead_thread", `a lead thread has no run of its own to override: its project's lead_run names the lead's run`, { try: `mue project-edit ${th.lead_of} --lead-run <run>` });
    // An agent never reroutes the work it is doing, nor what follows from it.
    if (actor.claimId) {
      const [own] = await t`select 1 from claims c join threads x on x.id = c.thread_id where c.id = ${actor.claimId} and x.lineage_id = ${th.lineage_id}`;
      if (own) throw forbidden("a claim does not override the runs of its own lineage: ask a channel admin");
    }
    if (isTerminal(th.state)) throw conflict("state_changed", `thread is ${th.state}: override a thread of its lineage that is not finished`);
    if (th.state === "claimed" && !lineage) {
      throw conflict("state_changed", "the thread is claimed, and a run that has started keeps its settings: release it first, or use --lineage to change only the steps after it", { try: `mue release ${th.id}` });
    }
    const run = await pinnedRun(ctx, t, snap, th);
    const choice = changes && run ? withOptions(run, th, named, changes) : named;
    if (!choice && input.run !== null) throw invalid("nothing_to_run", `${ch.path} has no process.run: there is no run to override`);
    const o: RunOverride | null = choice && { ...choice, layer: lineage ? "lineage" : "thread", by: actor.memberId, at: new Date().toISOString(), as: sessionOf(actor) };
    if (o) {
      const no = await overrideProblem(t, snap, actor, ch, run, th, o);
      if (no) throw no;
    } else {
      const no = await rightProblem(t, snap, actor, ch, th);
      if (no) throw no;
    }
    const res: Pick<OverrideResult, "threads" | "skipped"> = { threads: [], skipped: [] };
    if (!lineage) {
      if (!o && !th.run_override) throw conflict("not_overridden", "this thread's run is its channel's");
      if (!o && th.run_override!.layer === "lineage") {
        const [l] = await t<{ run_override: RunOverride | null }[]>`select run_override from lineages where root_id = ${th.lineage_id} for share`;
        // One the lineage no longer has was left here by someone without rights in this channel: it is this thread's to clear.
        if (sameOverride(l?.run_override, th.run_override)) throw conflict("not_overridden", "this thread's run is its lineage's override", { try: `mue override ${th.id} --clear --lineage` });
      }
      await setThreadRun(t, th, run, o, actor.memberId);
      // Without its own, a thread takes its lineage's again.
      if (!o) await takeLineageRun(t, snap, th, run);
    } else {
      const [l] = await t<{ was: boolean }[]>`select run_override is not null was from lineages where root_id = ${th.lineage_id} for no key update`;
      let changed = !!o || !!l?.was;
      await t`update lineages set run_override = ${o ? t.json(o as never) : null} where root_id = ${th.lineage_id}`;
      if (notStarted(th.state)) {
        if (o || th.run_override?.layer === "lineage") {
          await setThreadRun(t, th, run, o, actor.memberId);
          changed = true;
        }
      } else if (th.run_override?.layer === "lineage" && (await endLater(t, th))) changed = true;
      const others = await t<ThreadRow[]>`
        select * from threads where lineage_id = ${th.lineage_id} and id <> ${th.id} and run_key is not null
          and (run_override->>'layer' = 'lineage' or (run_override is null and ${!!o}::boolean and state in ('blocked', 'ready', 'waiting'))) order by id for no key update`;
      for (const x of others) {
        const xch = snap.channels.get(x.channel_id);
        const xrun = await pinnedRun(ctx, t, snap, x);
        // A script step has no run to override: nothing to report.
        if (!xch || !xrun) continue;
        const open = notStarted(x.state);
        const seen = visible(snap, actor, xch);
        const refused = await rightProblem(t, snap, actor, xch, x);
        if (refused) {
          if (isTerminal(x.state)) continue;
          if (o) await skipRun(t, x, o, refused.code);
          if (seen) res.skipped.push({ thread: x.id, why: refused.message });
          continue;
        }
        if (!open) {
          if (await endLater(t, x)) changed = true;
          continue;
        }
        const no = o && (await overrideProblem(t, snap, actor, xch, xrun, x, o));
        if (!no) {
          await setThreadRun(t, x, xrun, o, actor.memberId);
          changed = true;
          if (seen) res.threads.push(x.id);
        } else {
          if (x.run_override) await setThreadRun(t, x, xrun, null, actor.memberId);
          await skipRun(t, x, o!, no.code);
          if (seen) res.skipped.push({ thread: x.id, why: no.message });
        }
      }
      if (!changed) throw conflict("not_overridden", "this lineage has no override");
      // A claimed thread keeps the run it started with, under the reroute of then.
      const has = await pinnedRun(ctx, t, await threadSnapshot(t, snap, th), th);
      return {
        thread: th.id, run_key: th.run_key, options: has ? threadRun(has, th).options : {}, layer: th.run_override?.layer ?? "channel",
        lineage_run: o ? runKey(o) : null, ...(o?.options ? { lineage_options: o.options } : {}), ...res,
      };
    }
    return { thread: th.id, run_key: th.run_key, options: run ? threadRun(run, th).options : {}, layer: th.run_override?.layer ?? ("channel" as const), ...res };
  });
  ctx.wake("ready");
  return out;
}

/** Whether two are the same setting of an override, not only the same run. */
const sameOverride = (a: RunOverride | null | undefined, b: RunOverride | null | undefined): boolean => !!a && !!b && a.at === b.at && a.by === b.by;

const sessionOf = (a: Actor): RunOverride["as"] => ({
  sessionKind: a.sessionKind, ...(a.claimChannel ? { claimChannel: a.claimChannel } : {}), ...(a.leadSession ? { leadSession: true } : {}), ...(a.leadProject ? { leadProject: a.leadProject } : {}),
});

/** The run asked for, under the rules `process.run` follows (an adapter this server starts, a provider where it has several, no `any`). */
function readChoice(input: NonNullable<OverrideInput["run"]>): RunChoice {
  let run: LeadRun;
  try {
    run = readLeadRun({ adapter: "t3code", ...input }, "run");
  } catch (e) {
    throw invalid("bad_run", (e as Error).message);
  }
  if (run.workspace) throw invalid("bad_run", "run.workspace: an override keeps the channel's workspace");
  return run;
}

/** The changes to a run's options that were asked for, or null when none were. */
function readChanges(input: OverrideInput): { set: OptionChanges; clear: boolean } | null {
  if (input.options === undefined && !input.clear_options) return null;
  try {
    return { set: decode(OptionChangesSpec, input.options ?? {}), clear: !!input.clear_options };
  } catch (e) {
    throw invalid("bad_run", `options: ${(e as Error).message}`);
  }
}

/** The run `th` is overridden to with these option changes: the one `named`, with the channel's options where it is the channel's model, or the one it has now. */
function withOptions(run: Run, th: ThreadRow, named: RunChoice | null, c: { set: OptionChanges; clear: boolean }): RunChoice {
  const from = named ? effectiveRun(run, [{ name: "thread", run: named }]) : threadRun(run, th);
  const asked = changedOptions(from.options, c.set, c.clear);
  if (!named && optionsText(asked) === optionsText(from.options)) throw conflict("nothing_changes", `this thread's run has those options already (${optionsText(asked)})`);
  try {
    return { adapter: from.adapter, provider: from.provider, model: from.model, effort: from.effort, options: readOptions(from.adapter, asked) };
  } catch (e) {
    throw invalid("bad_run", `options: ${(e as Error).message}`);
  }
}

/** A lineage's override that does not apply to `th`: recorded by its code (events hold no text), for `mue why` to word. */
const skipRun = (t: Tx, th: ThreadRow, o: RunOverride, code: string) =>
  emit(t, { kind: "thread.run_override_skipped", thread_id: th.id, lineage_id: th.lineage_id, channel_id: th.channel_id, payload: { run_key: runKey(o), at: o.at, code } });

/** Why an override may not hold on `th`, judged anew as whoever set it, with the rights of the session they set it from: the refusal's code, or null. */
async function setterRefusal(t: Tx, snap: Snapshot, ch: Channel, run: Run, th: Target, o: RunOverride): Promise<string | null> {
  const [setter] = await t<{ gone: boolean }[]>`select disabled_at is not null gone from members where id = ${o.by}`;
  if (!snap.members.has(o.by) || !setter || setter.gone) return "setter_gone";
  return (await overrideProblem(t, snap, { ...o.as, memberId: o.by }, ch, run, th, o))?.code ?? null;
}

/**
 * Give a thread its lineage's override (ADR 0023), when it has one that applies here: whoever set it may still override
 * in this channel, with the rights of the session they set it from, the channel allows it, and an agent that may take the
 * thread offers the run. Otherwise the thread keeps its channel's run and `mue why` says why (`thread.run_override_skipped`).
 * `snap` is the active revision, `run` the pinned channel's. `runFor`: the agent the thread is about to be staged for.
 * Returns whether it took it.
 */
export async function takeLineageRun(t: Tx, snap: Snapshot, th: ThreadRow, run: Run | null, runFor: string | null = th.run_for): Promise<boolean> {
  // `for share`: an override being set on the lineage commits first and is seen here, or waits and then sees this thread.
  const [l] = await t<{ run_override: RunOverride | null }[]>`select run_override from lineages where root_id = ${th.lineage_id} for share`;
  const o = l?.run_override;
  const ch = snap.channels.get(th.channel_id);
  if (!o || !run || !ch) return false;
  const code = await setterRefusal(t, snap, ch, run, { ...th, run_for: runFor }, o);
  if (code) await skipRun(t, th, o, code);
  else await setThreadRun(t, th, run, o, o.by);
  return !code;
}

/**
 * A thread that was claimed or finished goes back to work (`setState`: a release, a lapsed or lost claim, a run that
 * waits, a retry, a reopen), so its next run is judged as a new one's: an override that ended meanwhile goes, and one
 * that did not stays. Without one, it takes its lineage's current override, if that applies here. Beneath either, its
 * channel's run is the one it has now: under the reroute set, or without the one lifted, while the thread was claimed.
 */
export async function backToWork(ctx: Ctx, t: Tx, th: ThreadRow): Promise<void> {
  const cur = await getThread(t, th.id);
  if (!cur.run_key || cur.run_key === "script") return;
  // Under the guard: a reroute being set or lifted, which sees this thread as still claimed and leaves it, commits first
  // and is read here, or waits and then sees the thread. The thread's row is locked already, the reverse of `setReroute`:
  // should they deadlock, `tx` retries one.
  const snap = await active(ctx, t, true);
  await stampRun(ctx, t, snap, cur);
  if (!cur.run_override || overrideEnded(snap, cur)) {
    const run = await pinnedRun(ctx, t, snap, cur);
    if (!(await takeLineageRun(t, snap, cur, run)) && cur.run_override) await setThreadRun(t, cur, run, null, null);
  }
  th.run_key = cur.run_key;
  th.run_workspace = cur.run_workspace;
  th.run_override = cur.run_override;
}

/**
 * The overrides on these channels' threads end, for a merge that set `ops.run_override: deny` (`snap`, now active): at
 * once on work that has not started, on a claimed thread when it goes back to work. A finished one keeps its own.
 */
export async function endOverrides(ctx: Ctx, t: Tx, snap: Snapshot, channelIds: string[], actorId: string | null): Promise<void> {
  if (!channelIds.length) return;
  const rows = await t<ThreadRow[]>`
    select * from threads where run_override is not null and channel_id = any(${channelIds}) and state in ('blocked', 'ready', 'waiting', 'claimed') order by id for no key update`;
  for (const th of rows) {
    if (!notStarted(th.state)) {
      await endLater(t, th);
      continue;
    }
    const run = await pinnedRun(ctx, t, snap, th);
    await setThreadRun(t, th, run, null, actorId);
    // Refused here now: recorded, for `mue why`.
    await takeLineageRun(t, snap, th, run);
  }
}

/**
 * Every override goes, for a rollback (`dropRunOverrides`): the older server starts the channel's run whatever `run_key`
 * says, so no thread it could start, a claimed or finished one put back to work included, may keep another key. What a
 * finished thread ran on stays on its claims; its own dates do not move. Returns how many.
 */
export async function dropOverrides(ctx: Ctx, t: Tx): Promise<number> {
  const snap = configOf(await active(ctx, t));
  await t`update lineages set run_override = null where run_override is not null`;
  const rows = await t<ThreadRow[]>`select * from threads where run_override is not null order by id for no key update`;
  for (const th of rows) {
    const run = await pinnedRun(ctx, t, snap, th);
    if (isTerminal(th.state)) await t`update threads set run_override = null, run_key = ${run ? effectiveRun(run).key : th.run_key} where id = ${th.id}`;
    else await setThreadRun(t, th, run, null, null);
  }
  return rows.length;
}

/**
 * A lineage changed owner (`moveOwner`): in a `runs_on: owner` channel its overrides were judged on the old owner's rights
 * and agents, so each is judged again, and one refused now goes: at once on work that has not started, on a claimed or
 * finished thread when it goes back to work. The lineage's own is judged again at each later step. Returns how many
 * threads not started lost one.
 */
export async function rejudgeOwned(ctx: Ctx, t: Tx, snap: Snapshot, lineageId: string, actorId: string): Promise<number> {
  const rows = await t<ThreadRow[]>`select * from threads where lineage_id = ${lineageId} and run_override is not null order by id for no key update`;
  let off = 0;
  for (const th of rows) {
    const ch = snap.channels.get(th.channel_id);
    const run = await pinnedRun(ctx, t, snap, th);
    if (ch?.ops.runs_on !== "owner" || !run || !(await setterRefusal(t, snap, ch, run, th, th.run_override!))) continue;
    if (!notStarted(th.state)) {
      await endLater(t, th);
      continue;
    }
    await setThreadRun(t, th, run, null, actorId);
    await takeLineageRun(t, snap, th, run);
    off++;
  }
  return off;
}

/** Why a lineage's override did not apply to a thread, by the code it was recorded with (`skipRun`). */
const SKIPPED: Record<string, string> = {
  setter_gone: "whoever set it was no longer an active member",
  forbidden: "whoever set it may not override runs in this channel",
  override_denied: "this channel takes no run override (ops.run_override: deny)",
  run_not_offered: "no agent that may take this thread offered it",
  option_not_offered: "no agent that may take this thread offered it with those options",
};

/**
 * What `mue why` and the thread page say about a thread's run: the one in effect, the layer that chose it, and by whom.
 * `snap` is the active one as this thread's run sees it (`threadSnapshot`).
 */
export async function runLayer(ctx: Ctx, q: Sql | Tx, snap: Snapshot, th: ThreadRow) {
  const reroute = snap.reroutes?.get(th.channel_id);
  const run = (await pinnedFor(ctx, snap, th.config_rev, q)).channels.get(th.channel_id)?.run;
  if (!run) return null;
  const own = (await pinnedFor(ctx, configOf(snap), th.config_rev, q)).channels.get(th.channel_id)!.run!;
  const eff = threadRun(run, th);
  const moved = eff.layer === "channel" && reroute && reroutesChoice(reroute.fields, eff.key) ? reroute : null;
  const o = th.run_override;
  // The lineage has an override this thread did not take: this one is weaker, or was refused (recorded when it was judged), else the thread was claimed then.
  const [l] = isTerminal(th.state) ? [] : await q<{ run_override: RunOverride; code: string | null }[]>`
    select l.run_override, (select e.payload->>'code' from events e where e.thread_id = ${th.id} and e.kind = 'thread.run_override_skipped'
                            and e.payload->>'at' = l.run_override->>'at' order by e.id desc limit 1) code
    from lineages l where l.root_id = ${th.lineage_id} and l.run_override is not null`;
  const not = l && !sameOverride(l.run_override, o) ? l : null;
  return {
    key: eff.key, options: eff.options, layer: moved ? ("reroute" as const) : eff.layer, workspace: th.run_workspace, channel_run: effectiveRun(own).key, channel_options: own.options,
    by: moved || o ? snap.members.get((moved ?? o)!.by)?.handle ?? (moved ?? o)!.by : null, at: (moved ?? o)?.at ?? null,
    // Taken off while the thread is claimed: the run it has goes on, and the next one is another.
    ...(o?.ended && th.state === "claimed" ? { ended: true } : {}),
    skipped: not ? { key: runKey(not.run_override), options: effectiveRun(run, overrideLayer(not.run_override)).options, why: o?.layer === "thread" && !o.ended ? "this thread's own override is stronger" : not.code ? SKIPPED[not.code] ?? not.code : "it was set while this thread was claimed" } : null,
  };
}
