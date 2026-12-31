// Read views (bounded: lists ≤ 20 rows by default, views ≤ 100). Hidden = missing (invariant 17).
import { emailNeeds, hasRoute, rowEmail, threadEmail } from "./email.ts";
import { proposalCards, proposalCount } from "./proposals.ts";
import { openSignupCount, openSignups } from "./signups.ts";
import { adminActor, adminInOwnSession, can, canCreateDocIn, directsLead, hasCapability, holds, isChannelAdmin, isWorkerClass, mayManageClass, mayOverrideRun, mayReroute, overrideReaches, planReadable, visible, workChannels, type Actor, type ThreadTags } from "../domain/access.ts";
import { dirname, fleetOfflineAfter, joinPath, resolveChannelRef, type Channel, type CompiledSuccessor, type Snapshot } from "../domain/config.ts";
import { parse as parseYaml } from "../domain/config-yaml.ts";
import { projectionPreview } from "../domain/email.ts";
import { advertisedEnvironments } from "../domain/environment-advert.ts";
import { type ClaimEnvironment, environmentState } from "../domain/environments.ts";
import { planExit, renderExits } from "../domain/exits.ts";
import { invalid, notFound } from "../domain/problem.ts";
import { configOf } from "../domain/reroute.ts";
import { advertRuns, optionsByModel } from "../domain/run-key.ts";
import { active, pinnedFor, revisionNumber, snapshotFor } from "./config.ts";
import { sensitiveClaim } from "./content.ts";
import { filesOf } from "./files.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { flowCounts, lineageExperiments, readsArms } from "./experiments.ts";
import { holdsByHolder } from "./holds.ts";
import { openHookUrl } from "./hooks.ts";
import { leadThreadRun } from "./leadlane.ts";
import { offeredKeys, offeringAdverts, runLayer } from "./override.ts";
import { listPreviews } from "./previews.ts";
import { rerouteView, threadReroute, threadSnapshot } from "./reroute.ts";
import { threadProjects } from "./tags.ts";
import { askTags, channelOf, classHolder, followUps, getThread, isTerminal, leadExitsHelp, leadsOf, leadTags, mayAnswerAsk, mayCancel, mayEdit, mayHandOff, mayOperate, mayPassAsks, mayRelease, mayRename, maySettle, mayUnstage, openAsks, retryRepins, retryVerdict, runTargets, swarmOwners, talksToLead, type OpenAsk, type ThreadRow } from "./work.ts";

/**
 * An ask as `viewer` may see it: a `to: lead` ask (`lead:<slug>:<owner id>`) names its project only to a viewer who reads
 * that project's plan (`planReadable`), and reads `to_id: "lead"` to anyone else (a hidden project is missing,
 * invariant 17). The routing target stays on the server; the thread page, the inbox and the CLI all show this.
 */
export function askView<Q extends { to_id: string | null }>(snap: Snapshot, viewer: Actor, q: Q): Q {
  return q.to_id?.startsWith("lead:") && !planReadable(snap, viewer, q.to_id.split(":")[1]!) ? { ...q, to_id: "lead" } : q;
}

/** Leads' tags (`leadTags`) for each of `rows`, by thread ID: none for an actor that is no lead session. */
async function leadTagsOf(ctx: Ctx, actor: Actor, rows: Pick<ThreadRow, "id" | "lead_of">[]): Promise<Map<string, ThreadTags | undefined>> {
  return new Map(await Promise.all(rows.map(async (r) => [r.id, await leadTags(ctx.sql, actor, r)] as const)));
}

export function memberView(snap: Snapshot, id: string | null) {
  if (!id) return { id: null, handle: "system", name: "Mue", kind: "system" };
  const m = snap.members.get(id);
  if (m) return { id, handle: m.handle, name: m.name, kind: m.kind };
  return { id, handle: id, name: "former member", kind: "unknown" };
}

function readable(snap: Snapshot, actor: Actor, channelId: string): boolean {
  const ch = snap.channels.get(channelId);
  return !!ch && can(snap, actor, "read", ch);
}

function channelSummary(ch: Channel) {
  return { id: ch.id, path: ch.path, title: ch.title, description: ch.description, parent_id: ch.parentId, status: ch.status, has_process: !!ch.process.exits, run_key: ch.runKey, environment: ch.run?.environment ?? null, dispatch: ch.ops.dispatch, paused: ch.ops.paused, priority: ch.ops.priority, order: ch.ops.order, runs_on: ch.ops.runs_on ?? "pool", restricted: ch.restricted, sensitive: ch.sensitive };
}

export async function me(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const m = snap.members.get(actor.memberId);
  return {
    member: memberView(snap, actor.memberId), role: m?.role ?? null, teams: m?.teams ?? [],
    session: actor.sessionKind, claim_id: actor.claimId ?? null, installation: snap.installation.name,
    config: { rev: snap.rev, number: await revisionNumber(ctx.sql, snap.rev) },
    hidden_channels: snap.hidden.get(actor.memberId) ?? [],
    // What the operator routes let you do, by their own checks (ops.doctor, ops.lift, ops.remotes, people.audit,
    // connectors.list and links.list --all, runners.list), and previews.list.
    can: {
      doctor: hasCapability(snap, actor, "operator"), lift: adminActor(snap, actor), remotes: adminActor(snap, actor), audit_others: adminActor(snap, actor),
      connectors: adminInOwnSession(snap, actor), runners: adminActor(snap, actor),
      // Live previews (ADR 0022) are on: everyone lists the ones they may see.
      previews: !!ctx.previewDomain,
    },
  };
}

export async function listChannels(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const chans = [...snap.channels.values()].filter((c) => visible(snap, actor, c));
  const ids = chans.map((c) => c.id);
  const counts = await ctx.sql<{ channel_id: string; state: string; n: number }[]>`
    select channel_id, state, count(*)::int n from threads where channel_id = any(${ids}) and state in ('ready','claimed','waiting','blocked') group by 1, 2`;
  const by = new Map<string, Record<string, number>>();
  for (const r of counts) by.set(r.channel_id, { ...(by.get(r.channel_id) ?? {}), [r.state]: r.n });
  const asks = await ctx.sql<{ thread_id: string; channel_id: string; lead_of: string | null; to_kind: string; to_id: string | null }[]>`
    select q.thread_id, t.channel_id, t.lead_of, q.to_kind, q.to_id from questions q join threads t on t.id = q.thread_id
    where q.answered_at is null and q.blocking and q.to_kind in ('member','role') and t.channel_id = any(${ids})`;
  const mine = new Map<string, number>();
  const tagsOf = await askTags(ctx.sql, asks);
  for (const q of asks) {
    // Counted only where the server would take the answer (mayAnswerAsk), so the badge never leads to a refusal.
    if ((q.to_kind !== "member" || q.to_id === actor.memberId) && mayAnswerAsk(snap, actor, q, { id: q.thread_id, channel_id: q.channel_id, lead_of: q.lead_of }, tagsOf.get(q.thread_id))) mine.set(q.channel_id, (mine.get(q.channel_id) ?? 0) + 1);
  }
  return chans
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((c) => ({ ...channelSummary(c), counts: by.get(c.id) ?? {}, for_me: mine.get(c.id) ?? 0, can_post: can(snap, actor, "post", c), router: !!c.experiment, works: holds(snap, actor.memberId, "work", c), admin: isChannelAdmin(snap, actor, c) }));
}

/** The flow map: every route between channels you can see (exit successors, on_error fallbacks) and the
 *  threads that actually took each one in the last 30 days. Targets chosen at exit time (`fields.*`) are left out. */
