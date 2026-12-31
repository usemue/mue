// Kill switch, doctor and `why`. People, operators and admins may stop work; only admins restart it.
import { adminActor, can, hasCapability, holds, isWorkerClass, overrideReaches, ownAgentSkips, ownerAgents, refuse, runsOnSkips, visible, type Actor } from "../domain/access.ts";
import { runtimeAboveCap } from "../domain/runtime-mode.ts";
import type { Channel, Snapshot } from "../domain/config.ts";
import { environmentOn, environmentProblem, environmentState, environmentView, lacksWorktree } from "../domain/environments.ts";
import { newId } from "../domain/ids.ts";
import { forbidden, invalid, notFound } from "../domain/problem.ts";
import { optionProblem, optionsText, runKeysFor, type RunOptions, withOptions } from "../domain/run-key.ts";
import { active, pinnedFor, revisionNumber, stillActs } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { emit } from "./events.ts";
import { claimChannel, leadThreadRun } from "./leadlane.ts";
import { runLayer, threadRun } from "./override.ts";
import { threadReroute, threadSnapshot } from "./reroute.ts";
import { type Run, serverRun, stepEnvironment } from "../domain/runs.ts";
import { failingChecks } from "./sso-check.ts";
import { runnerWaits } from "./runners/work.ts";
import { wrapperOffline } from "./wrapper-online.ts";
import { channelOf, channelSlots, endClaim, classHolder, getThread, hardBlock, hardDrainFor, heldProviders, holderOf, hostLoad, offerChannels, onTerminal, ownerOfLineage, repinnedSkip, runChannels, runsOnSkip, setState, workFilterSkip, type Advert, type ThreadRow } from "./work.ts";

/**
 * Who may set a kill switch: a person, or an agent with `operator` or an admin role as it acts (a claim or lead session
 * outside a restricted channel acts as a member, ADR 0013). Never an untrusted claim (`kill` refuses it first): an
 * injected run must not halt work.
 */
function maySetKill(snap: Snapshot, actor: Actor): boolean {
  if (actor.sessionKind === "connector") return false;
  return snap.members.get(actor.memberId)?.kind === "human" || hasCapability(snap, actor, "operator");
}

export async function kill(ctx: Ctx, actor: Actor, input: { scope: "installation" | "host" | "channel_tree"; target?: string; mode?: "stop" | "drain"; reason: string }) {
  if (!input.reason?.trim()) throw invalid("missing_reason", "A kill needs a reason", { missing: ["reason"] });
  const snap = await active(ctx);
  if (actor.untrusted) throw forbidden("an untrusted claim cannot set a kill switch");
  if (!maySetKill(snap, actor)) throw refuse(snap, actor, "kill switches are set by people, operators and admins");
  let scopeId: string | null = null;
  // A host kill stops one agent's wrappers, all of them (ADR 0002, 0014): the target is the agent's handle. A handle
  // that names no agent is not found, as one that names no member.
  if (input.scope === "host") {
    const id = snap.byHandle.get(input.target ?? "");
    scopeId = id && snap.members.get(id)?.kind === "agent" ? id : null;
  }
  // A channel the actor cannot read is not found, as one that does not exist: a kill never tells which hidden ones exist.
  if (input.scope === "channel_tree") {
    const ch = snap.channels.get(input.target ?? "") ?? snap.channels.get(snap.byPath.get(input.target ?? "") ?? "");
    scopeId = ch && visible(snap, actor, ch) ? ch.id : null;
  }
  if (input.scope !== "installation" && !scopeId) throw notFound(input.scope === "host" ? "agent" : "channel");
  const mode = input.mode ?? "stop";
  const id = newId("ks");
  const ended = await tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    await t`insert into kill_switches (id, scope_kind, scope_id, mode, reason, set_by) values (${id}, ${input.scope}, ${scopeId}, ${mode}, ${input.reason}, ${actor.memberId})`;
    await emit(t, { kind: "kill.set", actor_id: actor.memberId, payload: { id, scope: input.scope, scope_id: scopeId, mode } });
    if (mode !== "stop") return 0;
    const paths = scopeId && input.scope === "channel_tree" ? snap.channels.get(scopeId)!.path : null;
    const inScope = [...snap.channels.values()].filter((c) => !paths || c.path === paths || c.path.startsWith(`${paths}/`)).map((c) => c.id);
    // A lead's wake is in scope by its thread's current channel (I3); other claims by their own.
    const claims = await t<{ id: string; thread_id: string; channel_id: string }[]>`
      select c.id, c.thread_id, c.channel_id from claims c join threads t on t.id = c.thread_id where c.status <> 'ended' and c.kind <> 'human'
        and ${claimChannel(t)} = any(${inScope}) ${input.scope === "host" ? t`and c.member_id = ${scopeId}` : t``}`;
    for (const c of claims) {
      const th = await getThread(t, c.thread_id, true);
      await endClaim(t, c.id, "killed");
      if (th.lead_of) continue; // a lead's wake only ends: its thread stays a lead thread (ADR 0009)
      const failIt = snap.channels.get(c.channel_id)?.ops.on_lost === "fail";
      await t`update threads set fail_reason = ${failIt ? "killed" : null}, resume = ${t.json({ previous_claim: c.id, outcome: "killed" })} where id = ${th.id}`;
      // Through setState, so a failed thread drops its staged run (ADR 0004); a requeue keeps an unspent one.
      await setState(t, th, failIt ? "failed" : "ready", actor.memberId, { reason: "killed", ctx });
      if (failIt) await onTerminal(ctx, t, snap, th);
    }
    return claims.length;
  });
  return { id, mode, scope: input.scope, ended_claims: ended };
}

