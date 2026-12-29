// The budgets of cloud runners (ADR 0028): a runner's `max_budget`, which all that it runs shares, and what a channel's
// `process.run.budget` gives each of its leads, or each claim of its work. The loop judges both at every pass, on what is stored (`spend.ts`) and the
// configuration as they are then, so a new month or a raised limit lifts what a crossed one did.
import { ownAgentPerson } from "../../domain/access.ts";
import { ownAgentIds, runnerOf, type Runner, type Snapshot } from "../../domain/config.ts";
import { newId } from "../../domain/ids.ts";
import type { Budget } from "../../domain/runs.ts";
import { active } from "../config.ts";
import type { Ctx } from "../context.ts";
import { tx, type Sql, type Tx } from "../db.ts";
import { emit } from "../events.ts";
import { BUDGET, budgetNews, hearsBudget, type FeedEvent } from "../leadfeed.ts";
import { leadRun, newestLed, ownRun, type LeadRunRow } from "../leadlane.ts";
import type { RunOverride } from "../override.ts";
import { threadTags } from "../tags.ts";
import { mayAnswerAsk, systemNotice } from "../work.ts";
import { claimBudget } from "./work.ts";
import { spentBy, thisMonth } from "./spend.ts";
import { amount, blockedText, closeNotice, halted, runnerRow, unitOf, type Halted } from "./state.ts";

type LeadRow = LeadRunRow & { thread_id: string; channel_id: string; lead_of: string | null; slug: string | null; parent_slugs: string[] | null; owner_id: string | null; owner_off: boolean };
const leadRows = (q: Sql | Tx) => q`
  select t.id thread_id, t.channel_id, t.lead_of, p.slug, p.parent_slugs, p.owner_id, exists (select 1 from members m where m.id = p.owner_id and m.disabled_at is not null) owner_off, p.lead_id, p.lead_template, p.lead_model, p.lead_effort, p.lead_run, ${ownRun(q)} own_run
  from threads t left join projects p on p.lead_thread_id = t.id and not p.paused`;

/** The budget of a lead that a runner runs, and that runner; null when it has none. */
function budgetOf(snap: Snapshot, p: LeadRow): { budget: Budget; runner: Runner; handle: string } | null {
  const ch = snap.channels.get(p.channel_id), runner = p.lead_id ? runnerOf(snap, p.lead_id) : undefined;
  const budget = ch && runner ? leadRun(snap, ch, p)?.budget : undefined;
  return budget && runner ? { budget, runner, handle: snap.members.get(p.lead_id!)?.handle ?? p.lead_id! } : null;
}

/** Whether anything that this runner runs has a limit, so that what its vendor does not say matters. */
export async function budgeted(q: Sql | Tx, snap: Snapshot, r: Runner): Promise<boolean> {
  if (r.max_budget !== null || (r.work && r.work.max !== null)) return true;
  // A work channel's own budget holds for the claims there now.
  const work = r.work ? await q<{ channel_id: string; run_override: RunOverride | null }[]>`
    select distinct t.channel_id, t.run_override from claims c join hosts h on h.id = c.host_id join threads t on t.id = c.thread_id where h.runner = ${r.name} and c.kind = 'agent' and c.status <> 'ended'` : [];
  return work.some((t) => claimBudget(snap, r, t)) || (await q<LeadRow[]>`${leadRows(q)} where p.lead_id = any(${r.agents})`).some((p) => budgetOf(snap, p));
}

/** Why nothing more may be spent for the lead of this thread on this runner, or null: how its wake then ends, and why in words. */
export async function budgetStop(q: Sql | Tx, snap: Snapshot, runner: string, threadId: string): Promise<{ reason: Halted; why: string } | null> {
  const row = await runnerRow(q, runner);
  if (halted(row?.blocked)) return { reason: row.blocked, why: blockedText(snap.runners.get(runner)?.adapter ?? "", row.blocked).why };
  const [p] = await q<LeadRow[]>`${leadRows(q)} where t.id = ${threadId}`;
  const b = p && budgetOf(snap, p);
  return b && (await spentBy(q, snap, threadId, p.lead_id!)) >= b.budget.max ? { reason: "budget_spent", why: "its budget for this month is spent" } : null;
}

/** What the lead of this thread has left of its budget this month; Infinity when it has none. */
export async function leadLeft(q: Sql | Tx, snap: Snapshot, threadId: string): Promise<number> {
  const [p] = await q<LeadRow[]>`${leadRows(q)} where t.id = ${threadId}`;
  const b = p && budgetOf(snap, p);
  return b ? b.budget.max - (await spentBy(q, snap, threadId, p.lead_id!)) : Infinity;
}

