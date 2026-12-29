// Own agents (ADR 0027): each person's one agent, on their machine and their subscription (or hosted: `hosting.ts`). Mue makes it (`people.own_agent`)
// the first time they start an instance of a kind in `own_agents:`, or when they set it up; it leads those instances. Its
// person gets its wrapper's ticket and chooses its run from what their machine offers. What they chose lives in
// `own_agents`, by agent, so it outlives any one conversation.
import { stringify as toYaml } from "yaml";
import { can, ownAgentOf, ownSession, type Actor } from "../domain/access.ts";
import { ownAgentIds, type Channel, type Member, type Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, invalid, Problem } from "../domain/problem.ts";
import { droppedOwnAgents, droppedOwnAgentSetup } from "../domain/run-adapters.ts";
import { parseRunKey, runKey, runKeysFor } from "../domain/run-key.ts";
import { readLeadRun, serverRun, type LeadRun } from "../domain/runs.ts";
import { issueTicket } from "./auth.ts";
import { active, applyRule, rewriteRevisions } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { closeHostingAsk, cloudRun, forgetHosting, hostedNow, hostingView } from "./hosting.ts";
import { hostOnboarding, setupPrompt } from "./install.ts";
import { leadRunState, leadWrapper, LEAD_DONE, ownRun, type LeadRunRow, type LeadWrapper } from "./leadlane.ts";
import { suspendIn } from "./people.ts";
import { systemNotice, type Advert } from "./work.ts";
import { wrapperOffline } from "./wrapper-online.ts";

/** Where a person sets up their own agent. */
export const setupUrl = (ctx: Ctx) => `${ctx.publicUrl}/agent`;

/** Whether an own agent may read and post in `ch`, where it would lead: the person's, or the one they would get. */
function mayLeadIn(snap: Snapshot, person: Member, ch: Channel): boolean {
  const has = ownAgentOf(snap, person.id);
  const id = has?.id ?? "mb_";
  const at = has ? snap : { ...snap, members: new Map(snap.members).set(id, newOwnAgent(id, person, "")) };
  const self: Actor = { memberId: id, sessionKind: "system" };
  return can(at, self, "read", ch) && can(at, self, "post", ch);
}

const newOwnAgent = (id: string, person: Member, handle: string) =>
  ({ id, handle, name: `${person.name}'s agent`, kind: "agent" as const, role: "member" as const, steward: person.handle, manager: person.handle, own_agent_of: person.handle });

export const noOwnAgents = () => conflict("no_own_agents", "this installation makes no own agents (own_agents: in ops/installation.yaml)", { ui: "Own agents are not turned on here. An administrator can turn them on." });

/**
 * `people.own_agent`: the actor's own agent, made now if they have none. Mue makes it itself, under that rule and at their
 * request (`applyRule`): `@<handle>-agent` (the next free name if taken), a member below them in People, in no team, so no
 * grant to a team ever reaches every person's machine. `lane` is where it is to lead: refused first if it could not.
 */
export async function ensureOwnAgent(ctx: Ctx, actor: Actor, lane?: Channel): Promise<{ id: string; handle: string }> {
  for (let tries = 1; ; tries++) {
    const snap = await active(ctx);
    const person = snap.members.get(actor.memberId);
    if (person?.kind !== "human" || actor.untrusted) throw forbidden("only a person has an own agent, and asks for it themselves");
    if (lane && !mayLeadIn(snap, person, lane)) {
      throw conflict("own_agent_no_post", `your own agent could not read and post in ${lane.path}, where it would lead: grant role:member read and post there`, { ui: "Your agent could not post where these conversations go. An admin of that channel can let every member post there." });
    }
    const has = ownAgentOf(snap, person.id);
    if (has) {
      const [off] = await ctx.sql`select 1 from members where id = ${has.id} and disabled_at is not null`;
      if (off) throw conflict("own_agent_suspended", `your own agent @${has.handle} is suspended: an admin restores it`, { ui: `Your agent @${has.handle} is suspended. An administrator can restore it.` });
      return { id: has.id, handle: has.handle };
    }
    // One they have already stays theirs with the key out: it still leads, so they still connect its machine.
    if (!snap.installation.own_agents?.kinds.length) throw noOwnAgents();
    const base = `${person.handle.slice(0, 25).replace(/-+$/, "")}-agent`;
    let handle = base;
    for (let n = 2; snap.byHandle.has(handle); n++) handle = `${base.slice(0, 28)}-${n}`;
    const { handle: _, ...file } = newOwnAgent(newId("mb"), person, handle);
    try {
      await applyRule(ctx, { rule: "people.own_agent", requestedBy: person.id }, { [`people/members/${handle}.yaml`]: toYaml(file) }, async (t) => {
        const [live] = await t`select 1 from members where id = ${person.id} and disabled_at is null for share`;
        if (!live) throw forbidden("a suspended person gets no agent");
      });
      return { id: file.id, handle };
    } catch (e) {
      // The configuration moved meanwhile, maybe by this person's other first message, which made it: look again.
      if (!(e instanceof Problem) || !["config_moved", "path_exists"].includes(e.code) || tries >= 5) throw e;
    }
  }
}