export async function lift(ctx: Ctx, actor: Actor, id: string) {
  const snap = await active(ctx);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "only admins lift a kill switch");
  await tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    const r = await t`update kill_switches set lifted_at = now(), lifted_by = ${actor.memberId} where id = ${id} and lifted_at is null returning 1`;
    if (!r.length) throw notFound("kill switch");
    await emit(t, { kind: "kill.lifted", actor_id: actor.memberId, payload: { id } });
  });
  ctx.wake("ready");
}

export async function kills(ctx: Ctx) {
  return ctx.sql`select id, scope_kind, scope_id, mode, reason, set_by, created_at from kill_switches where lifted_at is null order by created_at desc`;
}

/** Four detectors as counts, plus the basics an operator checks first. */
export async function doctor(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  if (!hasCapability(snap, actor, "operator")) throw refuse(snap, actor, "doctor is for admins and operators");
  // Stale claims count only in channels you can read, as the claims list (`opsClaims`) shows them.
  const readable = [...snap.channels.values()].filter((ch) => visible(snap, actor, ch)).map((ch) => ch.id);
  const [row] = await ctx.sql<Record<string, number>[]>`
    select
      (select count(*)::int from claims c join threads t on t.id = c.thread_id where c.status = 'stale' and t.channel_id = any(${readable})) stale_claims,
      (select count(*)::int from claims where kind = 'human' and status = 'active' and started_at < now() - interval '24 hours') old_locks,
      (select count(*)::int from threads t where state = 'blocked' and exists (select 1 from thread_deps d join threads x on x.id = d.depends_on_id
          where d.thread_id = t.id and d.mode = 'hard' and x.state in ('failed','cancelled','migrated'))) blocked_on_failed,
      (select count(*)::int from lineages l where closed_at is null and (select count(*) from threads where lineage_id = l.root_id) > 12) long_lineages,
      (select count(*)::int from threads where state = 'ready' and updated_at < now() - interval '1 day') ready_over_a_day,
      (select count(*)::int from questions where answered_at is null and blocking and deadline < now()) overdue_asks,
      (select count(*)::int from threads t where state = 'failed' and t.channel_id = any(${[...snap.channels.keys()]})
          and not exists (select 1 from threads s where s.parent_id = t.id and s.state <> 'cancelled' and s.system_grant is null)) failed_threads,
      (select count(*)::int from config_revisions where export_status = 'failed') export_failures`;
  // Each live wrapper's free disk as it last reported it (null from older wrappers); an ephemeral one by its name too (ADR 0014).
  const hosts = await ctx.sql<{ member_id: string; name: string | null; ephemeral: boolean; last_seen_at: Date | null; disk_free_bytes: number | null; disk_total_bytes: number | null }[]>`
    select member_id, name, ephemeral, last_seen_at, disk_free_bytes::float8 disk_free_bytes, disk_total_bytes::float8 disk_total_bytes from hosts
    where pruned_at is null and runner is null order by member_id, ephemeral, created_at, id`;
  // Whether people's Google accounts still exist (ADR 0030): nobody is signed out while that cannot be asked, so it is said here.
  const signIn = await failingChecks(ctx, snap);
  return {
    checks: { ...row, sign_in_checks_failing: signIn.reduce((n, p) => n + p.accounts, 0) },
    sign_in: signIn,
    hosts: hosts.map((h) => {
      const handle = snap.members.get(h.member_id)?.handle ?? h.member_id;
      return { host: h.ephemeral && h.name ? `${handle} (${h.name})` : handle, last_seen_at: h.last_seen_at, disk_free_bytes: h.disk_free_bytes, disk_total_bytes: h.disk_total_bytes };
    }),
    kills: await kills(ctx),
  };
}

