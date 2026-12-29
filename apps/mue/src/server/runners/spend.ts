// What leads and work spend on cloud runners (ADR 0028), by calendar month in UTC. A vendor says what a whole session has spent so far;
// what it spent more since it was last read counts for the month it is read in. So a budget is held a little late: no
// vendor so far stops a session for us, and a limit is seen as passed only once it is.
import { ownAgentPerson } from "../../domain/access.ts";
import type { Snapshot } from "../../domain/config.ts";
import type { Sql, Tx } from "../db.ts";

/** This month, by the database's clock. */
export const thisMonth = (q: Sql | Tx) => q`date_trunc('month', now() at time zone 'utc')::date`;

/**
 * Note what a session has spent by now, once: null when the vendor does not say, which is noted too when it is `due`: its turn
 * is over. Returns what is on record for it.
 */
export async function book(t: Tx, s: { id: string; runner: string; thread_id: string; member_id: string }, spend: number | null, due = false): Promise<string | null> {
  const [was] = await t<{ spend: string | null }[]>`select spend from runner_sessions where id = ${s.id} for update`;
  if (!was) return null;
  if (spend === null) {
    if (due) await t`update runner_sessions set unshown_at = coalesce(unshown_at, now()) where id = ${s.id}`;
    return was.spend;
  }
  const more = spend - Number(was.spend ?? 0);
  if (more > 0) {
    await t`insert into runner_spend (runner, thread_id, member_id, month, spent) values (${s.runner}, ${s.thread_id}, ${s.member_id}, ${thisMonth(t)}, ${more})
            on conflict (month, runner, thread_id) do update set spent = runner_spend.spent + excluded.spent, member_id = excluded.member_id`;
  }
  const now = more < 0 ? was.spend : String(spend);
  await t`update runner_sessions set spend = ${now}, unshown_at = null where id = ${s.id}`;
  return now;
}

/** What all leads and work of a runner spent this month. */
export async function spentOn(q: Sql | Tx, runner: string): Promise<number> {
  const [r] = await q<{ n: number }[]>`select coalesce(sum(spent), 0)::float8 n from runner_spend where month = ${thisMonth(q)} and runner = ${runner}`;
  return r!.n;
}

/**
 * What counts this month towards the budget of the lead of this thread, whichever runner it was on: what the thread spent, or
 * for a person's own agent all of its conversations, so that a new one does not start again at nothing.
 */
export async function spentBy(q: Sql | Tx, snap: Snapshot, threadId: string, leadId: string): Promise<number> {
  if (ownAgentPerson(snap, leadId) !== null) return spentByMember(q, leadId);
  const [r] = await q<{ n: number }[]>`select coalesce(sum(spent), 0)::float8 n from runner_spend where month = ${thisMonth(q)} and thread_id = ${threadId}`;
  return r!.n;
}

/** What an agent spent this month, in all of its conversations. */
export async function spentByMember(q: Sql | Tx, memberId: string): Promise<number> {
  const [r] = await q<{ n: number }[]>`select coalesce(sum(spent), 0)::float8 n from runner_spend where month = ${thisMonth(q)} and member_id = ${memberId}`;
  return r!.n;
}
