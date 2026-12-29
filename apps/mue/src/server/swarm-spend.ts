// Swarms (ADR 0017), spend: weighted tokens counted on heartbeats into a ledger by claim and seat, a seat's limit and
// the swarm's (caps, not reservations: T2, N6), Adjust as a thread event, and the stop rule (spend past P%, N5).
//
// L14 for spend: a heartbeat holds its claim row, so it never waits on the swarm row (a stop takes the swarm row, then
// claims). It adds to the seat row only; the swarm's spend is its seats' sum, read without a lock. No verb takes a seat
// row and then a claim, so the seat row never closes a cycle. A beat's second update of its seat row re-checks that row's
// foreign key, a `key share` on the swarm row: it never waits on a verb, whose `for no key update` it does not conflict with.
import { admissionOf, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, notFound } from "../domain/problem.ts";
import { isOver, roleLine, SPEND_PUSH_MS, type PauseReason, type SeatOver, type SeatRole, type SpendByRole } from "../domain/swarm.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { afterCommit, tx, type Tx } from "./db.ts";
import { swarmHooks, type ClaimRow } from "./work.ts";
import { bump, holdReady, limitArg, num, optText, release, runnable, swarmOf, trySwarm, whoIn, type SeatRow, type SwarmRow, type Who } from "./swarm-core.ts";

/** A swarm's spend: its seats' (forks included). */
export async function swarmSpent(t: Tx, swarmThread: string): Promise<number> {
  const [r] = await t<{ n: string }[]>`select coalesce(sum(spent), 0)::bigint n from swarm_seats where swarm_thread = ${swarmThread}`;
  return Number(r!.n);
}

/**
 * The limits that may hold a swarm's seats, read in one query: the swarm's, and each cap seat's (a lead seat some seat's
 * `cap_seat` names) with the spend it binds: its own and every seat naming it. A released cap seat's limit still binds (an
 * exit never lifts what seating could not mint; nor does a successor): the owner may change it (`adjust`). `lead`: the
 * live lead's member, only to name it as one to ask.
 */
export interface Cap { member_id: string; limit: number | null; spent: number; released: boolean; seats: string[] }
export interface Limits { limit: number | null; spent: number; caps: Map<string, Cap>; lead: string | null }

export async function limitsOf(t: Tx, swarmThread: string): Promise<Limits> {
  // `lead`'s `limit 1`: a swarm has at most one live lead (invite refuses a second: lead_exists).
  const [r] = await t<{ limit_tokens: string | null; spent: string; lead: string | null; caps: { id: string; member_id: string; limit: number | string | null; spent: number | string; released: boolean; seats: string[] }[] }[]>`
    select s.limit_tokens, (select coalesce(sum(x.spent), 0) from swarm_seats x where x.swarm_thread = s.thread_id)::bigint spent,
           (select x.member_id from swarm_seats x where x.swarm_thread = s.thread_id and x.role = 'lead' and x.state <> 'released' limit 1) lead,
           (select coalesce(json_agg(json_build_object('id', c.id, 'member_id', c.member_id, 'limit', c.limit_tokens, 'spent', c.spent + d.spent,
                                                       'released', c.state = 'released', 'seats', d.seats)), '[]')
            from (select cap_seat, sum(spent) spent, array_agg(id order by id) seats from swarm_seats
                  where swarm_thread = s.thread_id and cap_seat is not null group by cap_seat) d
            join swarm_seats c on c.id = d.cap_seat) caps
    from swarms s where s.thread_id = ${swarmThread}`;
  if (!r) return { limit: null, spent: 0, caps: new Map(), lead: null };
  return {
    limit: num(r.limit_tokens), spent: Number(r.spent), lead: r.lead,
    caps: new Map(r.caps.map((c) => [c.id, { member_id: c.member_id, limit: c.limit === null ? null : Number(c.limit), spent: Number(c.spent), released: c.released, seats: c.seats }])),
  };
}

/**
 * Which limit holds a seat (L5), and whose seat limit it is (null: the swarm's): its own; else its cap seat's (`cap_seat`,
 * or the seat itself when others name it) over their spend together (a lead never mints itself a budget by seating its
 * own member again: still a cap, T2); else its swarm's. Null when none is reached, and always for the lead on the huddle
 * (a schedule's run, N4 for schedules): its tokens are not counted, so no limit is its to hold.
 */