/** Why a thread is (not) offered: each eligibility input named. */
export async function why(ctx: Ctx, actor: Actor, threadId: string) {
  const snap = await active(ctx);
  const th: ThreadRow = await getThread(ctx.sql, threadId);
  const ch = channelOf(snap, actor, th);
  // A lead thread is never worked (ADR 0009): its run is its lead's, and what matters is whether that lead can wake.
  if (th.lead_of) {
    const { run, environment, problem, waiting } = await tx(ctx.sql, (t) => leadThreadRun(t, snap, th, ch));
    return {
      thread: th.id, state: th.state, run_key: run?.key ?? null, workspace: run?.workspace ?? "_none", eff_prio: th.eff_prio, humans: [], can_claim: false, repin: null,
      layer: run, environment, reroute: run?.layer === "reroute" ? await threadReroute(ctx, snap, th) : null, candidates: [], reasons: [problem?.text ?? waiting ?? []].flat(), run: null,
    };
  }
  // A run override (ADR 0023) also reaches the channel's overflow agents.
  const workers = [...snap.members.values()].filter((m) => holds(snap, m.id, "work", ch) || (th.run_override && overrideReaches(snap, m.id, ch)));
  const humans = workers.filter((m) => m.kind === "human").map((m) => m.handle);
  // A claimed or finished thread, as its last claim started.
  const seen = await threadSnapshot(ctx.sql, snap, th);
  const pinned = await pinnedFor(ctx, seen, th.config_rev), pch = pinned.channels.get(th.channel_id);
  const activeRun = ch.run ? threadRun(ch.run, th) : null, activeKey = activeRun?.key ?? ch.runKey;
  // What its pinned run asks of the model beside the effort, which a wrapper must take (`optionSkips`).
  const options = pch?.run ? threadRun(pch.run, th).options : {};
  const sameOptions = optionsText(options) === optionsText(activeRun?.options ?? {});
  // The environment its pinned step names (ADR 0029), which decides who is offered it, and the active one's.
  const environment = stepEnvironment(pch?.run), activeEnvironment = stepEnvironment(activeRun);
  // Its `prepare.sh` has no worktree to run in there, and has one now.
  const bare = lacksWorktree(pch?.run) && !lacksWorktree(activeRun);
  // A pin a config change left behind: the active revision runs this channel elsewhere, and `mue repin` applies it.
  const repin = ["ready", "waiting", "blocked"].includes(th.state) && th.config_rev !== snap.rev && (th.run_key !== activeKey || th.run_workspace !== ch.runWorkspace || !sameOptions || environment !== activeEnvironment || bare)
    ? { from: { rev: await revisionNumber(ctx.sql, th.config_rev), run_key: th.run_key, workspace: th.run_workspace },
        to: { rev: await revisionNumber(ctx.sql, snap.rev), run_key: activeKey, workspace: ch.runWorkspace } }
    : null;
  const changed = (o: RunOptions | undefined) => (sameOptions ? "" : withOptions(o, true));
  const named = (e: string | undefined) => (environment === activeEnvironment ? "" : ` with ${e === undefined ? "no environment" : `environment ${e}`}`);
  const pinNote = repin && `pinned to r${repin.from.rev}'s run ${repin.from.run_key ?? "(none)"}${changed(options)} in workspace ${repin.from.workspace}${named(environment)}${bare ? ", without the worktree its prepare.sh needs" : ""}; the active r${repin.to.rev} runs ${repin.to.run_key ?? "(none)"}${changed(activeRun?.options)} in ${repin.to.workspace}${named(activeEnvironment)}: mue repin ${th.id}`;
  const base = { thread: th.id, state: th.state, run_key: th.run_key, workspace: th.run_workspace, eff_prio: th.eff_prio, humans, can_claim: can(snap, actor, "claim", ch), repin, layer: await runLayer(ctx, ctx.sql, seen, th), reroute: await threadReroute(ctx, seen, th) };
  // A claimed thread's environment is as its claim recorded it.
  const [held] = environment === undefined || !th.claim_id ? [] : await ctx.sql<{ member_id: string; name: string; hash: string | null; running: string | null }[]>`
    select member_id, environment name, environment_hash hash, environment_running running from claims where id = ${th.claim_id} and environment is not null`;
  const environmentOf = (rows: { id: string; adverts: Partial<Advert> | null }[]) => (held
    ? { name: held.name, hash: held.hash, on: [{ agent: snap.members.get(held.member_id)?.handle ?? held.member_id, running: held.running, state: environmentState(held) }] }
    : environmentView(pinned, pch?.run, rows.flatMap((r) => (r.adverts?.runs ? [{ agent: snap.members.get(r.id)?.handle ?? r.id, advert: r.adverts }] : []))));
  // A staged run ignores dispatch and the work grant, and other workers skip it: only its own blockers count.
  if (th.run_for) {
    const { adverts, ...run } = await stagedRun(ctx, snap, th, actor, options, pch?.run ?? null);
    if (pinNote) run.blockers.unshift(pinNote);
    return { ...base, environment: environmentOf([{ id: th.run_for, adverts }]), candidates: [], reasons: [], run };
  }
  const reasons: string[] = pinNote ? [pinNote] : [];
  if (th.state !== "ready") reasons.push(`state is ${th.state}${th.state === "blocked" ? " (waiting on dependencies)" : ""}`);
  if (!th.run_key) reasons.push("the channel has no process.run or script: only people claim it");
  if (ch.ops.dispatch !== "auto") reasons.push(`dispatch is ${ch.ops.dispatch}`);
  if (ch.ops.paused) reasons.push("the channel is paused");
  if (!workers.length) reasons.push("nobody holds the work grant");
  // Each agent worker's wrapper (ADR 0002): say exactly what keeps it from this thread. Of several (ADR 0014), the one
  // most able to take it: serving, then with the step's environment, then heard from last. Only that one's provider hold is named (ADR 0014: no per-wrapper `why`).
  // A cloud run (ADR 0028) is taken by an agent's runner, anything else by its wrapper.
  const cloud = serverRun(th.run_key);
  const wrappers = await ctx.sql<{ id: string; host_id: string | null; runner: string | null; adverts: Partial<Advert> | null; draining_at: Date | null; disabled_at: Date | null; last_seen_at: Date | null }[]>`
    select distinct on (m.id) m.id, h.id host_id, h.runner, h.adverts, h.draining_at, m.disabled_at, h.last_seen_at from members m left join hosts h on h.member_id = m.id and h.pruned_at is null and (h.runner is not null) = ${cloud}
    where m.id = any(${workers.filter((m) => m.kind === "agent").map((m) => m.id)})
    order by m.id, (h.draining_at is null and h.adverts ? 'runs') desc nulls last, ${advertises(ctx, pch?.run)} desc, h.last_seen_at desc nulls last`;
  if (environment !== undefined && !cloud && !wrappers.some((h) => environmentOn(h.adverts ?? {}, environment))) {
    reasons.push(`no wrapper advertises environment \`${environment}\`, of the agents that work here: a machine that has it says so (environments: in its host.yaml)`);
  }
  // `runs_on: owner` (ADR 0020): whose agents may take it, said once, then each agent's own reason below.
  const owned = ch.ops.runs_on === "owner";
  const ownerId = owned ? await ownerOfLineage(ctx.sql, th.lineage_id) : null;
  const eligible = owned ? ownerAgents(snap, ch, ownerId, !!th.run_override) : [];
  const at = (id: string) => `@${snap.members.get(id)?.handle ?? id}`;
  if (owned && !eligible.length) {
    reasons.push(ownerId
      ? `#${ch.path} runs on the lineage owner's agents, and ${at(ownerId)} has no agent (manager: ${snap.members.get(ownerId)?.handle ?? ownerId}) that works it: enrol one, or hand it off (mue owner ${th.id} --to <handle>)`
      : `#${ch.path} runs on the lineage owner's agents; this lineage has no owner, and no pooled agent works it: hand it to someone (mue owner ${th.id} --to <handle>)`);
  } else if (owned) {
    const live = eligible.filter((id) => !wrapperOffline(wrappers.find((x) => x.id === id)));
    if (!live.length) {
      reasons.push(`#${ch.path} runs on ${ownerId ? `${at(ownerId)}'s` : "pooled"} agents (${eligible.map(at).join(", ")}), and none has a wrapper online: it starts when one is back${ownerId ? `, or run it elsewhere with mue run ${th.id} --for <an agent you manage>, or hand it off (mue owner ${th.id} --to <handle>)` : ""}`);
    }
  }
  const asked = th.run_key && th.run_key !== "script" ? pch?.process.run?.runtime_mode : undefined;
  const candidates: string[] = [];
  for (const w of workers.filter((m) => m.kind === "agent")) {
    const h = wrappers.find((x) => x.id === w.id);
    // The one online rule (`wrapperOffline`), as the owner-run FYI and a lead's wake read it.
    const off = wrapperOffline(h);
    if (off === "suspended") {
      reasons.push(`@${w.handle} is suspended`);
      continue;
    }
    if (cloud && !h?.runner) {
      reasons.push(`@${w.handle} is on no cloud runner (agents: in ops/runners.yaml)`);
      continue;
    }
    if (!h || off === "none" || off === "no_runs") {
      reasons.push(`@${w.handle} has no wrapper: enrol one (mue ticket host ${w.handle}, then mue host enrol)`);
      // A worker class's hold outlives its machines: a new one would not be offered this.
      const held = isWorkerClass(snap, w.id) ? await holdReason(ctx, classHolder(w.id), w.handle, th.run_key) : null;
      if (held) reasons.push(held);
      continue;
    }
    if (off === "draining") {
      reasons.push(`@${w.handle}'s wrapper is stopped (drained)`);
      continue;
    }
    // A staged thread returned above, so the lineage's owner, read once, is all `runsOnSkips` needs.
    const owner = owned ? runsOnSkips(snap, w.id, ch, ownerId) : null;
    if (owner) {
      reasons.push(`@${w.handle}: ${owner}`);
      continue;
    }
    // A reroute's prompt that a person's own agent does not take (ADR 0027).
    const own = ownAgentSkips(snap, w.id, ch);
    if (own) {
      reasons.push(own);
      continue;
    }
    const waits = h.runner ? await runnerWaits(ctx.sql, snap, h.runner, w.id, ch, pch, th) : null;
    if (waits) {
      reasons.push(`@${w.handle}: ${waits}`);
      continue;
    }
    if (owned && off === "offline") {
      reasons.push(`@${w.handle}'s wrapper is offline (${h.last_seen_at ? `last seen ${h.last_seen_at.toISOString()}` : "never heard from"}): it starts when the wrapper is back`);
      continue;
    }
    const advert = h.adverts as Advert;
    const ceiling = runtimeAboveCap(asked, advert.runtime_mode);
    const okRun = th.run_key ? runKeysFor(advert).includes(th.run_key) : false;
    const refuses = okRun ? optionProblem(advert, th.run_key!, options) : null;
    const okWs = th.run_workspace === "_none" || advert.workspaces.includes(th.run_workspace);
    const chans = await tx(ctx.sql, (t) => offerChannels(t, snap, w.id, false, !!th.run_override));
    // Its work filter (ADR 0009) by name, apart from the channel-wide filters.
    const skipped = await workFilterSkip(ctx.sql, snap, w.id, th, actor);
    const okCh = chans.some((c) => c.id === ch.id);
    const lacks = environmentProblem(advert, pch?.run);
    const ok = okRun && !refuses && okWs && okCh && !skipped && !ceiling && !lacks;
    // hard_concurrency (either way: this channel's own, or a claim that wrapper runs), as offer() counts it, and a thread
    // ranked ahead that the wrapper drains for.
    const hard = th.state === "ready" && ok && h.host_id ? await hardReason(ctx, snap, w.id, h.host_id, advert, ch, th, w.handle, actor) : null;
    // A hold on the thread's provider there (a usage limit, a sign-in failure), as offer() skips it.
    const held = ok && h.host_id ? await holdReason(ctx, await holderOf(ctx.sql, h.host_id), w.handle, th.run_key) : null;
    if (hard) reasons.push(hard);
    else if (held) reasons.push(held);
    else if (ok) candidates.push(`@${w.handle}`);
    else reasons.push(`@${w.handle}: ${[!okRun && `does not advertise ${th.run_key}`, refuses, !okWs && `no workspace ${th.run_workspace}`, lacks, skipped && `work_filter skips it: ${skipped}`, !okCh && !skipped && "channel filtered (kill, sensitive or dispatch)", ceiling].filter(Boolean).join("; ")}`);
  }
  return { ...base, environment: environmentOf(wrappers), candidates, reasons, run: null };
}

/** SQL: whether the wrapper `h` advertises this environment (`environmentProblem`), to pick the one of an agent's to name. The same for all when the step names none. */
const advertises = (ctx: Ctx, run: Run | null | undefined) => {
  const name = stepEnvironment(run);
  return name === undefined ? ctx.sql`false::boolean` : ctx.sql`coalesce(h.adverts @> ${ctx.sql.json({ environments: [{ name }], ...(run?.prepares ? { prepares: true } : {}) })}, false)`;
};

/**
 * A holder's hold (`holderOf`) on a run's provider (provider_holds, as offer() reads it: heldProviders), in why's words, or null: a
 * usage limit or a sign-in failure, until its time, then probing (one run at a time until one gets through).
 */
async function holdReason(ctx: Ctx, holder: string, handle: string, runKey: string | null): Promise<string | null> {
  const provider = runKey?.split(":")[0];
  const hold = provider ? (await tx(ctx.sql, (t) => heldProviders(t, holder))).find((x) => x.provider === provider) : undefined;
  if (!provider || !hold) return null;
  const auth = hold.reason === "auth";
  if (hold.probing) return `@${handle} is probing ${provider} after ${auth ? "a sign-in failure" : "a usage limit"}: one run at a time there until one gets through`;
  return auth
    ? `@${handle}'s ${provider} could not sign in: held there until ${hold.until.toISOString()} (${holder.startsWith("class:") ? "give its machines a key or login that works" : "sign it in again on that machine"})`
    : `@${handle}'s ${provider} account is on a usage hold until ${hold.until.toISOString()}`;
}

/**
 * What hard_concurrency says keeps a ready thread off `@handle`'s wrapper (offer's own checks), or null. Another
 * channel's thread is named only to a viewer who reads that channel; the verdict is the same either way.
 */
async function hardReason(ctx: Ctx, snap: Snapshot, agentId: string, hostId: string, advert: Advert, ch: Channel, th: ThreadRow, handle: string, viewer: Actor): Promise<string | null> {
  const load = await hostLoad(ctx.sql, snap, hostId);
  const block = hardBlock(snap, load, ch, handle, viewer);
  if (block) return block;
  const ahead = await tx(ctx.sql, (t) => hardDrainFor(ctx, t, snap, { agentId, hostId }, advert, load, th));
  if (!ahead) return null;
  const what = visible(snap, viewer, ahead.channel) ? `${ahead.id} in ${ahead.channel.path}` : "a thread in a channel you cannot read";
  return `@${handle} is draining for ${what} (hard_concurrency ${ahead.channel.ops.hard_concurrency}), ranked ahead of this: ${load.live} live claim${load.live === 1 ? "" : "s"} there, nothing ranked below it starts there meanwhile`;
}

/**
 * A staged run (ADR 0004): for whom, and everything that keeps that agent from starting it. The
 * provider holds and channel slots come from the same helpers offer() uses, so the two agree.
 */
async function stagedRun(ctx: Ctx, snap: Awaited<ReturnType<typeof active>>, th: ThreadRow, viewer: Actor, options: RunOptions, pinnedRun: Run | null) {
  const a = snap.members.get(th.run_for!);
  const handle = a?.handle ?? th.run_for!;
  const blockers: string[] = [];
  if (th.state !== "ready") blockers.push(`the thread is ${th.state}: the run starts once it is ready`);
  const cloud = serverRun(th.run_key);
  const [h] = await ctx.sql<{ host_id: string | null; runner: string | null; adverts: Partial<Advert> | null; draining_at: Date | null; disabled_at: Date | null; live: number }[]>`
    select h.id host_id, h.runner, h.adverts, h.draining_at, m.disabled_at,
           (select count(*)::int from claims c where c.member_id = m.id and c.kind in ('agent','script') and c.status in ('offered','active')) live
    from members m left join hosts h on h.member_id = m.id and h.pruned_at is null and (h.runner is not null) = ${cloud} where m.id = ${th.run_for}
    order by (h.draining_at is null and h.adverts ? 'runs') desc nulls last, ${advertises(ctx, pinnedRun)} desc, h.last_seen_at desc nulls last limit 1`;
  if (!a) blockers.push(`@${handle} is no longer a member`);
  else if (h?.disabled_at) blockers.push(`@${handle} is suspended`);
  else if (cloud && !h?.runner) blockers.push(`@${handle} is on no cloud runner (agents: in ops/runners.yaml)`);
  else if (!h?.adverts?.runs) blockers.push(`@${handle} has no wrapper: enrol one (mue ticket host ${handle}, then mue host enrol)`);
  else if (h.draining_at) blockers.push(`@${handle}'s wrapper is stopped (drained)`);
  else {
    const advert = h.adverts as Advert;
    if (!th.run_key || !runKeysFor(advert).includes(th.run_key)) blockers.push(`@${handle} does not advertise ${th.run_key ?? "a runner"} (${th.run_override ? "its run override" : "the channel's process.run"})`);
    const refuses = th.run_key ? optionProblem(advert, th.run_key, options) : null;
    if (refuses) blockers.push(`@${handle}: ${refuses}`);
    if (th.run_workspace !== "_none" && !advert.workspaces.includes(th.run_workspace)) blockers.push(`@${handle} has no workspace ${th.run_workspace}`);
    const lacks = environmentProblem(advert, pinnedRun);
    if (lacks) blockers.push(`@${handle} ${lacks}`);
    const chans = await tx(ctx.sql, (t) => runChannels(t, snap, th.run_for!));
    const ch = snap.channels.get(th.channel_id);
    const waits = h.runner && ch ? await runnerWaits(ctx.sql, snap, h.runner, th.run_for!, ch, (await pinnedFor(ctx, snap, th.config_rev)).channels.get(th.channel_id), th) : null;
    if (waits) blockers.push(waits);
    const skipped = await workFilterSkip(ctx.sql, snap, th.run_for!, th, viewer);
    // A stage whose stager `runs_on: owner` no longer exempts (ADR 0020) waits for the owner's agents like any other run.
    const owner = await runsOnSkip(ctx.sql, snap, th.run_for!, th);
    // A stage a person's own agent does not take from its stager, or here (ADR 0027).
    const own = ch ? ownAgentSkips(snap, th.run_for!, ch, th.run_by) ?? (await repinnedSkip(ctx.sql, snap, th.run_for!, th)) : null;
    if (own) blockers.push(own);
    else if (skipped) blockers.push(`@${handle}'s work_filter skips it: ${skipped}`);
    else if (owner) blockers.push(`@${handle}: ${owner}, and whoever staged it neither runs @${handle} nor administers the channel`);
    else if (!chans.some((c) => c.id === th.channel_id)) blockers.push(ch?.ops.paused ? "the channel is paused" : `@${handle} cannot run here now (kill switch, sensitive tree, read access or work_filter)`);
    if (!h.runner && th.run_mode !== "now" && h.live >= advert.capacity) blockers.push(`@${handle} is at capacity (${h.live}/${advert.capacity}): ${th.run_mode} starts when a slot frees`);
    const held = h.host_id ? await holdReason(ctx, await holderOf(ctx.sql, h.host_id), handle, th.run_key) : null;
    if (held) blockers.push(held);
    // hard_concurrency as why's wrapper lines say it: a cap the wrapper is at, or a thread ranked ahead it drains for.
    const hard = th.state === "ready" && ch && h.host_id ? await hardReason(ctx, snap, th.run_for!, h.host_id, advert, ch, th, handle, viewer) : null;
    if (hard) blockers.push(hard);
    if (ch?.ops.max_concurrent !== undefined) {
      const slots = await tx(ctx.sql, (t) => channelSlots(t, th.channel_id));
      if (!slots.free) blockers.push(`${ch.path} has all ${ch.ops.max_concurrent} max_concurrent slots taken (${slots.held.join(", ") || "none free"}): the run starts when one frees`);
    }
  }
  return { for: handle, mode: th.run_mode, at: th.run_at, by: snap.members.get(th.run_by ?? "")?.handle ?? null, blockers, adverts: h?.adverts ?? null };
}