/** What a machine offers a lead: runs by their key, and workspaces. */
export interface Offered { runs: string[]; workspaces: string[] }
/** What the agent's machine offers: every run but scripts, by its key, and the workspaces. */
const offers = (h: LeadWrapper | undefined): Offered => ({ runs: h?.adverts.runs ? runKeysFor(h.adverts as Advert).filter((k) => k !== "script") : [], workspaces: h?.adverts.workspaces ?? [] });

async function choiceOf(q: Sql | Tx, agentId: string): Promise<LeadRun | null> {
  const [r] = await q<{ run: LeadRun | null }[]>`select run from own_agents where agent_id = ${agentId}`;
  return r?.run ?? null;
}

/** What a person must still do before their own agent answers, or null: `setup` (no machine on now) or `run` (nothing chosen). In the cloud, nothing. */
export async function ownAgentNeeds(ctx: Ctx, agentId: string): Promise<"setup" | "run" | null> {
  if ((await hostedNow(ctx.sql, await active(ctx))).has(agentId)) return null;
  return wrapperOffline(await leadWrapper(ctx.sql, agentId)) !== null ? "setup" : (await choiceOf(ctx.sql, agentId)) ? null : "run";
}

/** The actor's own agent, for `/agent` and `mue agent`: its machine, what it offers, what they chose, and what it leads. */
export async function myAgent(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  if (snap.members.get(actor.memberId)?.kind !== "human") throw forbidden("only a person has an own agent");
  const agent = ownAgentOf(snap, actor.memberId);
  const enabled = !!snap.installation.own_agents?.kinds.length;
  // What a person hands the agent on their machine, and what to say when they have no machine for it (`own_agents.policy`).
  const setup = { setup_prompt: setupPrompt(ctx.publicUrl), policy: snap.installation.own_agents?.policy ?? "local_only" };
  if (!agent) return { enabled, ...setup, hosting: await hostingView(ctx.sql, snap, null), agent: null };
  return tx(ctx.sql, async (t) => {
    const hosting = await hostingView(t, snap, agent.id);
    const h = await leadWrapper(t, agent.id);
    const off = wrapperOffline(h);
    const run = await choiceOf(t, agent.id);
    const offered = offers(h);
    // What it runs is offered by its machine, or by the runner that hosts it.
    const there = run && cloudRun(run) ? hosting ?? { runs: [], workspaces: [] } : offered;
    const leads = await t<(LeadRunRow & { slug: string; title: string; lead_thread_id: string | null })[]>`
      select p.slug, p.title, p.lead_thread_id, p.lead_id, p.lead_template, p.lead_model, p.lead_effort, p.lead_run, ${ownRun(t)} own_run
      from projects p where p.lead_id = ${agent.id} and not p.paused order by p.id desc limit 50`;
    const projects = [];
    for (const p of leads) {
      const { problem, waiting } = await leadRunState(t, snap, p);
      projects.push({ slug: p.slug, title: p.title, problem: problem?.text ?? null, waiting });
    }
    return {
      enabled, ...setup, hosting,
      agent: {
        handle: agent.handle, suspended: !!(await t`select 1 from members where id = ${agent.id} and disabled_at is not null`).length,
        machine: { state: off === null ? "online" as const : h?.last_seen_at ? "offline" as const : "none" as const, last_seen_at: h?.last_seen_at ?? null, ...offered },
        run: run && { key: runKey(run), workspace: run.workspace!, offered: there.runs.includes(runKey(run)) && there.workspaces.includes(run.workspace!) },
        projects,
      },
    };
  });
}

const ownOnly = (actor: Actor, what: string) => {
  if (!ownSession(actor)) throw forbidden(`${what} from your own session, never from a claim, a lead or a chat`);
};

/**
 * Set up the actor's own agent, made now if they have none: a ticket for its wrapper, with the commands that enrol and run
 * it on their machine. Only its wrapper's: it leads with the session that wrapper gets (ADR 0009), and a CLI ticket would
 * sign the person's own `mue` in as the agent. A ticket comes only to a member's own session (ADR 0013).
 */
export async function setUpMyAgent(ctx: Ctx, actor: Actor) {
  ownOnly(actor, "you set up your own agent");
  const agent = await ensureOwnAgent(ctx, actor);
  const ticket = await issueTicket(ctx, "host", agent.id, actor.memberId);
  return { handle: agent.handle, install_url: `${ctx.publicUrl}/install`, expires_in: "24 hours", ...hostOnboarding(ctx.publicUrl, agent.handle, ticket) };
}