export async function channelFlow(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const seen = new Set([...snap.channels.values()].filter((c) => visible(snap, actor, c)).map((c) => c.id));
  // An exit through an experiment's out label carries `closes` (the router's id): the canvas draws it through a
  // virtual counter node (ADR 0008). A router's edges to its arms are named `arm <id>`.
  type Edge = { from: string; to: string; exits: { name: string; kind: string; closes?: string }[]; on_error: boolean; threads: number };
  const edges = new Map<string, Edge>();
  const edge = (from: string, to: string) => {
    const k = `${from}>${to}`;
    if (!edges.has(k)) edges.set(k, { from, to, exits: [], on_error: false, threads: 0 });
    return edges.get(k)!;
  };
  for (const ch of snap.channels.values()) {
    if (!seen.has(ch.id)) continue;
    for (const [name, e] of Object.entries(ch.process.exits ?? {})) {
      for (const s of e.create ?? []) {
        const to = s.channel.startsWith("fields.") ? null : resolveChannelRef(snap, ch.path, s.channel);
        const ed = to && seen.has(to) ? edge(ch.id, to) : null;
        // The router's id only for a viewer who can read the router (ADR 0008 I6); otherwise the field is left out.
        const closes = (s as CompiledSuccessor).closes;
        if (ed && !ed.exits.some((x) => x.name === name)) ed.exits.push({ name, kind: e.kind, ...(closes && seen.has(closes) ? { closes } : {}) });
      }
    }
    for (const a of ch.experiment?.arms ?? []) if (seen.has(a.channelId)) edge(ch.id, a.channelId).exits.push({ name: `arm ${a.id}`, kind: "settle" });
    const fb = ch.process.on_error ? resolveChannelRef(snap, ch.path, ch.process.on_error.channel) : null;
    if (fb && seen.has(fb)) edge(ch.id, fb).on_error = true;
  }
  // A thread routed through an experiment is created in an arm with its parent in the source step: it counts on
  // source → router and router → arm (routers hold no threads), for a viewer who sees the router. An entry created
  // in the window joined a segment open then, so segments closed before the window are skipped.
  const traffic = await ctx.sql<{ from_id: string; to_id: string; router_id: string | null; n: number }[]>`
    with entries as (select s.channel_id router_id, e.id thread_id from experiment_segments s, unnest(s.entry_thread_ids) e(id)
      where s.closed_at is null or s.closed_at > now() - interval '30 days')
    select p.channel_id from_id, t.channel_id to_id, x.router_id, count(*)::int n from threads t join threads p on p.id = t.parent_id
    left join entries x on x.thread_id = t.id
    where t.created_at > now() - interval '30 days' group by 1, 2, 3`;
  for (const r of traffic) {
    if (!seen.has(r.from_id) || !seen.has(r.to_id)) continue;
    if (r.router_id && seen.has(r.router_id)) {
      edge(r.from_id, r.router_id).threads += r.n;
      edge(r.router_id, r.to_id).threads += r.n;
    } else edge(r.from_id, r.to_id).threads += r.n;
  }
  const channels = [...snap.channels.values()].filter((c) => seen.has(c.id)).map((c) => channelDesign(snap, c, seen));
  return { days: 30, edges: [...edges.values()], channels, experiments: await flowExperiments(ctx, snap, actor, seen) };
}

/**
 * The experiments the canvas draws and edits (ADR 0008): a router you can see, with its arms, weights and out.to.
 * The live counts (lineages assigned per arm, segments that reached out, both in the last 30 days) only for a reader
 * of its report: read on the router and on every channel of every arm (I6); otherwise they are null. They come from
 * the report's reader-filtered lineages (`flowCounts`), so they never count a row the report hides.
 */
async function flowExperiments(ctx: Ctx, snap: Snapshot, actor: Actor, seen: ReadonlySet<string>) {
  const routers = [...snap.channels.values()].filter((c) => c.experiment && seen.has(c.id));
  if (!routers.length) return [];
  return Promise.all(routers.map(async (r) => {
    const x = r.experiment!;
    // The gate, then the report's own row filter: only rows the reader can read now are counted.
    const live = can(snap, actor, "read", r) && readsArms(snap, actor, r) ? await flowCounts(ctx, snap, actor, r) : null;
    return {
      id: r.id, path: r.path, salt: x.salt, status: x.status, winner: x.winner, to: seen.has(x.toId) ? x.toId : null,
      arms: x.arms.map((a) => ({ id: a.id, channel: seen.has(a.channelId) ? a.channelId : null, weight: a.weight, n: live ? live.arms[a.id] ?? 0 : null })),
      out_n: live ? live.out : null,
    };
  }));
}

/** A prompt, policy or script reference as a config path: relative to the channel's file, or absolute from a base. */
const assetPath = (ch: Channel, p: string | undefined) => (p ? (p.startsWith("/") ? p.slice(1) : joinPath(dirname(ch.file), p)) : null);

/** What the flow canvas shows and edits for a channel: its resolved process, who works it and where its exits
 *  lead. `*_own` says whether the channel's own file sets the value (otherwise a base or parent does). */
function channelDesign(active: Snapshot, rerouted: Channel, seen: ReadonlySet<string>) {
  // The canvas edits the configuration, so it shows it without the channel's reroute, which `reroute` says apart (ADR 0023).
  const snap = configOf(active), ch = snap.channels.get(rerouted.id) ?? rerouted;
  const reroute = active.reroutes?.get(ch.id);
  let own: { process?: { run?: unknown }; access?: { grants?: { work?: unknown } } } = {};
  try { own = (parseYaml(snap.files[ch.file] ?? "") ?? {}) as typeof own; } catch { /* compiled, so it parses */ }
  const asset = (p: string | undefined) => assetPath(ch, p);
  const promptFile = asset(ch.process.prompt);
  const users = promptFile ? [...snap.channels.values()].filter((c) => assetPath(c, c.process.prompt) === promptFile).length : 0;
  const target = (rel: string) => { const id = rel.startsWith("fields.") ? null : resolveChannelRef(snap, ch.path, rel); return id && seen.has(id) ? id : null; };
  return {
    id: ch.id,
    file: ch.file,
    kind: ch.process.script ? "code" : ch.process.run ? "agent" : ch.process.exits ? "people" : "conversation",
    run: ch.process.run && ch.run ? { ...ch.process.run, adapter: ch.run.adapter, provider: ch.run.provider } : null,
    run_own: !!own.process?.run,
    prompt_file: promptFile,
    prompt_users: users,
    policies: (ch.process.policy ?? []).map(asset),
    script_file: asset(ch.process.script),
    workers: ch.grants.work,
    workers_own: !!own.access?.grants?.work,
    // Agents only a run override reaches (ADR 0023), and whether the channel takes overrides at all.
    overflow: ch.grants.overflow,
    run_override: ch.ops.run_override ?? "allow",
    reroute: reroute ? rerouteView(active, reroute) : null,
    agents: ch.ops.agents ?? null,
    max_concurrent: ch.ops.max_concurrent ?? null,
    hard_concurrency: ch.ops.hard_concurrency ?? null,
    // Who runs its threads (ADR 0020): `owner`, the lineage owner's agents; `pool`, any work holder.
    runs_on: ch.ops.runs_on ?? "pool",
    schedules: (ch.ops.schedules ?? []).filter((s) => s.enabled !== false).length,
    // `new_lineage`: the targets this exit only starts as a new lineage (new_lineage or from_task), so the same
    // lineage does not go on there; the canvas walks the rest, as the compiler's arm channel sets do (ADR 0008).
    exits: Object.entries(ch.process.exits ?? {}).map(([name, e]) => {
      const ids = (specs: readonly { channel: string }[]) => [...new Set(specs.map((s) => target(s.channel)).filter((x): x is string => !!x))];
      const same = new Set(ids((e.create ?? []).filter((s) => !s.new_lineage && !s.from_task)));
      const targets = ids(e.create ?? []);
      return { name, kind: e.kind, description: e.description ?? "", targets, new_lineage: targets.filter((t) => !same.has(t)) };
    }),
    on_error: ch.process.on_error ? target(ch.process.on_error.channel) : null,
    /** A router's path, for the experiment page (ADR 0008); null for an ordinary step. */
    experiment: ch.experiment ? ch.path : null,
  };
}

export function threadSummary(snap: Snapshot, t: ThreadRow & { owner_id?: string | null; last_at?: Date; claim_member?: string | null; claim_status?: string | null }) {
  return {
    id: t.id, title: t.title, state: t.state, channel_id: t.channel_id, channel_path: snap.channels.get(t.channel_id)?.path ?? "(retired)",
    lineage_id: t.lineage_id, parent_id: t.parent_id, priority: t.priority, eff_prio: t.eff_prio, prio: t.prio, trust: t.trust,
    exit: t.exit, summary: t.summary, fail_reason: t.fail_reason, author: memberView(snap, t.author_id), created_at: t.created_at, updated_at: t.updated_at,
    ...(t.claim_member !== undefined ? { claim: t.claim_member ? { member: memberView(snap, t.claim_member), status: t.claim_status } : null } : {}),
    run: t.run_for ? { for: memberView(snap, t.run_for), mode: t.run_mode, at: t.run_at, by: memberView(snap, t.run_by) } : null,
    lead_of: t.lead_of ?? null,
  };
}

/**
 * Per-action permissions for one thread, computed with the same rules the verbs enforce; the web only renders them.
 * One function for the thread page (threadDetail) and the channel list's rows (channelThreads), so they cannot drift.
 * `claimMember`: who holds the thread's current claim; `retry`: retryVerdict's answer for a failed thread, else null;
 * `sensitive`: set when the actor's claim is in a sensitive tree (sensitiveClaim); `runTargets`: runTargets() for the thread (its lineage owner's);
 * `tags`: the thread's project tags for a lead session (`leadTags`), so what its project lead may do shows too. It is
 * required, though undefined for anyone else, so no caller can leave a lead's powers out by forgetting it.
 */