export function overOf(seat: Pick<SeatRow, "id" | "swarm_thread" | "thread_id" | "cap_seat" | "limit_tokens" | "spent">, l: Limits): { limit: "seat" | "swarm"; seat: string | null } | null {
  // The huddle's lead: only a `huddle` row's seat has the huddle itself as its thread (`start`), so this is that kind.
  if (seat.thread_id === seat.swarm_thread) return null;
  if (isOver({ limit: num(seat.limit_tokens), spent: Number(seat.spent) })) return { limit: "seat", seat: seat.id };
  const capId = seat.cap_seat ?? seat.id;
  const cap = l.caps.get(capId);
  if (cap && isOver(cap)) return { limit: "seat", seat: capId };
  return isOver(l) ? { limit: "swarm", seat: null } : null;
}

export const overLimit = async (t: Tx, seat: Pick<SeatRow, "id" | "swarm_thread" | "thread_id" | "cap_seat" | "limit_tokens" | "spent">) => overOf(seat, await limitsOf(t, seat.swarm_thread));

/**
 * Whether `w` may change a limit (the budget verb's own predicate): the owner any; the lead a seat's, but never one of
 * its own member's seats (a lead never mints itself a budget), nor the swarm's.
 */
export const mayAdjust = (w: Who, seat: Pick<SeatRow, "member_id"> | null): boolean => w.owner || (w.manage && !!seat && seat.member_id !== w.actor.memberId);

/** A paused seat's limit and the viewer's remedy, from the budget verb's own predicate (`mayAdjust`), on limits read once. */
export function seatOver(snap: Snapshot, s: Pick<SwarmRow, "owner_id">, w: Who, seat: SeatRow, l: Limits): SeatOver | null {
  const o = overOf(seat, l);
  if (!o) return null;
  // The seat whose limit holds it: its own, or its cap seat (shared with the seats naming it).
  const cap = o.seat !== null && !isOver({ limit: num(seat.limit_tokens), spent: Number(seat.spent) }) ? l.caps.get(o.seat) ?? null : null;
  const over = { ...o, shared: cap && { limit: cap.limit, spent: cap.spent, seats: cap.seats, released: cap.released } };
  const held = o.seat === null ? null : cap ?? seat;
  if (mayAdjust(w, held)) return { ...over, remedy: "adjust", ask: null };
  const at = (id: string) => `@${snap.members.get(id)?.handle ?? id}`;
  const also = held && l.lead && l.lead !== held.member_id && l.lead !== w.actor.memberId ? ` or ${at(l.lead)}` : "";
  return { ...over, remedy: "ask", ask: `${at(s.owner_id)}${also}` };
}

/** Adjust (N6): `mue swarm budget <huddle> [--seat <seat>] --limit N`. One thread event, old → new, and who. */
export async function adjust(ctx: Ctx, actor: Actor, threadId: string, body: Record<string, unknown>): Promise<{ seat_id: string | null; limit: number | null; spent: number; over: boolean }> {
  const out = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const s = await swarmOf(t, threadId, true);
    const w = await whoIn(t, snap, s, actor);
    if (!w.manage) throw forbidden("only the swarm's owner or its lead may adjust limits");
    const next = limitArg(body["limit"]);
    const seatId = optText(body["seat"], "seat");
    let old: number | null;
    let spent: number;
    if (seatId) {
      const [seat] = await t<SeatRow[]>`select * from swarm_seats where id = ${seatId} and swarm_thread = ${s.thread_id} for no key update`;
      if (!seat) throw notFound("seat");
      // One exception: a released seat a live seat's `cap_seat` names still binds it, so its limit still changes.
      if (seat.state === "released") {
        const [binds] = await t`select 1 from swarm_seats where swarm_thread = ${s.thread_id} and cap_seat = ${seatId} and state <> 'released' limit 1`;
        if (!binds) throw conflict("seat_released", "this seat is released");
      }
      if (!mayAdjust(w, seat)) throw forbidden("a lead does not change its own member's seat limits (ask the owner)");
      const cap = num(s.limit_tokens);
      if (!w.owner && next !== null && cap !== null && next > cap) throw forbidden(`a lead sets a seat's limit within the swarm's (${cap})`);
      old = num(seat.limit_tokens);
      spent = Number(seat.spent);
      await t`update swarm_seats set limit_tokens = ${next} where id = ${seatId}`;
    } else {
      if (!w.owner) throw forbidden("only the swarm's owner changes the swarm's limit");
      old = num(s.limit_tokens);
      spent = await swarmSpent(t, s.thread_id);
      await t`update swarms set limit_tokens = ${next} where thread_id = ${s.thread_id}`;
    }
    await bump(t, s, "budget", actor.memberId, { seat: seatId, old, new: next });
    // A raise that brings the swarm's spend back under its stop rule clears the rule's pause (N5: raise or resume).
    let now = s;
    if (!seatId && s.state === "paused" && s.paused_reason === "stop_rule" && !(next !== null && s.spend_pct !== null && spent * 100 >= next * s.spend_pct)) {
      await t`update swarms set state = 'active', paused_reason = null, stop_fired_at = null where thread_id = ${s.thread_id}`;
      await bump(t, s, "resumed", actor.memberId, { by: "budget" });
      now = { ...s, state: "active" };
    }
    // Raised (or lifted): what a limit held resumes, its conversation continued.
    await release(t, now);
    return { seat_id: seatId, limit: next, spent, over: isOver({ limit: next, spent }) };
  });
  ctx.wake("ready");
  return out;
}