const CANNOT_START = "Mue cannot start that model on this server. Choose another.";

/** The run a person names among `offered`, by their machine or (`cloud`) the runner that hosts it: a whole run and a workspace. Refused, saying what is offered, when either is not. */
export function chosenRun(offered: Offered, input: { run: string; workspace: string }, cloud = false): LeadRun {
  const who = cloud ? "this server's cloud runner" : "your machine", Who = cloud ? "Your organization" : "Your machine";
  const fields = parseRunKey(input.run);
  if (!fields) throw invalid("bad_field", `run '${input.run}' is not a run key: [adapter/]provider:model[:effort]`, { invalid: [{ path: "run", message: "[adapter/]provider:model[:effort]" }], ui: CANNOT_START });
  const run = { ...fields, effort: fields.effort ?? "default" };
  const key = runKey({ ...run, provider: run.provider ?? "default" });
  if (!offered.runs.includes(key)) throw conflict("run_not_offered", `${who} does not offer ${key}; it offers ${offered.runs.join(", ")}`, { offered: offered.runs, ui: `${Who} does not offer that model now. Choose another.` });
  if (!offered.workspaces.includes(input.workspace)) throw conflict("workspace_not_offered", `${who} has no workspace '${input.workspace}'; it has ${offered.workspaces.join(", ") || "none"}`, { offered: offered.workspaces, ui: `${Who} does not have that workspace now. Choose another.` });
  // A machine may offer what this server cannot use: an adapter it does not start, or a name that means something else here.
  try {
    if (serverRun(key) !== cloud) throw new Error(`run: ${run.adapter} runs on this server's cloud accounts, not on a machine`);
    return readLeadRun({ ...run, workspace: input.workspace }, "run");
  } catch (e) {
    throw invalid("bad_run", (e as Error).message, { ui: input.workspace === "any" ? "Mue cannot use a workspace named \"any\". Choose another, or rename that project in T3 Code." : CANNOT_START });
  }
}

/** Keep what `personId` chose for their own agent, or Mue for them (null). In the cloud, their ask for that is over. */
export async function keepRun(t: Tx, personId: string | null, agentId: string, run: LeadRun): Promise<void> {
  await t`insert into own_agents (agent_id, run, run_set_at) values (${agentId}, ${t.json(run as never)}, now())
          on conflict (agent_id) do update set run = excluded.run, run_set_at = excluded.run_set_at`;
  await emit(t, { kind: "own_agent.run", actor_id: personId, payload: { member_id: agentId } });
  if (cloudRun(run)) await closeHostingAsk(t, agentId);
}

/**
 * Choose what the actor's own agent runs: a whole run and a workspace, both among what its machine offers (as it last said,
 * so it may be off just now), or the cloud runner, for one that may run there (ADR 0028). So this also moves it from one to the other. It holds for everything it leads, above the project's and its channel's (ADR 0023).
 */
export async function setMyAgentRun(ctx: Ctx, actor: Actor, input: { run: string; workspace: string }) {
  ownOnly(actor, "you choose what your own agent runs");
  await tx(ctx.sql, async (t) => {
    const agent = ownAgentOf(await active(ctx, t, true), actor.memberId);
    if (!agent) throw new Problem(404, "no_own_agent", "you have no own agent yet: mue agent-setup makes it", { ui: "You have no agent yet: set it up first." });
    const cloud = await hostingView(t, await active(ctx, t), agent.id);
    if (cloud && serverRun(input.run)) {
      if (!cloud.allowed) throw conflict("not_hosted", `@${agent.handle} may not run in the cloud: ask for it first (mue agent-host)`, { ui: "An administrator has to approve a hosted assistant first." });
      if (!cloud.on) throw conflict("not_hosted", `@${agent.handle} does not run in the cloud now: move it there first (mue agent-host)`, { ui: "Your agent does not run in the cloud now. Move it there first." });
      return keepRun(t, actor.memberId, agent.id, chosenRun(cloud, input, true));
    }
    const offered = offers(await leadWrapper(t, agent.id));
    if (!offered.runs.length) throw conflict("no_machine", `@${agent.handle}'s machine has not said what it offers yet: connect it first (mue agent-setup)`, { ui: "Connect your machine first: it says what it can run." });
    const first = !(await choiceOf(t, agent.id));
    await keepRun(t, actor.memberId, agent.id, chosenRun(offered, input));
    // The last step of connecting a machine by hand: it has something to run on now. Another model on that machine settles no ask.
    if (first) await closeHostingAsk(t, agent.id);
  });
  ctx.wake("ready");
  return myAgent(ctx, actor);
}