export function threadCan(snap: Snapshot, actor: Actor, ch: Channel, th: ThreadRow, f: { ownerId: string | null | undefined; swarmOwner?: string | undefined; claimMember: string | null | undefined; retry: { ok: boolean } | null; sensitive: unknown; runTargets: readonly string[]; tags: ThreadTags | undefined; /** The asks it waits on (`openAsks`), and the tags they are judged by (`askTags`). */ asks: OpenAsk[]; askTags: ThreadTags | undefined; /** A lead thread's lead. */ leadId: string | null | undefined }) {
  const run = !!th.run_key && ["ready", "blocked", "waiting"].includes(th.state) && f.runTargets.length > 0;
  // A lead thread (ADR 0009) is only talked to: every verb refuses it (refuseLead), and whoever may post in its
  // channel talks to the lead (talksToLead); the page offers nothing else there.
  if (th.lead_of) {
    return { reply: talksToLead(snap, actor, ch) && directsLead(snap, actor.memberId, f.leadId), rename: mayRename(snap, actor, ch, th, undefined), claim: false, settle: false, release: false, admin: false, priority: false, ready: false, reopen: false, retry: false, retry_repin: false, repin: false, rework: false, cancel: false, fail: false, waive: false, unstage: false, override: false, tag: false, ref: false, learn: false, run: false, hand_off: false };
  }
  // The verbs' own rule (mayOperate), so a claim's scoped grant counts here as it does there.
  const operate = (verb: string) => mayOperate(snap, actor, ch, th, verb, f.tags);
  const owner = f.ownerId === actor.memberId;
  const human = snap.members.get(actor.memberId)?.kind === "human";
  const s = th.state;
  return {
    reply: can(snap, actor, "reply", ch) || th.claim_id === actor.claimId,
    rename: mayRename(snap, actor, ch, th, f.tags),
    claim: s === "ready" && human && can(snap, actor, "claim", ch),
    settle: (s === "claimed" && f.claimMember === actor.memberId) || ((s === "ready" || s === "waiting") && maySettle(snap, actor, ch, th, f.tags, s === "waiting" ? f.asks : [], f.askTags)),
    release: s === "claimed" && mayRelease(snap, actor, ch, f.claimMember, f.tags),
    admin: isChannelAdmin(snap, actor, ch),
    priority: operate("priority"),
    ready: s === "waiting" && (operate("ready") || owner || can(snap, actor, "claim", ch)) && mayPassAsks(snap, actor, th, f.asks, f.askTags),
    reopen: s === "settled" && operate("reopen"),
    retry: !!f.retry?.ok,
    // Whether that retry re-pins (retryRepins, the verb's rule): only then does the page send `repin: true`.
    retry_repin: !!f.retry?.ok && retryRepins(snap, actor, ch, th, f.tags),
    // Work that has not started, pinned to an older revision than the active one.
    repin: ["ready", "waiting", "blocked"].includes(s) && operate("repin") && th.config_rev !== snap.rev,
    rework: isTerminal(s) && operate("rework"),
    // A failed thread may be cancelled, to take it off the failed list (ADR 0010).
    // The `cancel` verb's own rule (`mayRunVerb`): the lineage's owner, or the owner of the swarm this thread is a seat of.
    cancel: (!isTerminal(s) || s === "failed") && (mayCancel(snap, actor, ch, th, f.ownerId, f.tags) || (!!f.swarmOwner && mayCancel(snap, actor, ch, th, f.swarmOwner, f.tags))),
    fail: !isTerminal(s) && operate("fail"),
    // Turn a hard dependency soft (threads.waive); the web offers it on each hard row of depends_on.
    waive: operate("waive"),
    // `overrideRun`'s rule (ADR 0023), for a person: a claim or a wake uses the CLI, which answers for itself.
    override: !!th.run_key && th.run_key !== "script" && !isTerminal(s) && !actor.claimId && ch.ops.run_override !== "deny" && mayOverrideRun(snap, actor, ch, f.ownerId ?? null, f.tags),
    // Not while the run is being offered: it starts or lapses on its own.
    unstage: s !== "claimed" && mayUnstage(snap, actor, ch, th, f.ownerId ?? null),
    tag: !actor.untrusted,
    // setRef's rule: the thread's worker or a claim holder.
    ref: th.claim_id === actor.claimId || can(snap, actor, "claim", ch),
    // Record a learning from this thread (learn): addLearning writes a new file under learnings/ whose name is made at
    // write time, so writeDoc's check (mayWrite) on a new child of that folder, and its refusal of a sensitive claim.
    learn: !f.sensitive && canCreateDocIn(snap, actor, "learnings/"),
    // Run it with an agent (threads.run): work not yet started, with an agent the actor may stage it for.
    run,
    // Hand the lineage to another owner (threads.owner, ADR 0020): the verb's own rule (mayHandOff).
    hand_off: mayHandOff(snap, actor, f.ownerId),
  };
}

export async function channelThreads(ctx: Ctx, actor: Actor, channelRef: string, opts: { state?: string; limit?: number; before?: string }) {
  const snap = await active(ctx);
  const ch = snap.channels.get(channelRef) ?? snap.channels.get(snap.byPath.get(channelRef) ?? "");
  if (!ch || !visible(snap, actor, ch)) throw notFound("channel");
  const limit = Math.min(opts.limit ?? 50, 100);
  // Open is work still to do: a waiting thread (a question, a follow-up, a parked step) has its own tab. `unfinished` is
  // open and waiting together (every thread not yet done: what "in flight" means to a lead or a gate); `all` is every state.
  const open = ["blocked", "ready", "claimed"];
  const states = opts.state === "open" ? open : opts.state === "unfinished" ? [...open, "waiting"] : opts.state === "done" ? ["settled", "failed", "cancelled", "migrated"] : opts.state && opts.state !== "all" ? [opts.state] : null;
  // ops.order: a pile shows the latest activity first, a queue the oldest thread first, wherever replies land.
  // `before` is a page's `next`: its last row's sort key (whole microseconds) and id, so the next page starts
  // exactly after it in either direction.
  const queue = ch.ops.order === "queue";
  const sortKey = queue ? ctx.sql`(extract(epoch from t.created_at) * 1000000)::bigint` : ctx.sql`(extract(epoch from t.updated_at) * 1000000)::bigint`;
  const cursor = opts.before ? parseCursor(opts.before) : null;
  // Rows carry their reply count and latest post so a list reads without opening each thread. An inbound mail's post
  // (a contact's) is read further, past its fenced header block, and names its sender (ADR 0019).
  const rows = await ctx.sql<(ThreadRow & { claim_member: string | null; claim_status: string | null; unread: boolean; replies: number; last_author: string | null; last_body: string | null; last_from: string | null; last_from_name: string | null; last_subject: string | null; sort_key: string })[]>`
    select t.*, ${sortKey}::text sort_key, c.member_id claim_member, c.status claim_status, lm.author_id last_author,
      left(lm.body, case when lm.author_kind = 'contact' then 4000 else 200 end) last_body, mf.from_addr last_from, mf.name last_from_name, mf.subject last_subject,
      (select count(*)::int from messages m where m.thread_id = t.id and m.kind = 'post') replies,
      exists(select 1 from messages m where m.thread_id = t.id and m.author_id is distinct from ${actor.memberId}
             and m.id > coalesce((select last_message_id from thread_reads r where r.reader_id = ${actor.memberId} and r.thread_id = t.id), '')) unread
    from threads t left join claims c on c.id = t.claim_id
      left join lateral (select m.id, m.author_kind, m.author_id, m.body from messages m where m.thread_id = t.id and m.kind in ('root', 'post') order by m.id desc limit 1) lm on true
      left join lateral (select em.from_addr, nullif(ec.name, '') name, em.subject from email_messages em left join email_contacts ec on ec.address = em.from_addr
                         where lm.author_kind = 'contact' and em.thread_id = t.id and em.message_id = lm.id limit 1) mf on true
    where t.channel_id = ${ch.id} ${states ? ctx.sql`and t.state = any(${states})` : ctx.sql``}
      ${!cursor ? ctx.sql`` : queue ? ctx.sql`and (${sortKey}, t.id) > (${cursor.key}::bigint, ${cursor.id})` : ctx.sql`and (${sortKey}, t.id) < (${cursor.key}::bigint, ${cursor.id})`}
    order by ${queue ? ctx.sql`t.created_at asc, t.id asc` : ctx.sql`t.updated_at desc, t.id desc`} limit ${limit + 1}`;
  const more = rows.length > limit;
  if (more) rows.pop();
  const next = more ? `${rows[rows.length - 1]!.sort_key}.${rows[rows.length - 1]!.id}` : null;
  const canPost = can(snap, actor, "post", ch);
  const hooks = ch.ops.hooks ? { auth: ch.ops.hooks.auth ?? "standard-webhooks", ...(ch.ops.hooks.auth === "none" && canPost ? { url: openHookUrl(ctx, ch.id) } : {}) } : null;
  const workflows = (ch.ops.schedules ?? []).map((s) => ({ id: s.id, title: s.title, body: s.body ?? "", cron: s.cron, tz: s.tz ?? "UTC", catch_up: s.catch_up ?? null, enabled: s.enabled !== false, swarm: s.swarm ?? null }));
  // How work finishes here and who takes it, so the channel page explains itself.
  const exits = Object.entries(ch.process.exits ?? {}).map(([name, e]) => ({ name, kind: e.kind, description: e.description ?? null, creates: (e.create ?? []).map((c) => c.channel) }));
  const workers = [...snap.members].filter(([id]) => holds(snap, id, "work", ch)).map(([id]) => memberView(snap, id));
  const overflow = [...snap.members].filter(([id]) => !holds(snap, id, "work", ch) && overrideReaches(snap, id, ch)).map(([id]) => memberView(snap, id));
  const facts = await rowFacts(ctx, snap, actor, ch, rows);
  const reroute = snap.reroutes?.get(ch.id);
  // Email chips (P2a): unsent drafts, a follow-up, a reopen by mail.
  const mail = hasRoute(snap, ch) ? await rowEmail(ctx, rows.map((r) => r.id)) : new Map();
  return {
    channel: { ...channelSummary(ch), can_post: canPost, works: holds(snap, actor.memberId, "work", ch), admin: isChannelAdmin(snap, actor, ch), workflows, hooks, exits, workers, overflow, run_targets: facts.runTargets,
      // The reroute on it (ADR 0023), and whether this viewer may set or lift one.
      reroute: reroute ? rerouteView(snap, reroute) : null, can_reroute: ch.ops.run_override !== "deny" && !!ch.runKey && !!mayReroute(snap, actor, ch) },
    threads: await withSwarmItems(ctx, snap, actor, rows.map((r) => ({ ...threadSummary(snap, r), unread: r.unread, replies: r.replies, last: lastPost(snap, r), ...facts.of(r), ...(mail.has(r.id) ? { email: mail.get(r.id) } : {}) }))),
    next,
  };
}

