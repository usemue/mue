// Hosted assistants (ADR 0027): people's own agents in the cloud, on the one runner `own_agents.hosted` names. Under
// `policy: cloud` everyone without a machine gets it with their first message; under `local_first` who asks, once an
// administrator approves. How each came to be there is on its own record (`own_agents.hosting`), beside what it runs: a cloud
// run there is what puts it on the runner, and another takes it off.
import { adminActor, ownAgentOf, ownSession, refuse, type Actor } from "../domain/access.ts";
import { hostedOn, ownAgentIds, stillHosted, type Hosting, type Runner, type Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, notFound } from "../domain/problem.ts";
import { runKey, runKeysFor } from "../domain/run-key.ts";
import { serverRun, type LeadRun } from "../domain/runs.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { newestLed } from "./leadlane.ts";
import { ensureOwnAgent, keepRun, setupUrl, type Offered } from "./own-agents.ts";
import { spentByMember, spentOn } from "./runners/spend.ts";
import { amount, runnerAdvert, vendorName } from "./runners/state.ts";
import { pruneWrapper, systemNotice } from "./work.ts";

/** What the runner offers people's own agents: what an administrator listed. */
export const hostedOffers = (r: Runner): Offered => ({ runs: runKeysFor(runnerAdvert(r)), workspaces: r.workspaces });
/** What one runs there until its person chooses among them: the first of each. */
const firstRun = (r: Runner): LeadRun => ({ adapter: r.adapter, provider: "default", model: r.runs[0]!.model, effort: r.runs[0]!.efforts[0]!, workspace: r.workspaces[0]! });
export const cloudRun = (run: LeadRun | null | undefined): boolean => !!run && serverRun(runKey(run));

interface Row { agent_id: string; run: LeadRun | null; hosting: Hosting | null; hosting_by: string | null; hosting_at: Date | null }
/** Whether it runs in the cloud now, and may. */
const runsThere = (snap: Snapshot, r: Pick<Row, "run" | "hosting"> | null | undefined): boolean => !!r && cloudRun(r.run) && stillHosted(snap, r.hosting);

async function rowOf(q: Sql | Tx, agentId: string): Promise<Row | null> {
  const [r] = await q<Row[]>`select agent_id, run, hosting, hosting_by, hosting_at from own_agents where agent_id = ${agentId}`;
  return r ?? null;
}
/** The row, made if there is none, locked: before any of its asks, which every writer of both takes second. */
async function lockRow(t: Tx, agentId: string): Promise<Row> {
  await t`insert into own_agents (agent_id) values (${agentId}) on conflict do nothing`;
  await t`select 1 from own_agents where agent_id = ${agentId} for update`;
  return (await rowOf(t, agentId))!;
}

/** Of people's own agents, those that run on this server's runner now: `snap.runners` lists every one that may be given to it. */
export async function hostedNow(q: Sql | Tx, snap: Snapshot): Promise<Set<string>> {
  if (!hostedOn(snap)) return new Set();
  const rows = await q<Row[]>`select agent_id, run, hosting from own_agents where hosting is not null and run is not null and agent_id = any(${ownAgentIds(snap)})`;
  return new Set(rows.filter((r) => runsThere(snap, r)).map((r) => r.agent_id));
}

/** Said in the newest conversation it leads, if it leads any: that is where its person is, and in a chat too. */
async function tell(t: Tx, agentId: string, text: string): Promise<void> {
  const [p] = await t<{ id: string | null }[]>`select ${newestLed(t, t`${agentId}`)} id`;
  if (p?.id) await systemNotice(t, p.id, text);
}

// ---- asking -----------------------------------------------------------------------------------

/** What an administrator's card carries: their answer to it is all it takes. */
export interface HostAction { type: "own_agent.host"; agent_id: string; person_id: string }
const CARD = "own_agent.host";
/** Its type as SQL text, not a parameter: the index on these asks is for that type alone. */
const openAsks = (q: Sql | Tx) => q`answered_at is null and to_kind = 'role' and to_id = 'admin' and action->>'type' = 'own_agent.host'`;

/** Close an agent's ask that waits: it was taken back, or what it asked for is settled another way. */
export async function closeHostingAsk(t: Tx, agentId: string): Promise<boolean> {
  await lockRow(t, agentId);
  const closed = await t<{ id: string }[]>`update questions set answered_at = now(), answered_via = 'closed', answer = 'superseded' where ${openAsks(t)} and action->>'agent_id' = ${agentId} returning id`;
  for (const { id } of closed) await emit(t, { kind: "ask.closed", payload: { question_id: id } });
  return closed.length > 0;
}