type Told = LeadRow & { spent: number; /** False for all but the newest conversation of a hosted assistant, whose budget they share: what it is told, it is told there. */ tells: boolean | null; level: "warned" | "spent" | null; notice_id: string | null; old: boolean; open_for: string | null };
/** Every lead thread that spent something this month, or that something was told of. */
function toldRows(q: Sql | Tx, snap: Snapshot) {
  const own = ownAgentIds(snap);
  return q`
  select l.*, coalesce((select sum(s.spent) from runner_spend s where s.month = ${thisMonth(q)} and case when l.lead_id = any(${own}) then s.member_id = l.lead_id else s.thread_id = l.thread_id end), 0)::float8 spent,
         (not l.lead_id = any(${own}) or l.thread_id = ${newestLed(q, q`l.lead_id`)}) tells,
         b.level, b.notice_id, coalesce(b.month <> ${thisMonth(q)}, false) old,
         (select n.to_id from questions n where n.id = b.notice_id and n.answered_at is null) open_for
  from (${leadRows(q)}) l left join lead_budgets b on b.thread_id = l.thread_id
  where b.thread_id is not null or l.lead_of is not null and l.thread_id in (select s.thread_id from runner_spend s where s.month = ${thisMonth(q)})
    or l.lead_id = any(${own}) and l.lead_id in (select s.member_id from runner_spend s where s.month = ${thisMonth(q)})
  order by l.thread_id`;
}

const levelOf = (snap: Snapshot, p: Told): Told["level"] => {
  const b = p.tells ? budgetOf(snap, p)?.budget : null;
  return !b ? null : p.spent >= b.max ? "spent" : b.warn_at !== undefined && p.spent >= b.warn_at ? "warned" : null;
};
/** Whom the notice of a spent budget goes to: the project's owner, or the administrators when it has none, or one that would not see it: suspended, or who may not post in the lead channel. */
function noticeTo(snap: Snapshot, p: LeadRow): { kind: "member" | "role"; id: string } {
  const owner = p.owner_id;
  const sees = owner !== null && !p.owner_off && mayAnswerAsk(snap, { memberId: owner, sessionKind: "system" }, { to_kind: "member", to_id: owner }, { id: p.thread_id, channel_id: p.channel_id, lead_of: p.lead_of }, undefined);
  return sees ? { kind: "member", id: owner } : { kind: "role", id: "admin" };
}
const toldLevel = (snap: Snapshot, p: Told) => !p.old && levelOf(snap, p) === p.level;
const settled = (snap: Snapshot, p: Told) => toldLevel(snap, p) && (p.open_for === null || p.open_for === noticeTo(snap, p).id);

/**
 * These events of a lead's unseen digests as its next wake is told them: of budgets only what holds now, with the numbers of
 * now, and what this lead may hear now. A month, a limit or a turn may have passed since a digest was posted.
 */
export async function budgetsNow(t: Tx, snap: Snapshot, leadId: string, channelId: string, events: FeedEvent[]): Promise<FeedEvent[]> {
  const ids = [...new Set(events.filter((e) => e.kind === BUDGET).map((e) => e.thread_id))];
  if (!ids.length) return events;
  const rows = await t<Told[]>`select * from (${toldRows(t, snap)}) x where x.thread_id = any(${ids})`;
  const claims = events.flatMap((e) => (e.kind === BUDGET && typeof e.payload?.["claim"] === "string" ? [e.payload["claim"]] : []));
  const live = new Set(claims.length ? (await t<{ id: string }[]>`select id from claims where id = any(${claims}) and status <> 'ended'`).map((c) => c.id) : []);
  return events.flatMap((e) => {
    if (e.kind !== BUDGET) return [e];
    // A work claim's holds while it runs.
    if (e.payload?.["claim"] !== undefined) return live.has(e.payload["claim"] as string) ? [e] : [];
    const p = rows.find((x) => x.thread_id === e.thread_id), b = p && budgetOf(snap, p), own = !!e.payload?.["own"];
    if (!b || levelOf(snap, p) !== (own ? "warned" : "spent") || !(own || hearsBudget(snap, leadId, channelId, p))) return [];
    return [{ ...e, payload: { spent: p.spent, max: b.budget.max, unit: unitOf(b.runner.adapter), own } }];
  });
}

/**
 * A work claim passed `warn_at`: the leads of its thread's projects are told, or the administrators when none looks after it.
 * Returns the administrators' notice, which closes with the claim.
 */