/** A row's latest post: an inbound mail's names its sender (a contact, never a member) and gives its text, not its headers. */
function lastPost(snap: Snapshot, r: { last_author: string | null; last_body: string | null; last_from: string | null; last_from_name: string | null; last_subject: string | null }) {
  if (r.last_body === null) return null;
  if (r.last_from === null) return { author: memberView(snap, r.last_author), body: r.last_body };
  return { author: { id: null, handle: r.last_from, name: r.last_from_name ?? r.last_from, kind: "contact" }, body: projectionPreview(r.last_body, 200, r.last_subject) };
}

/** A channel page's `next` cursor: `<microseconds>.<thread id>`, as channelThreads writes it; the key is a bigint. */
function parseCursor(raw: string): { key: string; id: string } {
  const m = /^(-?\d{1,20})\.(th_[0-9a-z]+)$/.exec(raw);
  if (!m || BigInt(m[1]!) > 9223372036854775807n || BigInt(m[1]!) < -9223372036854775808n) throw invalid("bad_cursor", "before is a page's next cursor", { invalid: [{ path: "before", message: `got ${JSON.stringify(raw)}` }] });
  return { key: m[1]!, id: m[2]! };
}

/** Messages on a thread's latest page, and the most a `since` read answers with before it falls back to that page. */
const PAGE = 200;
/** A `since` read reaches this far behind its marker: a message takes its times when its transaction starts, not when it commits. */
const SINCE_OVERLAP_MS = 60_000;

/**
 * A thread read's marker (`sync`), handed back as `since`: `<ms, the database's clock>.<config revision>.<channel>`.
 * Names and edit rights on older messages follow the last two, so a marker from another revision or channel reads the
 * page in full.
 */
const syncMarker = (asOf: Date, snap: Snapshot, ch: Channel) => `${asOf.getTime()}.${snap.rev}.${ch.id}`;
function parseSync(raw: string): { ms: number; facts: string } {
  const m = /^(\d{1,14})\.(.+)$/.exec(raw);
  if (!m) throw invalid("bad_since", "since is the sync marker of an earlier read of this thread", { invalid: [{ path: "since", message: `got ${JSON.stringify(raw)}` }] });
  return { ms: Number(m[1]), facts: m[2]! };
}

/**
 * The exits a thread pinned to `pch` may take (its pinned channel: a thread's process is its pin, as threadDetail and
 * the exit verb read it), each with what it needs beyond a summary or a reason (missing fields, successor bodies, asks),
 * so the channel page offers an exit to several threads at once only when one summary or reason fits them all (`needs`
 * empty), and whether it requires that summary or reason. Read from planExit on an empty request: the exit's own rule.
 */
function pinExits(pinned: Snapshot, pch: Channel) {
  return Object.entries(pch.process.exits ?? {}).map(([name, e]) => {
    const plan = planExit(pinned, pch, { id: "th_", title: "" }, { exit: name })!;
    const extra = plan.missing.filter((m) => m !== "summary" && m !== "reason");
    return { name, kind: e.kind, needs: [...extra, ...plan.invalid.map((i) => i.path)], summary_required: plan.missing.includes("summary"), reason_required: plan.missing.includes("reason") };
  });
}

/** At most this many of a row's cascade IDs go to the page (the count is exact). */
const BELOW = 100;

/**
 * The channel list's per-row facts for select mode: each row's `can` (threadCan, as its thread page decides), whether
 * the actor follows it, its project tags the actor can read, why it cannot be retried, the exits its pinned process
 * offers (one snapshot per revision on the page) and whether that pin is older than the active one, and the live
 * threads a cascading cancel would also end. A few queries for the page, none per row; each verb re-checks on its own.
 * The cascade's threads are only those the actor can read now (`successors`, and `below`'s IDs, at most BELOW of them):
 * the cancel itself still walks them all.
 */
async function rowFacts(ctx: Ctx, snap: Snapshot, actor: Actor, ch: Channel, rows: (ThreadRow & { claim_member: string | null })[]) {
  const ids = rows.map((r) => r.id);
  const failed = rows.filter((r) => r.state === "failed").map((r) => r.id);
  const lineages = [...new Set(rows.map((r) => r.lineage_id))];
  const [owners, follows, tags, carried, sensitive, swarmOwner, leads] = await Promise.all([
    ctx.sql<{ root_id: string; owner_id: string | null }[]>`select root_id, owner_id from lineages where root_id = any(${lineages})`,
    ctx.sql<{ thread_id: string }[]>`select thread_id from follows where member_id = ${actor.memberId} and thread_id = any(${ids})`,
    ctx.sql<{ thread_id: string; slug: string }[]>`
      select tp.thread_id, p.slug from thread_projects tp join projects p on p.id = tp.project_id where tp.thread_id = any(${ids}) order by p.slug`,
    followUps(ctx.sql, failed),
    sensitiveClaim(ctx, snap, actor),
    swarmOwners(ctx.sql, ids),
    leadsOf(ctx.sql, rows.filter((r) => r.lead_of).map((r) => r.id)),
  ]);
  const owner = new Map(owners.map((o) => [o.root_id, o.owner_id]));
  const following = new Set(follows.map((f) => f.thread_id));
  const projects = new Map<string, string[]>();
  for (const t of tags) if (planReadable(snap, actor, t.slug)) projects.set(t.thread_id, [...(projects.get(t.thread_id) ?? []), t.slug]);
  // Who the actor may run each row for: in a `runs_on: owner` channel it depends on the row's lineage owner (ADR 0020).
  const byOwner = new Map<string | null, string[]>();
  const targetsFor = (o: string | null) => byOwner.get(o) ?? byOwner.set(o, runTargets(snap, actor, ch, o)).get(o)!;
  const rowTargets = (r: ThreadRow) => targetsFor(ch.ops.runs_on === "owner" ? owner.get(r.lineage_id) ?? null : null);
  // The channel's list (bulk Run): every agent some listed row may run on; each row's own `can.run` and the verb judge it.
  const targets = ch.ops.runs_on === "owner" ? [...new Set(rows.flatMap(rowTargets))] : targetsFor(null);
  // A lead session's rows judge its project's powers as its thread page does (`leadsThread`).
  const leadTagsBy = await leadTagsOf(ctx, actor, rows);
  const asks = await openAsks(ctx.sql, rows.filter((r) => r.state === "waiting").map((r) => r.id));
  const askTagsBy = await askTags(ctx.sql, [...asks.values()].flat());
  const cans = new Map(rows.map((r) => {
    const tags = leadTagsBy.get(r.id);
    const retry = r.state === "failed" ? retryVerdict(snap, actor, ch, r, carried.get(r.id) ?? 0, tags) : null;
    return [r.id, { can: threadCan(snap, actor, ch, r, { ownerId: owner.get(r.lineage_id), swarmOwner: swarmOwner.get(r.id), claimMember: r.claim_member, retry, sensitive, runTargets: rowTargets(r), tags, asks: asks.get(r.id) ?? [], askTags: askTagsBy.get(r.id), leadId: leads.get(r.id) }), retry_why_not: retry?.why_not ?? null }];
  }));
  // Each row's exits from its own pin, as threadDetail and the exit verb read them.
  const pins = new Map<string, ReturnType<typeof pinExits>>();
  for (const rev of new Set(rows.filter((r) => cans.get(r.id)!.can.settle).map((r) => r.config_rev))) {
    const pinned = await snapshotFor(ctx, rev);
    pins.set(rev, pinExits(pinned, pinned.channels.get(ch.id) ?? ch));
  }
  // The live threads below each cancellable row (its successors and dependents, as cancel --cascade walks them).
  const cancellable = ids.filter((id) => cans.get(id)!.can.cancel);
  const seen = [...snap.channels.values()].filter((c) => visible(snap, actor, c)).map((c) => c.id);
  const below = cancellable.length ? await ctx.sql<{ root: string; n: number; ids: string[] }[]>`
    with recursive down(root, id) as (
      select i.id, x.id from unnest(${cancellable}::text[]) i(id) cross join lateral (
        select id from threads where parent_id = i.id union all select thread_id from thread_deps where depends_on_id = i.id) x
      union
      select down.root, x.id from down cross join lateral (
        select id from threads where parent_id = down.id union all select thread_id from thread_deps where depends_on_id = down.id) x)
    select down.root, count(*)::int n, (array_agg(down.id order by down.id))[1:${BELOW}] ids from down join threads t on t.id = down.id
    where t.state in ('blocked','ready','claimed','waiting') and t.channel_id = any(${seen}) group by 1` : [];
  const successors = new Map(below.map((b) => [b.root, b]));
  return {
    runTargets: targets,
    of: (r: ThreadRow) => ({
      ...cans.get(r.id)!, following: following.has(r.id), projects: projects.get(r.id) ?? [],
      exits: cans.get(r.id)!.can.settle ? pins.get(r.config_rev)! : [], pinned_old: r.config_rev !== snap.rev,
      successors: successors.get(r.id)?.n ?? 0, below: successors.get(r.id)?.ids ?? [],
    }),
  };
}