/** How long an own agent's machine is gone, and its person's message unanswered, before they are told. */
const NOTICE_AFTER = "24 hours";

/**
 * Tell each person whose own agent's machine has been gone for a day while a message of theirs waited as long: one system
 * notice (ADR 0026) where the oldest such message is, with the set-up link, once until the machine is back. The message
 * still waits for the lead. Answers how many were told.
 */
export async function noticeOfflineOwnAgents(ctx: Ctx): Promise<number> {
  const snap = await active(ctx);
  // One in the cloud waits for no machine: what is wrong with its runner is the administrators' to hear.
  const cloud = await hostedNow(ctx.sql, snap);
  const own = [...snap.members.values()].flatMap((m) => (m.own_agent_of === undefined || cloud.has(m.id) ? [] : [{ agent: m.id, person: snap.byHandle.get(m.own_agent_of)! }]));
  if (!own.length) return 0;
  const due = (q: Sql | Tx, only?: string) => q<{ agent_id: string; thread_id: string; seen: Date | null }[]>`
    select a.agent_id, w.thread_id, a.seen
    from (select x.agent_id, x.person_id, (select max(h.last_seen_at) from hosts h where h.member_id = x.agent_id and h.leads and h.pruned_at is null and h.runner is null) seen
          from unnest(${own.map((o) => o.agent)}::text[], ${own.map((o) => o.person)}::text[]) x (agent_id, person_id)) a
      join members m on m.id = a.agent_id and m.disabled_at is null
      left join own_agents o on o.agent_id = a.agent_id
      cross join lateral (
        select ms.thread_id from projects p join messages ms on ms.thread_id = p.lead_thread_id
        where p.lead_id = a.agent_id and not p.paused and ms.author_id = a.person_id and ms.kind = 'post' and ms.created_at < now() - ${NOTICE_AFTER}::interval
          and not exists (select 1 from lead_inputs i join claims c on c.id = i.claim_id where i.message_id = ms.id and c.member_id = a.agent_id and c.end_reason = any(${LEAD_DONE}))
        order by ms.created_at, ms.id limit 1) w
    where coalesce(a.seen, m.created_at) < now() - ${NOTICE_AFTER}::interval
      and (o.offline_noticed_at is null or o.offline_noticed_at < a.seen) ${only ? q`and a.agent_id = ${only}` : q``}`;
  let told = 0;
  for (const { agent_id } of await due(ctx.sql)) {
    await tx(ctx.sql, async (t) => {
      // One notice, whichever node gets here first: judged again on the locked row.
      await t`insert into own_agents (agent_id) values (${agent_id}) on conflict do nothing`;
      await t`select 1 from own_agents where agent_id = ${agent_id} for update`;
      const [r] = await due(t, agent_id);
      if (!r) return;
      const h = `@${snap.members.get(agent_id)!.handle}`;
      await systemNotice(t, r.thread_id, `${r.seen ? `The machine your agent ${h} runs on has been offline for more than a day` : `Your agent ${h} is not set up on a machine yet`}, so your message is still waiting. ${r.seen ? "Start it again, or set it up on another machine" : "Set it up"}: ${setupUrl(ctx)}`);
      await t`update own_agents set offline_noticed_at = now() where agent_id = ${agent_id}`;
      told++;
    });
  }
  if (told) ctx.wake("message");
  return told;
}

/**
 * `mue-server admin drop-own-agents`: before a server from before own agents (ADR 0027) is put back. It refuses
 * `own_agents:` and `own_agent_of:`, also in a revision a thread is pinned to, so both keys come out of every stored
 * revision, in place. To it an own agent is any agent: whoever posts in its lead channel would direct it, on the
 * channel's run, on a person's machine, and `kind:agent` grants would reach it. So each one is suspended first.
 */
export async function dropOwnAgents(ctx: Ctx): Promise<{ revisions: number; agents: number }> {
  return tx(ctx.sql, async (t) => {
    await t`select revision_id from config_active for update`;
    const snap = await active(ctx, t);
    const own = ownAgentIds(snap).sort();
    for (const id of own) await suspendIn(ctx, t, snap, null, id);
    await forgetHosting(t);
    await t`delete from own_agents`;
    return { agents: own.length, revisions: await rewriteRevisions(t, "own_agent", droppedOwnAgents) };
  });
}

/** `mue-server admin drop-own-agent-setup`: before a server that has own agents but not `policy:` and `setup_guidance:` is put back. */
export const dropOwnAgentSetup = (ctx: Ctx): Promise<{ revisions: number }> =>
  tx(ctx.sql, async (t) => {
    await t`select revision_id from config_active for update`;
    await forgetHosting(t);
    return { revisions: await rewriteRevisions(t, "own_agent", droppedOwnAgentSetup) };
  });