// ---- the stop rule (N5) ----------------------------------------------------------------------------

/**
 * Swarm spend past `spend_pct` % of its limit pauses the swarm once and asks the person owner (FYI): resume, raise the
 * limit, or stop. Run on beats and by the sweep, on a swarm row the caller holds. Whether it fired.
 */
export async function checkStopRule(t: Tx, s: SwarmRow): Promise<boolean> {
  const l = num(s.limit_tokens);
  if (s.stop_fired_at || s.state !== "active" || s.spend_pct === null || l === null) return false;
  if ((await swarmSpent(t, s.thread_id)) * 100 < l * s.spend_pct) return false;
  await t`update swarms set state = 'paused', paused_reason = 'stop_rule', paused_by = null, stop_fired_at = now() where thread_id = ${s.thread_id}`;
  // As a pause does: what is ready but not yet claimed is held (skipping a thread another transaction holds: its run
  // pauses on its first beat); claimed runs pause on their next beat.
  await holdReady(t, s.thread_id, null, "swarm", true);
  await t`insert into questions (id, thread_id, from_id, blocking, to_kind, to_id, body, pattern)
          values (${newId("qn")}, ${s.thread_id}, null, false, 'member', ${s.owner_id},
                  ${`Swarm stop rule: spend passed ${s.spend_pct}% of the swarm's limit. Agents are paused: resume, raise the limit, or stop.`}, 'fyi')`;
  await bump(t, s, "stop_rule", null, { spend_pct: s.spend_pct });
  return true;
}

// ---- spend by role, pushes ---------------------------------------------------------------------------

export async function spendByRole(t: Tx, swarmThread: string): Promise<SpendByRole> {
  const rows = await t<{ role: SeatRole; kind: "seat" | "fork" | null; spent: string }[]>`
    select x.role, st.kind, x.spent from swarm_seats x left join swarm_threads st on st.thread_id = x.thread_id where x.swarm_thread = ${swarmThread}`;
  const out: SpendByRole = { hunting: 0, verification: 0, triage: 0, forks: 0 };
  for (const r of rows) {
    const line = roleLine(r.role, r.kind);
    if (line) out[line] += Number(r.spent);
  }
  return out;
}
export const spendLine = (x: SpendByRole): string =>
  `Spend by role (weighted tokens, counted by Mue): hunting ${x.hunting} · verification ${x.verification} · triage ${x.triage} · forks ${x.forks}`;

/** Swarm → when its spend was last pushed (`swarm.spend`, at most every SPEND_PUSH_MS per swarm). Exported for tests. */
export const spendPushes = new Map<string, number>();