interface MessageRow { id: string; author_kind: string; author_id: string | null; via: string | null; claim_id: string | null; kind: string; trust: string; body: string; created_at: Date; edited_at: Date | null; preceding_count: number; total_count: number; as_of: Date }

/**
 * The latest page, oldest first; "before" pages back through long threads. `ranges` is materialized: inline, a planner
 * that expects a one-row page counts the whole thread again for each row it gets.
 */
export const messagePage = (ctx: Ctx, id: string, before?: string) => ctx.sql<MessageRow[]>`
  with page as materialized (
    select id, author_kind, author_id, via, claim_id, kind, trust, body, created_at, edited_at from messages
    where thread_id = ${id} ${before ? ctx.sql`and id < ${before}` : ctx.sql``} order by id desc limit ${PAGE}
  ), ranges as materialized (
    select count(*)::int total_count, count(*) filter (where id < (select min(id) from page))::int preceding_count
    from messages where thread_id = ${id}
  )
  select page.*, ranges.preceding_count, ranges.total_count, now() as_of from page cross join ranges order by page.id`;

/**
 * Only the messages written or edited since `ms` (nothing deletes a message, and every edit sets `edited_at`), with the
 * thread's count; null when they are more than a page.
 */
async function messagesSince(ctx: Ctx, id: string, ms: number) {
  const from = new Date(Math.max(0, ms - SINCE_OVERLAP_MS));
  const rows = await ctx.sql<(Omit<MessageRow, "id"> & { id: string | null })[]>`
    select m.*, 0 preceding_count, t.total_count, now() as_of
    from (select count(*)::int total_count from messages where thread_id = ${id}) t left join (
      select id, author_kind, author_id, via, claim_id, kind, trust, body, created_at, edited_at from messages
      where thread_id = ${id} and (created_at >= ${from} or edited_at >= ${from}) order by id limit ${PAGE + 1}
    ) m on true order by m.id`;
  return rows.length > PAGE ? null : { rows: rows.filter((m): m is MessageRow => m.id !== null), total: rows[0]!.total_count, asOf: rows[0]!.as_of };
}

/**
 * A thread as its page shows it. With `since` (an earlier answer's `sync`) the answer is `partial`: `messages` holds only
 * those written or edited since, for the reader to merge into what it has; everything else is always whole. A marker
 * from another configuration revision or channel, or too many changes, answers the whole page. A claim always gets the
 * whole page: what it may edit follows its claim, not the marker.
 */