/** Put it on the runner, on what that offers first. */
async function host(t: Tx, r: Runner, agentId: string, hosting: "policy" | "approved", by: string | null): Promise<void> {
  await t`update own_agents set hosting = ${hosting}, hosting_by = ${by}, hosting_at = now() where agent_id = ${agentId}`;
  await keepRun(t, by, agentId, firstRun(r));
  await emit(t, { kind: "own_agent.hosted", actor_id: by, payload: { member_id: agentId, hosting } });
}

const off = () => conflict("hosting_off", "this installation hosts no assistants (own_agents.hosted and policy, in ops/installation.yaml)", { ui: "Hosted assistants are not turned on here. An administrator can turn them on." });

/**
 * The actor wants their own agent, made now if they have none, to run in the cloud. At once where they may already: an
 * administrator approved it before, or the policy gives it to everyone. Else the administrators get one card.
 */
export async function askForHosting(ctx: Ctx, actor: Actor): Promise<void> {
  if (!ownSession(actor)) throw forbidden("you ask for a hosted assistant from your own session, never from a claim, a lead or a chat");
  if (!hostedOn(await active(ctx))) throw off();
  const agent = await ensureOwnAgent(ctx, actor);
  await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    const r = hostedOn(snap);
    if (!r) throw off();
    const row = await lockRow(t, agent.id);
    if (runsThere(snap, row)) return;
    if (stillHosted(snap, row.hosting)) return keepRun(t, actor.memberId, agent.id, firstRun(r));
    if (snap.installation.own_agents!.policy === "cloud" && row.hosting !== "ended") return host(t, r, agent.id, "policy", null);
    if ((await t`select 1 from questions where ${openAsks(t)} and action->>'agent_id' = ${agent.id}`).length) return;
    const { max } = snap.installation.own_agents!.hosted!.budget;
    const people = (await hostedNow(t, snap)).size, who = snap.members.get(actor.memberId)!;
    const action: HostAction = { type: CARD, agent_id: agent.id, person_id: actor.memberId };
    const id = newId("qn");
    await t`insert into questions (id, thread_id, from_id, blocking, to_kind, to_id, body, pattern, options, action)
            values (${id}, null, ${actor.memberId}, false, 'role', 'admin',
                    ${`@${who.handle} asks for a cloud computer for their assistant, @${agent.handle}. It would run on **${r.name}** (${vendorName(r.adapter)}), at first with ${firstRun(r).model}, and may spend ${max === "unlimited" ? "without a limit of its own" : `up to ${amount(max, null, r.adapter)} a month`}. ${people} ${people === 1 ? "assistant runs" : "assistants run"} there now, and that account used ${amount(await spentOn(t, r.name), r.max_budget, r.adapter)} this month.`},
                    'approval', ${t.json(["approve", "reject"])}, ${t.json(action as never)})`;
    await emit(t, { kind: "own_agent.host_asked", actor_id: actor.memberId, payload: { member_id: agent.id, question_id: id } });
  });
  ctx.wake("ready");
}

/** Take the actor's own ask back. */
export async function dropHostingAsk(ctx: Ctx, actor: Actor): Promise<void> {
  if (!ownSession(actor)) throw forbidden("you take your request back from your own session, never from a claim, a lead or a chat");
  await tx(ctx.sql, async (t) => {
    const agent = ownAgentOf(await active(ctx, t, true), actor.memberId);
    if (!agent || !(await closeHostingAsk(t, agent.id))) throw conflict("nothing_asked", "you have no request for a hosted assistant waiting", { ui: "Your request was answered already." });
  });
}

/** What locks an ask's agent, before the ask itself is locked (`answerAsk`). */
export const lockHosting = (t: Tx, a: Partial<HostAction> | null) => (a?.type === CARD ? t`select 1 from own_agents where agent_id = ${a.agent_id ?? ""} for update` : null);

/** An administrator's answer to the card, in `answerAsk`'s transaction. Judged now, not when it was asked. */
export async function answerHosting(ctx: Ctx, t: Tx, snap: Snapshot, a: HostAction, actor: Actor, answer: string): Promise<void> {
  if (!ownSession(actor)) throw forbidden("a hosted assistant is approved from your own session, never by a claim, a lead or a chat message");
  const by = snap.members.get(actor.memberId)?.handle;
  if (answer !== "approve") return tell(t, a.agent_id, `@${by} turned down your request for a hosted assistant. You can still connect a machine of your own${hostedOn(snap) ? ", or ask again" : ""}: ${setupUrl(ctx)}`);
  const r = hostedOn(snap);
  if (!r) throw off();
  const [live] = await t`select 1 from members where id = ${a.agent_id} and disabled_at is null`;
  if (ownAgentOf(snap, a.person_id)?.id !== a.agent_id || !live) throw conflict("own_agent_suspended", "the agent this was asked for is suspended or gone");
  await host(t, r, a.agent_id, "approved", actor.memberId);
  await tell(t, a.agent_id, `@${by} approved your hosted assistant. It answers here from now on, with nothing to set up. The first answer takes a little longer.`);
}