export async function tellWork(t: Tx, snap: Snapshot, c: { id: string; thread_id: string }, of: { spent: number; max: number; adapter: string }): Promise<string | null> {
  const [th] = await t<{ channel_id: string; title: string; owner_id: string | null }[]>`select t.channel_id, t.title, l.owner_id from threads t join lineages l on l.root_id = t.lineage_id where t.id = ${c.thread_id}`;
  let told = false;
  for (const p of (await threadTags(t, c.thread_id)).projects) {
    told = (await budgetNews(t, snap, p.slug, { thread_id: c.thread_id, channel_id: th!.channel_id, owner_id: th!.owner_id, spent: of.spent, max: of.max, unit: unitOf(of.adapter), claim: c.id })) || told;
  }
  if (told) return null;
  const id = newId("qn");
  await t`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern)
          values (${id}, ${c.thread_id}, false, 'role', 'admin', ${`The run on "${th!.title}" has used ${amount(of.spent, of.max, of.adapter)}. At its budget it is stopped, and the thread waits for its owner.`}, 'fyi')`;
  await emit(t, { kind: "detector.fired", thread_id: c.thread_id, payload: { detector: "work_budget_low", subject: c.id } });
  return id;
}

/**
 * Say what changed in how far each lead is through its budget, once. At `warn_at` the lead itself is woken. At `max` it is
 * not, since that would spend more: its project's owner is told, or the administrators (`noticeTo`), and the leads above
 * it are woken. A hosted assistant's person is told in their conversation instead. All at once, not with a feed's next digest. The notice closes when the lead may go on, and follows the owner.
 */
export async function tellBudgets(ctx: Ctx, seen: Snapshot): Promise<void> {
  for (const p of await ctx.sql<Told[]>`${toldRows(ctx.sql, seen)}`) {
    if (settled(seen, p)) continue;
    await tx(ctx.sql, async (t) => {
      const snap = await active(ctx, t, true);
      await t`select 1 from threads where id = ${p.thread_id} for update`;
      const [now] = await t<Told[]>`select * from (${toldRows(t, snap)}) x where x.thread_id = ${p.thread_id}`;
      if (!now || settled(snap, now)) return;
      const to = noticeTo(snap, now);
      if (toldLevel(snap, now)) {
        await t`update questions set to_kind = ${to.kind}, to_id = ${to.id} where id = ${now.notice_id} and answered_at is null`;
        await emit(t, { kind: "detector.fired", thread_id: now.thread_id, payload: { detector: "lead_budget_spent", subject: now.thread_id } });
        return;
      }
      await closeNotice(t, now.notice_id);
      await t`delete from lead_budgets where thread_id = ${now.thread_id}`;
      const level = levelOf(snap, now), b = budgetOf(snap, now);
      if (!level || !b) return;
      const news = { thread_id: now.thread_id, channel_id: now.channel_id, owner_id: now.owner_id, spent: now.spent, max: b.budget.max, unit: unitOf(b.runner.adapter) };
      let notice: string | null = null;
      if (level === "warned") await budgetNews(t, snap, now.slug!, news);
      // A hosted assistant's person is told where they talk to it, which is often a chat; nobody else is.
      else if (ownAgentPerson(snap, now.lead_id) !== null) await systemNotice(t, now.thread_id, `Your assistant @${b.handle} has used its budget for this month: ${amount(now.spent, b.budget.max, b.runner.adapter)}. Your messages wait. It goes on next month (UTC), or sooner if an administrator raises the limit.`);
      else {
        notice = newId("qn");
        await t`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern)
                values (${notice}, ${now.thread_id}, false, ${to.kind}, ${to.id},
                        ${`@${b.handle}, the lead of ${now.slug}, has used its budget for this month: ${amount(now.spent, b.budget.max, b.runner.adapter)}. It does not wake before next month (UTC), and its messages wait. For it to go on sooner, somebody who may change its lead channel raises process.run.budget there.`}, 'fyi')`;
        await emit(t, { kind: "detector.fired", thread_id: now.thread_id, payload: { detector: "lead_budget_spent", subject: now.thread_id } });
        for (const slug of now.parent_slugs ?? []) await budgetNews(t, snap, slug, news);
      }
      await t`insert into lead_budgets (thread_id, month, level, notice_id) values (${now.thread_id}, ${thisMonth(t)}, ${level}, ${notice})`;
    }).catch((e) => console.error(`runners: budget of ${p.thread_id}: ${e instanceof Error ? e.message : String(e)}`)); // the others are still told
    ctx.wake("ready");
  }
}