export async function threadDetail(ctx: Ctx, actor: Actor, id: string, before?: string, since?: string) {
  if (before && since) throw invalid("bad_since", "since reads the latest messages: it does not go with before", { invalid: [{ path: "since", message: "not with before" }] });
  const marker = since ? parseSync(since) : null;
  const snap = await active(ctx);
  const th = await getThread(ctx.sql, id);
  const ch = channelOf(snap, actor, th);
  const sinceMs = marker && !actor.claimId && marker.facts === `${snap.rev}.${ch.id}` ? marker.ms : null;
  const pinned = await pinnedFor(ctx, snap, th.config_rev);
  const pch = pinned.channels.get(th.channel_id) ?? ch;
  const needsOf = new Map(pinExits(pinned, pch).map(({ name, needs, summary_required, reason_required }) => [name, { needs, summary_required, reason_required }]));
  const [{ changed, messages }, claims, deps, dependents, refs, questions, lineage, children] = await Promise.all([
    (async () => {
      const changed = sinceMs === null ? null : await messagesSince(ctx, id, sinceMs);
      return { changed, messages: changed?.rows ?? await messagePage(ctx, id, before) };
    })(),
    ctx.sql<{ id: string; member_id: string; kind: string; status: string; end_reason: string | null; t3_thread_id: string | null; created_at: Date; ended_at: Date | null; lease_until: Date | null; run_summary: string | null; has_transcript: boolean; transcript_level: string | null; reroute: { id: string; by: string; reason: string; fields: string[] } | null; runtime_ref: { kind: string; id: string; url: string } | null; environment: ClaimEnvironment | null }[]>`
      select c.id, c.member_id, c.kind, c.status, c.end_reason, c.t3_thread_id, c.created_at, c.ended_at, c.lease_until,
             case when s.sensitive and ${!adminActor(snap, actor)} then null else left(s.summary, 2000) end run_summary,
             (s.transcript is not null or s.transcript_level = 'maximum') has_transcript, s.duration_s, s.model,
             -- ADR 0006: what the run kept; rows from before levels read as normal with text, else none.
             case when s.claim_id is null then null else coalesce(s.transcript_level, case when s.transcript is not null then 'normal' else 'none' end) end transcript_level,
             -- The channel's reroute it was offered under (ADR 0023), and what that one changed: options only on the model they are for.
             case when r.id is not null then jsonb_build_object('id', r.id, 'by', r.by_id, 'reason', r.reason, 'fields', (select coalesce(jsonb_agg(k order by k), '[]') from jsonb_object_keys(r.fields) k where k <> 'options_on'
               and (k not in ('options', 'clear_options') or r.fields ? 'run' or starts_with(c.run_key, (r.fields->>'options_on') || ':')))) end reroute,
             -- Its session at a cloud vendor (ADR 0028): {kind, id, url}.
             c.runtime_ref,
             -- The environment its step named (ADR 0029), as pinned and as its machine was built.
             case when c.environment is not null then jsonb_build_object('name', c.environment, 'hash', c.environment_hash, 'running', c.environment_running) end environment
      from claims c left join session_summaries s on s.claim_id = c.id left join channel_reroutes r on r.id = c.reroute_id where c.thread_id = ${id} order by c.created_at desc limit 20`,
    ctx.sql<{ id: string; title: string; state: string; mode: string; channel_id: string }[]>`
      select x.id, x.title, x.state, d.mode, x.channel_id from thread_deps d join threads x on x.id = d.depends_on_id where d.thread_id = ${id}`,
    ctx.sql<{ id: string; title: string; state: string; mode: string; channel_id: string }[]>`
      select x.id, x.title, x.state, d.mode, x.channel_id from thread_deps d join threads x on x.id = d.thread_id where d.depends_on_id = ${id}`,
    ctx.sql<{ key: string; value: string; live: boolean }[]>`select key, value, live from thread_refs where thread_id = ${id} order by key`,
    ctx.sql<{ id: string; to_kind: string; to_id: string | null; body: string; pattern: string; options: string[] | null; deadline: Date | null; answer: string | null; answered_at: Date | null; answered_via: string | null; blocking: boolean; default_exit: string | null; action: unknown }[]>`
      select id, to_kind, to_id, body, pattern, options, deadline, answer, answered_at, answered_via, blocking, default_exit, action from questions where thread_id = ${id} order by created_at`,
    ctx.sql<{ owner_id: string | null; title: string; closed_at: Date | null }[]>`select owner_id, title, closed_at from lineages where root_id = ${th.lineage_id}`,
    ctx.sql<ThreadRow[]>`select * from threads where parent_id = ${id} order by created_at`,
  ]);
  const attached = await filesOf(ctx.sql, messages.map((m) => m.id));
  const claim = th.claim_id ? claims.find((c) => c.id === th.claim_id) : undefined;
  // The member's read cursor: where "new" starts, then moved to the newest message shown.
  const [cursor] = await ctx.sql<{ last_message_id: string | null }[]>`select last_message_id from thread_reads where reader_id = ${actor.memberId} and thread_id = ${id}`;
  const newest = messages[messages.length - 1]?.id;
  if (newest && !before && !actor.claimId) {
    await ctx.sql`insert into thread_reads (reader_id, thread_id, last_message_id) values (${actor.memberId}, ${id}, ${newest})
                  on conflict (reader_id, thread_id) do update set last_message_id = greatest(thread_reads.last_message_id, excluded.last_message_id)`;
  }
  const first = messages[0];
  const environment = (e: ClaimEnvironment | null) => e && { ...e, state: environmentState(e) };
  const seen = (x: { channel_id: string }) => {
    const c = snap.channels.get(x.channel_id);
    return !!c && visible(snap, actor, c);
  };
  const [following] = await ctx.sql`select 1 from follows where member_id = ${actor.memberId} and thread_id = ${id}`;
  // A claim in a sensitive tree writes no workspace content (mayWrite), so it is offered none (can.learn).
  const sensitive = await sensitiveClaim(ctx, snap, actor);
  const tags = await leadTags(ctx.sql, actor, th);
  const retry = th.state === "failed" ? retryVerdict(snap, actor, ch, th, (await followUps(ctx.sql, [th.id])).get(th.id) ?? 0, tags) : null;
  const askTagsOf = await askTags(ctx.sql, questions.map((q) => ({ to_id: q.to_id, thread_id: th.id })));
  const ownerId = lineage[0]?.owner_id ?? null;
  const allowed = threadCan(snap, actor, ch, th, { ownerId, swarmOwner: (await swarmOwners(ctx.sql, [th.id])).get(th.id), claimMember: claim?.member_id, retry, sensitive, runTargets: runTargets(snap, actor, ch, ownerId), tags, asks: questions.filter((q) => q.blocking && !q.answered_at && q.to_kind !== "system").map((q) => ({ ...q, thread_id: th.id })), askTags: askTagsOf.get(th.id), leadId: th.lead_of ? (await leadsOf(ctx.sql, [th.id])).get(th.id) : null });
  const at = await threadSnapshot(ctx.sql, snap, th);
  const offering = allowed.override && pch.run ? await offeringAdverts(ctx.sql, snap, ch, pch.run, th) : [];
  const runs = th.lead_of ? (await tx(ctx.sql, (t) => leadThreadRun(t, snap, th, ch))).run : await runLayer(ctx, ctx.sql, at, th);
  return {
    thread: threadSummary(snap, th),
    channel: channelSummary(ch),
    // The run in effect and the layer that chose it (ADR 0023); what it could be overridden to, for who may.
    run_layer: runs,
    // The channel's reroute it runs under (ADR 0023): the one now, or the one its last claim started under.
    reroute: !th.lead_of || runs?.layer === "reroute" ? await threadReroute(ctx, at, th) : null,
    // The runs an override may name, and what their models take beside the effort (`mue override --option`).
    run_offers: offeredKeys(offering), run_options: optionsByModel(offering),
    config: { rev: th.config_rev, number: await revisionNumber(ctx.sql, th.config_rev), process_id: th.process_id },
    owner: memberView(snap, lineage[0]?.owner_id ?? null),
    lineage: { id: th.lineage_id, title: lineage[0]?.title, closed_at: lineage[0]?.closed_at ?? null },
    // `can_edit`: the edit verb's own predicate (mayEdit), so the web never offers an edit the server refuses.
    messages: messages.map(({ preceding_count, total_count, as_of, claim_id, ...m }) => ({ ...m, author: memberView(snap, m.author_id), files: attached.get(m.id) ?? [], can_edit: (m.kind === "post" || m.kind === "root") && mayEdit(snap, actor, ch, th, { author_id: m.author_id, claim_id }) })),
    // `since` (see above): whether `messages` is only what changed, and the marker for the next read.
    partial: !!changed,
    sync: before || !first && !changed ? null : syncMarker(changed?.asOf ?? first!.as_of, snap, ch),
    message_range: changed ? { start: Math.max(1, changed.total - PAGE + 1), end: changed.total, total: changed.total } : first ? { start: first.preceding_count + 1, end: first.preceding_count + messages.length, total: first.total_count } : null,
    read_cursor: cursor?.last_message_id ?? null,
    older: first && first.preceding_count > 0 ? first.id : null,
    claim: claim ? { ...claim, environment: environment(claim.environment), member: memberView(snap, claim.member_id) } : null,
    claims: claims.map((c) => ({ ...c, environment: environment(c.environment), member: memberView(snap, c.member_id), reroute: c.reroute && { ...c.reroute, by: memberView(snap, c.reroute.by).handle } })),
    depends_on: deps.filter(seen), dependents: dependents.filter(seen), refs,
    // Project tags (ADR 0009) the viewer can read; any reader of the thread may add or remove one it can read.
    projects: await threadProjects(ctx.sql, snap, actor, th.id),
    children: children.filter(seen).map((c) => threadSummary(snap, c)),
    // Every reader gets the thread's asks; `can_answer` says who gets the controls (the page shows the rest read-only).
    questions: questions.map((q) => ({ ...askView(snap, actor, q), to_handle: q.to_kind === "member" ? memberView(snap, q.to_id).handle : null, can_answer: !q.answered_at && mayAnswerAsk(snap, actor, q, th, askTagsOf.get(th.id)) })),
    // A successor's `closes` (an experiment router's id, ADR 0008) only for a viewer who can read that router.
    // A lead thread's one exit is its lead's `too_long` (ADR 0009), not its channel's.
    // Each exit also says what it needs beyond a summary or reason, as a channel row's do (pinExits): one that needs
    // nothing can be taken in one click.
    exits: th.lead_of ? [] : Object.entries(pch.process.exits ?? {}).map(([name, e]) => ({
      name, ...e, ...needsOf.get(name),
      ...(e.create ? { create: e.create.map(({ closes, ...s }: CompiledSuccessor) => (closes && readable(snap, actor, closes) ? { ...s, closes } : s)) } : {}),
    })),
    exits_help: th.lead_of ? leadExitsHelp(th) : renderExits(pch, th.id),
    following: !!following,
    // Email (ADR 0019): the thread's address, drafts, and each mail's sender; null when the thread has nothing of email.
    email: await threadEmail(ctx, snap, actor, th, ch),
    // Its open live previews that the viewer may see (ADR 0022), as `previews.list` gives them.
    previews: (await listPreviews(ctx, actor, th.id)).previews,
    // The experiments this thread's lineage is in (ADR 0008), with its arm.
    experiments: await lineageExperiments(ctx, snap, actor, th.lineage_id),
    // Agents the viewer may run this thread with (ADR 0004), when there is something to run.
    run_targets: th.run_key && ["ready", "blocked", "waiting"].includes(th.state) ? runTargets(snap, actor, ch, ownerId) : [],
    can: allowed,
    // Why a failed thread cannot be retried by this viewer (the same verdict as the failed listing's), else null.
    retry_why_not: retry?.why_not ?? null,
  };
}

export async function threadsByRef(ctx: Ctx, actor: Actor, ref: string) {
  const i = ref.indexOf("=");
  if (i < 1) return [];
  const snap = await active(ctx);
  const ids = [...snap.channels.values()].filter((c) => visible(snap, actor, c)).map((c) => c.id);
  const rows = await ctx.sql<ThreadRow[]>`
    select t.* from thread_refs r join threads t on t.id = r.thread_id
    where r.key = ${ref.slice(0, i)} and r.value = ${ref.slice(i + 1)} and t.channel_id = any(${ids})
    order by t.created_at desc limit 20`;
  return rows.map((r) => threadSummary(snap, r));
}

/** Who a member reports to: its `manager:` line, else the manager of its first managed team (ADR 0005). */
function managerOf(snap: Snapshot, id: string): string | null {
  const m = snap.members.get(id);
  const team = (m?.teams ?? []).map((t) => snap.teams.get(t)?.manager).find((h) => h && h !== m?.handle);
  const h = m?.manager ?? team;
  return h ? snap.byHandle.get(h) ?? null : null;
}

/** A member's queue: ready threads of channels it works, by effective priority. */
export async function queue(ctx: Ctx, actor: Actor, handle?: string) {
  const snap = await active(ctx);
  const memberId = handle ? snap.byHandle.get(handle) : actor.memberId;
  if (!memberId) throw notFound("member");
  const chans = workChannels(snap, memberId).filter((c) => visible(snap, actor, c));
  const ids = chans.map((c) => c.id);
  const [ready, held, staged] = await Promise.all([
    // A thread staged for someone else is theirs to run; one staged for this member is listed as staged.
    ctx.sql<ThreadRow[]>`select * from threads where state = 'ready' and channel_id = any(${ids}) and run_for is null
                         order by eff_prio, prio, lineage_created_at, created_at, seq limit 50`,
    ctx.sql<(ThreadRow & { claim_member: string; claim_status: string })[]>`
      select t.*, c.member_id claim_member, c.status claim_status from threads t join claims c on c.id = t.claim_id
      where c.member_id = ${memberId} and c.status <> 'ended' order by c.created_at desc limit 50`,
    // Runs staged for this member (ADR 0004), in the order its wrapper takes them.
    ctx.sql<ThreadRow[]>`select * from threads where run_for = ${memberId} and state in ('ready','blocked','waiting')
                         order by case run_mode when 'now' then 0 when 'next' then 1 else 2 end, run_at limit 50`,
  ]);
  // Another member's held work is listed only where the viewer may read the channel.
  const seen = held.filter((r) => {
    const c = snap.channels.get(r.channel_id);
    return !!c && visible(snap, actor, c);
  });
  const stagedSeen = staged.filter((r) => {
    const c = snap.channels.get(r.channel_id);
    return !!c && visible(snap, actor, c);
  });
  const stagedOwners = new Map((await ctx.sql<{ root_id: string; owner_id: string | null }[]>`select root_id, owner_id from lineages where root_id = any(${stagedSeen.map((r) => r.lineage_id)})`).map((l) => [l.root_id, l.owner_id]));
  return {
    member: memberView(snap, memberId), manager: managerOf(snap, memberId) ? memberView(snap, managerOf(snap, memberId)) : null, channels: chans.map((c) => c.path),
    ready: await withSwarmItems(ctx, snap, actor, ready.map((r) => threadSummary(snap, r))), held: await withSwarmItems(ctx, snap, actor, seen.map((r) => threadSummary(snap, r))),
    staged: await withSwarmItems(ctx, snap, actor, stagedSeen.map((r) => ({ ...threadSummary(snap, r), can_manage: mayUnstage(snap, actor, snap.channels.get(r.channel_id)!, r, stagedOwners.get(r.lineage_id) ?? null) }))),
  };
}