/** An administrator takes one person's hosting back, by the person's or the agent's handle: its run there ends now, and its computer goes. */
export async function endHosting(ctx: Ctx, actor: Actor, handle: string): Promise<{ handle: string }> {
  const out = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins stop hosting an assistant");
    const id = snap.byHandle.get(handle.replace(/^@/, "")), m = id ? snap.members.get(id) : undefined;
    const agent = m?.own_agent_of !== undefined ? m : id ? ownAgentOf(snap, id) : undefined;
    if (!agent) throw notFound("own agent");
    const row = await lockRow(t, agent.id);
    if (!stillHosted(snap, row.hosting)) throw conflict("not_hosted", `@${agent.handle} is not hosted`);
    await t`update own_agents set hosting = 'ended', hosting_by = ${actor.memberId}, hosting_at = now() where agent_id = ${agent.id}`;
    if (cloudRun(row.run)) await takeOff(ctx, t, snap, agent.id, `@${snap.members.get(actor.memberId)!.handle} stopped hosting your assistant`);
    await emit(t, { kind: "own_agent.host_ended", actor_id: actor.memberId, payload: { member_id: agent.id } });
    return { handle: agent.handle };
  });
  for (const w of ["ready", "message"] as const) ctx.wake(w);
  return out;
}

/** It runs in the cloud no more: nothing is chosen for it, its wake there ends (`tidy` deletes its computer), and its person is told why. */
async function takeOff(ctx: Ctx, t: Tx, snap: Snapshot, agentId: string, why: string): Promise<void> {
  await t`update own_agents set run = null where agent_id = ${agentId}`;
  for (const h of await t<{ id: string }[]>`select id from hosts where member_id = ${agentId} and runner is not null and pruned_at is null`) await pruneWrapper(ctx, t, snap, h.id, "runner_removed", null);
  await emit(t, { kind: "own_agent.run", payload: { member_id: agentId } });
  await tell(t, agentId, `${why}, so your messages wait. You can connect a machine of your own${hostedOn(snap) ? ", or ask for a hosted one" : ""}: ${setupUrl(ctx)}`);
}

// ---- keeping it true ----------------------------------------------------------------------------

/**
 * Under `policy: cloud`, put own agents on the runner that have a conversation (or `agentId`, whose person starts one now) and
 * nothing to run it on: no machine ever connected and nothing chosen. One whose hosting an administrator ended stays off.
 */
export async function hostByPolicy(ctx: Ctx, agentId?: string): Promise<void> {
  const seen = await active(ctx);
  if (seen.installation.own_agents?.policy !== "cloud" || !hostedOn(seen)) return;
  const due = (q: Sql | Tx, ids: string[]) => q<{ id: string }[]>`
    select m.id from members m left join own_agents o on o.agent_id = m.id
    where m.id = any(${ids}) and m.disabled_at is null and o.run is null and o.hosting is distinct from 'ended'
      and not exists (select 1 from hosts h where h.member_id = m.id and h.runner is null and h.pruned_at is null and h.last_seen_at is not null)
      ${agentId ? q`` : q`and exists (select 1 from projects p where p.lead_id = m.id and not p.paused and p.concluded_at is null)`}`;
  for (const { id } of await due(ctx.sql, agentId ? [agentId] : ownAgentIds(seen))) {
    await tx(ctx.sql, async (t) => {
      const snap = await active(ctx, t, true), r = hostedOn(snap);
      await lockRow(t, id);
      if (r && snap.installation.own_agents?.policy === "cloud" && (await due(t, [id])).length) await host(t, r, id, "policy", null);
    });
  }
}

/**
 * One pass of the runners' loop over who is hosted, against the configuration as it is now. Who may not be any more is taken
 * off and told; who runs what the runner no longer offers gets what it offers first, since that was an administrator's choice
 * and not theirs; an ask that nobody could approve now is closed.
 */