/** Spend going up shows in the swarm's views (L14: throttled to one invalidation per swarm every 2 seconds). */
async function pushSpend(t: Tx, swarmThread: string): Promise<void> {
  const now = Date.now();
  if (spendPushes.size > 5000) for (const [k, at] of spendPushes) if (now - at > 60_000) spendPushes.delete(k);
  if (now - (spendPushes.get(swarmThread) ?? 0) < SPEND_PUSH_MS) return;
  const [th] = await t<{ channel_id: string }[]>`select channel_id from threads where id = ${swarmThread}`;
  if (!th) return;
  await bump(t, { thread_id: swarmThread, channel_id: th.channel_id }, "spend", null, {}, { seq: false });
  // Recorded once the beat commits: a beat rolled back pushed nothing, and the next one pushes.
  afterCommit(t, () => spendPushes.set(swarmThread, now));
}

// ---- the heartbeat (L5, L14) -------------------------------------------------------------------------

/**
 * A heartbeat's part, in its transaction, which holds the claim row. Spend first: the ledger row and the seat's
 * `spent` (no swarm lock). The budget pause then takes the run's thread skip-locked (an exit takes the thread, then the
 * claim: a held thread is its holder's, and the next beat catches up) and is decided on the seat row and the swarm's
 * sum, so it holds even while a verb holds the swarm row. The stop rule and the swarm's pause need the swarm row and
 * never wait on it: a verb holding it decides for itself (overshoot stays one beat's spend).
 */
async function beat(_ctx: Ctx, t: Tx, _snap: Snapshot, c: ClaimRow, delta: number, live: boolean): Promise<PauseReason | null> {
  const [st] = await t<{ swarm_thread: string; seat_id: string; paused: string | null; kind: string }[]>`
    select swarm_thread, seat_id, paused, kind from swarm_threads where thread_id = ${c.thread_id}`;
  if (!st) return null;
  // The lead on the huddle (a schedule's run) spends nothing against its swarm: its tokens are not counted.
  if (delta && st.kind !== "huddle") {
    await t`insert into spend (claim_id, seat_id, delta) values (${c.id}, ${st.seat_id}, ${delta})`;
    await t`update swarm_seats set spent = spent + ${delta} where id = ${st.seat_id}`;
    await pushSpend(t, st.swarm_thread);
  }
  const stopRule = async (s: SwarmRow | "busy" | null) => (s && s !== "busy" ? checkStopRule(t, s) : false);
  // An ended claim's last spend is counted, nothing more.
  const [mine] = live ? await t`select id from threads where id = ${c.thread_id} for no key update skip locked` : [];
  if (!mine) {
    await stopRule(await trySwarm(t, st.swarm_thread));
    return null;
  }
  const [seat] = await t<SeatRow[]>`select * from swarm_seats where id = ${st.seat_id}`;
  if (await overLimit(t, seat!)) {
    // A seat's own pause (a person's) is never taken for the budget's: a raise lifts only `budget`.
    await t`update swarm_threads set paused = case when paused = 'seat' then 'seat' else 'budget' end where thread_id = ${c.thread_id}`;
    await t`update swarm_seats set state = 'paused' where id = ${st.seat_id} and state <> 'released'`;
    const s = await trySwarm(t, st.swarm_thread);
    await stopRule(s);
    if (s && s !== "busy") await bump(t, s, "budget_paused", null, { seat: st.seat_id });
    else if (s === "busy") {
      // The board hears of the pause now; the swarm's sequence is the row holder's to bump.
      const [h] = await t<{ channel_id: string }[]>`select channel_id from threads where id = ${st.swarm_thread}`;
      await bump(t, { thread_id: st.swarm_thread, channel_id: h!.channel_id }, "budget_paused", null, { seat: st.seat_id }, { seq: false });
    }
    return st.paused === "seat" ? "seat_paused" : "budget_paused";
  }
  if (st.paused === "seat") {
    // A seat's own pause ends its claim on time, even while another verb holds the swarm row.
    await t`update swarm_seats set state = 'paused' where id = ${st.seat_id} and state <> 'released'`;
    await stopRule(await trySwarm(t, st.swarm_thread));
    return "seat_paused";
  }
  const s = await trySwarm(t, st.swarm_thread);
  if (!s || s === "busy") return null;
  const fired = await stopRule(s);
  if (!fired && runnable(s, st.kind)) return null;
  await t`update swarm_threads set paused = 'swarm' where thread_id = ${c.thread_id}`;
  await t`update swarm_seats set state = 'paused' where id = ${st.seat_id} and state <> 'released'`;
  return "swarm_paused";
}

swarmHooks.beat = beat;