/**
 * A swarm fork (ADR 0017) is titled by its item's ID, so its title never carries member text into a prompt. A list shows
 * the item's title beside it, as data (`swarm_item`), to whoever may read the huddle the board belongs to.
 */
async function withSwarmItems<T extends { id: string }>(ctx: Ctx, snap: Snapshot, actor: Actor, rows: T[]): Promise<(T & { swarm_item?: { id: string; title: string } })[]> {
  if (!rows.length) return rows;
  const items = await ctx.sql<{ thread_id: string; id: string; title: string; huddle_channel: string }[]>`
    select st.thread_id, i.id, i.title, h.channel_id huddle_channel from swarm_threads st
    join threads h on h.id = st.swarm_thread join board_items i on i.id = st.item_id
    where st.thread_id = any(${rows.map((r) => r.id)}) and st.kind = 'fork'`;
  const by = new Map(items.filter((x) => {
    const c = snap.channels.get(x.huddle_channel);
    return !!c && visible(snap, actor, c);
  }).map((x) => [x.thread_id, { id: x.id, title: x.title }]));
  return rows.map((r) => (by.has(r.id) ? { ...r, swarm_item: by.get(r.id)! } : r));
}

/** The open asks that need `actor`, by section. */
async function asksForMe(ctx: Ctx, snap: Snapshot, actor: Actor) {
  const qs = await ctx.sql<{ id: string; thread_id: string | null; to_kind: string; to_id: string | null; body: string; pattern: string; options: string[] | null; deadline: Date | null; blocking: boolean; action: unknown; created_at: Date; title: string | null; channel_id: string | null; lead_of: string | null }[]>`
    select q.id, q.thread_id, q.to_kind, q.to_id, q.body, q.pattern, q.options, q.deadline, q.blocking, q.action, q.created_at, t.title, t.channel_id, t.lead_of
    from questions q left join threads t on t.id = q.thread_id
    where q.answered_at is null and q.to_kind in ('member','role') order by q.created_at desc limit 200`;
  // Every card here answers through answerAsk (Updates' Dismiss too), so an ask the viewer may not answer
  // (mayAnswerAsk: e.g. no reply on its thread) is left out rather than shown as an FYI that would refuse.
  // It still shows on its thread, read-only (the thread page's AskCard without controls).
  const tagsOf = await askTags(ctx.sql, qs);
  const mine = qs.filter((q) => mayAnswerAsk(snap, actor, q, q.thread_id ? { id: q.thread_id, channel_id: q.channel_id!, lead_of: q.lead_of } : null, tagsOf.get(q.thread_id ?? "")) && (q.to_kind !== "member" || q.to_id === actor.memberId)
    && (!q.channel_id || (snap.channels.get(q.channel_id) && visible(snap, actor, snap.channels.get(q.channel_id)!))));
  return {
    decide: mine.filter((q) => q.blocking && q.pattern !== "review"),
    review: mine.filter((q) => q.pattern === "approval" || q.pattern === "review"),
    fyi: mine.filter((q) => !q.blocking && q.pattern !== "approval" && q.pattern !== "review"),
  };
}

/** The Needs me badge: what waits on `actor` in the inbox's Decide, Review, Requests to join, Email and Rolodex sections, without reading Activity. */
export async function needsMeCount(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const [asks, email, rolodex, signups] = await Promise.all([asksForMe(ctx, snap, actor), emailNeeds(ctx, snap, actor), proposalCount(ctx.sql, snap, actor), openSignupCount(ctx.sql, snap, actor)]);
  return { count: asks.decide.length + asks.review.length + signups + email.send.length + email.follow_ups.length + email.reopened.length + rolodex };
}

/** The one inbox: Decide (asks), Review (approvals), Requests to join, FYI, Email, Rolodex, plus unbadged Activity. */
export async function needsMe(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const asks = await asksForMe(ctx, snap, actor);
  const item = (q: (typeof asks.decide)[number]) => ({ ...askView(snap, actor, q), channel_path: q.channel_id ? snap.channels.get(q.channel_id)?.path : null });
  const admin = adminActor(snap, actor);
  const stale = admin ? await ctx.sql<{ claim_id: string; thread_id: string; title: string; member_id: string; status: string; since: Date; kind: string }[]>`
    select c.id claim_id, t.id thread_id, t.title, c.member_id, c.status, coalesce(c.lease_until, c.started_at) since, c.kind from claims c join threads t on t.id = c.thread_id
    where (c.status = 'stale') or (c.kind = 'human' and c.status = 'active' and c.started_at < now() - interval '24 hours') order by since limit 20` : [];
  const activity = await ctx.sql<{ id: string; thread_id: string; channel_id: string; title: string; author_id: string | null; kind: string; body: string; created_at: Date; mention: boolean }[]>`
    select m.id, m.thread_id, t.channel_id, t.title, m.author_id, m.kind, left(m.body, 280) body, m.created_at,
           exists(select 1 from mentions x where x.message_id = m.id and x.member_id = ${actor.memberId}) mention
    from messages m join threads t on t.id = m.thread_id
    where t.channel_id = any(${[...snap.channels.values()].filter((c) => visible(snap, actor, c)).map((c) => c.id)})
      and (m.thread_id in (select thread_id from follows where member_id = ${actor.memberId})
           or exists(select 1 from mentions x where x.message_id = m.id and x.member_id = ${actor.memberId}))
      and m.author_id is distinct from ${actor.memberId}
      and (m.kind <> 'root' or exists(select 1 from mentions x where x.message_id = m.id and x.member_id = ${actor.memberId}))
    order by m.created_at desc, m.id desc limit 30`;
  const rolodex = await proposalCards(ctx.sql, snap, actor);
  const signups = await openSignups(ctx.sql, snap, actor);
  return {
    decide: asks.decide.map(item),
    review: asks.review.map(item),
    fyi: asks.fyi.map(item),
    // Requests to join (ADR 0030), for administrators, and the teams they may put somebody in.
    signups, signup_teams: signups.length ? [...snap.teams].map(([name, t]) => ({ name, title: t.title })) : [],
    stale: stale.map((s) => ({ ...s, member: memberView(snap, s.member_id) })),
    // Email (ADR 0019, P2a): drafts asked to be sent that this person may send, their follow-ups that came due, threads
    // mail reopened that they own; and, not counted, their follow-ups still waiting.
    ...(await emailNeeds(ctx, snap, actor).then((e) => ({ send: e.send, email_follow_ups: e.follow_ups, email_reopened: e.reopened, email_waiting: e.waiting }))),
    // Rolodex (ADR 0024): what is proposed about people, a card for each, and the groups a tag changed there is read with.
    rolodex, rolodex_groups: rolodex.length ? snap.contacts.groups : [],
    activity: activity.map((a) => ({ ...a, channel_path: snap.channels.get(a.channel_id)?.path ?? "(retired)", author: memberView(snap, a.author_id) })),
  };
}

/**
 * Every failed thread the viewer can see, across channels, newest failure first (ADR 0010): why it failed,
 * when, its last post, whether the viewer may retry it (retryVerdict, as `retry` decides) and whether they may
 * cancel it, which takes it off the list (mayCancel, as `cancel` decides). One already
 * followed up by a successor (reworked) is left out; one with started dependents stays, with why not.
 * `total` counts them all, whatever the limit (1 to 100).
 */