export async function settleHosting(ctx: Ctx, seen: Snapshot): Promise<void> {
  const ids = ownAgentIds(seen);
  if (!ids.length) return;
  const wrong = (snap: Snapshot, row: Row): "over" | "no_run" | null => {
    // Approved, and taken off while the policy hosted nobody: it hosts again.
    if (!row.run && row.hosting === "approved" && hostedOn(snap)) return "no_run";
    if (!cloudRun(row.run)) return null;
    const r = hostedOn(snap);
    if (!r || !stillHosted(snap, row.hosting)) return "over";
    const has = hostedOffers(r);
    return has.runs.includes(runKey(row.run!)) && has.workspaces.includes(row.run!.workspace!) ? null : "no_run";
  };
  for (const row of await ctx.sql<Row[]>`select agent_id, run, hosting from own_agents where (run is not null or hosting = 'approved') and agent_id = any(${ids})`) {
    if (!wrong(seen, row)) continue;
    await tx(ctx.sql, async (t) => {
      const snap = await active(ctx, t, true), what = wrong(snap, await lockRow(t, row.agent_id));
      if (what === "no_run") await keepRun(t, null, row.agent_id, firstRun(hostedOn(snap)!));
      if (what === "over") await takeOff(ctx, t, snap, row.agent_id, "This server's settings changed, and your assistant does not run in the cloud any more");
    });
    ctx.wake("message");
  }
  await hostByPolicy(ctx);
  for (const { a } of await ctx.sql<{ a: HostAction }[]>`select action a from questions where ${openAsks(ctx.sql)}`) {
    const [live] = await ctx.sql`select 1 from members where id = ${a.agent_id} and disabled_at is null`;
    if (hostedOn(seen) && live && ownAgentOf(seen, a.person_id)?.id === a.agent_id) continue;
    await tx(ctx.sql, (t) => closeHostingAsk(t, a.agent_id));
  }
}

/** Forget who is hosted, before a server that knows nothing of it is put back: it would take their cloud run for a machine's. */
export async function forgetHosting(t: Tx): Promise<void> {
  await t`update own_agents set run = null where hosting is not null and run->>'adapter' = 'factory'`;
  await t`update own_agents set hosting = null, hosting_by = null, hosting_at = null where hosting is not null`;
  await t`update questions set answered_at = now(), answered_via = 'closed', answer = 'superseded' where ${openAsks(t)}`;
}

// ---- views --------------------------------------------------------------------------------------

/** Hosting as the person's own page shows it (`agentId` null: they have no agent yet), or null where nobody is hosted. */
export async function hostingView(q: Sql | Tx, snap: Snapshot, agentId: string | null) {
  const r = hostedOn(snap);
  if (!r) return null;
  const row = agentId ? await rowOf(q, agentId) : null;
  const [ask] = agentId ? await q<{ created_at: Date; answered_at: Date | null; answer: string | null; answered_by: string | null }[]>`
    select created_at, answered_at, answer, answered_by from questions where action->>'type' = 'own_agent.host' and action->>'agent_id' = ${agentId} order by created_at desc, id desc limit 1` : [];
  const on = runsThere(snap, row), mine = stillHosted(snap, row?.hosting);
  const { max } = snap.installation.own_agents!.hosted!.budget;
  const at = (id: string | null) => (id ? snap.members.get(id)?.handle ?? null : null);
  return {
    on,
    /** Whether it may run there without asking anyone. */
    allowed: mine || (snap.installation.own_agents!.policy === "cloud" && row?.hosting !== "ended"),
    asked_at: ask && !ask.answered_at ? ask.created_at : null,
    // The last word on it, while there is nothing newer: an administrator's no, or that they stopped hosting it.
    refused: !mine && ask?.answer === "reject" && !(row?.hosting === "ended" && row.hosting_at! > ask.answered_at!) ? { what: "rejected" as const, at: ask.answered_at!, by: at(ask.answered_by) }
      : row?.hosting === "ended" ? { what: "ended" as const, at: row.hosting_at!, by: at(row.hosting_by) } : null,
    vendor: vendorName(r.adapter), ...hostedOffers(r),
    spent: agentId && mine ? `${amount(await spentByMember(q, agentId), max === "unlimited" ? null : max, r.adapter)} this month` : null,
  };
}

/** Whom the runner hosts, for Operations: everyone who may run there, on it now or not. */
export async function hostedList(q: Sql | Tx, snap: Snapshot, r: Runner) {
  if (hostedOn(snap)?.name !== r.name) return null;
  const { max } = snap.installation.own_agents!.hosted!.budget;
  const rows = await q<Row[]>`select agent_id, run, hosting, hosting_by, hosting_at from own_agents where hosting is not null and agent_id = any(${ownAgentIds(snap)}) order by hosting_at, agent_id`;
  const out = [];
  for (const row of rows.filter((x) => stillHosted(snap, x.hosting))) {
    const m = snap.members.get(row.agent_id)!;
    out.push({
      agent: m.handle, person: m.own_agent_of!, on: runsThere(snap, row), run: cloudRun(row.run) ? runKey(row.run!) : null, hosting: row.hosting!, /** Who approved it: null by policy, or once they are removed. */ by: snap.members.get(row.hosting_by ?? "")?.handle ?? null, at: row.hosting_at!,
      spent: `${amount(await spentByMember(q, row.agent_id), max === "unlimited" ? null : max, r.adapter)} this month`,
    });
  }
  return out;
}