export async function failedThreads(ctx: Ctx, actor: Actor, opts: { limit?: number } = {}) {
  const snap = await active(ctx);
  const ids = [...snap.channels.values()].filter((c) => visible(snap, actor, c)).map((c) => c.id);
  const limit = opts.limit ?? 100;
  // A scoped claim reads the threads its grant names (channelOf), wherever they are, if their channel is still configured.
  const failed = ctx.sql`t.state = 'failed' and (t.channel_id = any(${ids})
      or (t.id = any(${actor.scope?.threads ?? []}) and t.channel_id = any(${[...snap.channels.keys()]})))
      and not exists (select 1 from threads s where s.parent_id = t.id and s.state <> 'cancelled' and s.system_grant is null)`;
  const [rows, [count]] = await Promise.all([
    ctx.sql<(ThreadRow & { failed_at: Date; last_author: string | null; last_body: string | null; last_post_at: Date | null; owner_id: string | null })[]>`
      select t.*, coalesce(f.at, t.updated_at) failed_at, lm.author_id last_author, left(lm.body, 200) last_body, lm.created_at last_post_at, l.owner_id
      from threads t
        left join lineages l on l.root_id = t.lineage_id
        left join lateral (select max(e.created_at) at from events e where e.thread_id = t.id and e.kind = 'thread.state' and e.to_state = 'failed') f on true
        left join lateral (select m.author_id, m.body, m.created_at from messages m where m.thread_id = t.id and m.kind = 'post' order by m.id desc limit 1) lm on true
      where ${failed}
      order by failed_at desc, t.id desc limit ${limit}`,
    ctx.sql<{ n: number }[]>`select count(*)::int n from threads t where ${failed}`,
  ]);
  const carried = await followUps(ctx.sql, rows.map((r) => r.id));
  const leadTagsBy = await leadTagsOf(ctx, actor, rows);
  const swarmOwner = await swarmOwners(ctx.sql, rows.map((r) => r.id));
  return {
    total: count?.n ?? 0,
    threads: rows.flatMap((r) => {
      const ch = snap.channels.get(r.channel_id);
      if (!ch) return [];
      const tags = leadTagsBy.get(r.id);
      const retry = retryVerdict(snap, actor, ch, r, carried.get(r.id) ?? 0, tags);
      return [{
        ...threadSummary(snap, r), failed_at: r.failed_at,
        last: r.last_body === null ? null : { author: memberView(snap, r.last_author), body: r.last_body, at: r.last_post_at },
        can_retry: retry.ok,
        // Whether this viewer's retry re-pins (retryRepins, the verb's rule): the configuration moved on since the thread
        // was pinned, and the viewer may re-pin it. Only then does a client send `repin: true`.
        repin: retry.ok && retryRepins(snap, actor, ch, r, tags),
        why_not: retry.why_not,
        can_cancel: mayCancel(snap, actor, ch, r, r.owner_id, tags) || (swarmOwner.has(r.id) && mayCancel(snap, actor, ch, r, swarmOwner.get(r.id), tags)),
      }];
    }),
  };
}

export async function search(ctx: Ctx, actor: Actor, q: string) {
  const snap = await active(ctx);
  const ids = [...snap.channels.values()].filter((c) => visible(snap, actor, c)).map((c) => c.id);
  if (/^th_[0-9a-z]{26}$/.test(q.trim())) {
    const rows = await ctx.sql<ThreadRow[]>`select * from threads t where t.id = ${q.trim()} and t.channel_id = any(${ids})`;
    return rows.map((r) => ({ ...threadSummary(snap, r), snippet: "" }));
  }
  const rows = await ctx.sql<(ThreadRow & { snippet: string })[]>`
    with hits as (
      select m.thread_id, ts_rank(m.tsv, q) rank, ts_headline('simple', m.body, q, 'MaxWords=20,MinWords=5,StartSel=[[[,StopSel=]]]') snippet
      from messages m join threads t on t.id = m.thread_id, websearch_to_tsquery('simple', ${q}) q
      where m.tsv @@ q and t.channel_id = any(${ids})
      order by rank desc limit 60)
    select distinct on (t.id) t.*, h.snippet from hits h join threads t on t.id = h.thread_id order by t.id, h.rank desc limit 20`;
  const titles = await ctx.sql<ThreadRow[]>`select * from threads t where t.channel_id = any(${ids}) and t.title ilike ${`%${q.replace(/[%_]/g, "")}%`} order by updated_at desc limit 10`;
  const seen = new Set(rows.map((r) => r.id));
  return [...titles.filter((t) => !seen.has(t.id)).map((r) => ({ ...threadSummary(snap, r), snippet: "" })), ...rows.map((r) => ({ ...threadSummary(snap, r), snippet: r.snippet }))].slice(0, 20);
}

export async function members(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  const live = await ctx.sql<{ id: string; disabled_at: Date | null }[]>`select id, disabled_at from members`;
  const disabled = new Set(live.filter((m) => m.disabled_at).map((m) => m.id));
  // Every live wrapper (ADR 0014): an agent's permanent one first, then its ephemeral ones as they enrolled. Pruned ones are history.
  const hosts = await ctx.sql<{ id: string; member_id: string; name: string | null; ephemeral: boolean; last_seen_at: Date | null; created_at: Date; adverts: { runs?: unknown; environments?: unknown } | null; version: string | null; draining_at: Date | null; disk_free_bytes: number | null; disk_total_bytes: number | null; claims: number }[]>`
    select h.id, h.member_id, h.name, h.ephemeral, h.last_seen_at, h.created_at, h.adverts, h.version, h.draining_at,
           h.disk_free_bytes::float8 disk_free_bytes, h.disk_total_bytes::float8 disk_total_bytes,
           (select count(*)::int from claims c where c.host_id = h.id and c.status <> 'ended') claims
    from hosts h where h.pruned_at is null order by h.ephemeral, h.runner is not null, h.created_at, h.id`;
  const held = await holdsByHolder(ctx);
  const tokens = await ctx.sql<{ member_id: string; created_at: Date; last_used_at: Date | null }[]>`select member_id, created_at, last_used_at from fleet_tokens where revoked_at is null`;
  const seen = (h: { last_seen_at: Date | null }) => h.last_seen_at?.getTime() ?? 0;
  return {
    members: [...snap.members.values()].map((m) => {
      const ws = m.kind === "agent" ? hosts.filter((x) => x.member_id === m.id) : [];
      // `wrapper`, as one wrapper per agent read (ADR 0002): its permanent one, else the one heard from last. When it last
      // spoke, what it advertises and its free disk (null until reported).
      const h = ws.find((x) => !x.ephemeral) ?? [...ws].sort((a, b) => seen(b) - seen(a))[0];
      // The fleet verbs' own rule (`mayManageClass`): `manage` (a worker class's token) needs `fleet:`; a wrapper's `kick`
      // and `clear_holds` do not, so a class whose `fleet:` was taken off can still have its ephemeral wrappers ended.
      const mayManage = m.kind === "agent" && mayManageClass(snap, actor, m.id);
      const manage = isWorkerClass(snap, m.id) && mayManage;
      const token = tokens.find((x) => x.member_id === m.id);
      return {
        id: m.id, handle: m.handle, name: m.name, kind: m.kind, role: m.role, teams: m.teams ?? [], manager: m.manager ?? null, steward: m.steward ?? null, own_agent_of: m.own_agent_of ?? null, disabled: disabled.has(m.id),
        ...(m.kind === "agent" ? {
          wrapper: h ? { last_seen_at: h.last_seen_at, advert: h.adverts?.runs ? { ...h.adverts, runs: advertRuns(h.adverts.runs) } : h.adverts, version: h.version, disk_free_bytes: h.disk_free_bytes, disk_total_bytes: h.disk_total_bytes } : null,
          wrappers: ws.map((x) => ({ id: x.id, name: x.name, ephemeral: x.ephemeral, last_seen_at: x.last_seen_at, created_at: x.created_at, version: x.version, draining: !!x.draining_at, claims: x.claims, environments: advertisedEnvironments(x.adverts?.environments), disk_free_bytes: x.disk_free_bytes, disk_total_bytes: x.disk_total_bytes, kick: x.ephemeral && mayManage, holds: held.get(x.id) ?? [], clear_holds: mayManage })),
          // What its ephemeral wrappers share (`holderOf`), there with none live too: `hold-clear --wrapper class`.
          class_holds: held.get(classHolder(m.id)) ?? [], clear_holds: mayManage,
        } : {}),
        ...(m.fleet ? { fleet: { max: m.fleet.max, offline_after: fleetOfflineAfter(m), live: ws.filter((x) => x.ephemeral).length, manage, ...(manage ? { token: token ? { created_at: token.created_at, last_used_at: token.last_used_at } : null } : {}) } } : {}),
      };
    }),
    teams: [...snap.teams.entries()].map(([name, t]) => ({ name, ...t })),
  };
}

/** Live claims (`mue claims`) on threads the caller can read: a claim in a channel you cannot read, and its title, is
 *  left out (filtered before the limit, so the 100 newest are the 100 newest you can see). */
export async function opsClaims(ctx: Ctx, actor: Actor, stale: boolean) {
  const snap = await active(ctx);
  const ids = [...snap.channels.values()].filter((ch) => visible(snap, actor, ch)).map((ch) => ch.id);
  const rows = await ctx.sql<{ id: string; thread_id: string; title: string; member_id: string; host_id: string | null; host_name: string | null; ephemeral: boolean | null; kind: string; status: string; lease_until: Date | null; started_at: Date | null; t3_thread_id: string | null }[]>`
    select c.id, c.thread_id, t.title, c.member_id, c.host_id, h.name host_name, h.ephemeral, c.kind, c.status, c.lease_until, c.started_at, c.t3_thread_id
    from claims c join threads t on t.id = c.thread_id left join hosts h on h.id = c.host_id
    where c.status <> 'ended' and t.channel_id = any(${ids}) ${stale ? ctx.sql`and c.status = 'stale'` : ctx.sql``}
    order by c.created_at desc limit 100`;
  // `host`: an agent's permanent wrapper is the agent itself (ADR 0002); an ephemeral one is named on its own (ADR 0014).
  return rows.map(({ host_name, ephemeral, ...r }) => ({
    ...r, member: memberView(snap, r.member_id),
    host: ephemeral ? { id: r.host_id, handle: host_name ?? r.host_id, name: host_name ?? r.host_id, kind: "wrapper" } : memberView(snap, r.host_id),
  }));
}
