// Worker classes (ADR 0014): an agent member with `fleet:` whose identical, ephemeral wrappers enrol with one reusable
// class token. Every wrapper acts with the class agent's own authority; this module only mints and ends machines.
import { admissionOf, isWorkerClass, mayManageClass, refuse, visible, type Actor } from "../domain/access.ts";
import { fleetOfflineAfter, parseDuration, type Member, type Snapshot } from "../domain/config.ts";
import { newId, randomToken, sha256 } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import { active, stillEnabled } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { slidingWindow } from "./ratelimit.ts";
import { classDemand, classHolder, providerHolds, pruneWrapper } from "./work.ts";

/** A fleet wrapper's session is bounded: a copied token stops working within a week, whatever becomes of its wrapper. */
const FLEET_SESSION = "7 days";

/** Failed class-token enrolments allowed per client a minute, in memory (one server node, as hooks' limit). */
const FAILURES_PER_MINUTE = 10;
const enrolFailures = slidingWindow(60_000);

/** The class member `id`, when `actor` may manage it (`mayManageClass`); with `needFleet`, only a worker class. */
function managedClass(snap: Snapshot, actor: Actor, id: string | undefined, needFleet = true): Member {
  const m = id ? snap.members.get(id) : undefined;
  if (!m) throw notFound("member");
  if (needFleet && !isWorkerClass(snap, m.id)) throw invalid("not_a_worker_class", `@${m.handle} is not a worker class: an admin adds fleet: { max: <n> } to its member file`);
  if (actor.sessionKind === "claim") throw forbidden("a claim never manages a worker class");
  if (!mayManageClass(snap, actor, m.id)) throw refuse(snap, actor, `only admins and those above @${m.handle} in People manage its class token and wrappers`);
  return m;
}

/** `for no key update`, as `cutOff` locks members and for its reason: `revoke --live` goes on to lock threads. */
const lockMembers = (t: Tx, ...ids: string[]) => t`select 1 from members where id = any(${ids}) order by id for no key update`;

/**
 * A new class token for `handle`, shown once (only its hash is kept). It replaces the live one at once: no grace
 * period, so new enrolments with the old token fail from now on, while wrappers it enrolled keep running.
 */
export async function rotateToken(ctx: Ctx, actor: Actor, handle: string) {
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const m = managedClass(snap, actor, snap.byHandle.get(handle.replace(/^@/, "")));
    await lockMembers(t, m.id, actor.memberId);
    await stillEnabled(t, actor.memberId);
    const old = await t`update fleet_tokens set revoked_at = now(), revoked_by = ${actor.memberId} where member_id = ${m.id} and revoked_at is null returning id`;
    const token = randomToken();
    await t`insert into fleet_tokens (id, member_id, token_hash, created_by) values (${newId("ft")}, ${m.id}, ${sha256(token)}, ${actor.memberId})`;
    await emit(t, { kind: "fleet.token_rotated", actor_id: actor.memberId, payload: { member_id: m.id, replaced: old.length > 0 } });
    return { handle: m.handle, member_id: m.id, token, replaced: old.length > 0, max: m.fleet!.max, offline_after: fleetOfflineAfter(m) };
  });
}

/** Revoke `handle`'s class token at once; with `live`, also prune every live ephemeral wrapper of the class. */
export async function revokeToken(ctx: Ctx, actor: Actor, handle: string, live: boolean) {
  const r = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const m = managedClass(snap, actor, snap.byHandle.get(handle.replace(/^@/, "")));
    await lockMembers(t, m.id);
    const revoked = await t`update fleet_tokens set revoked_at = now(), revoked_by = ${actor.memberId} where member_id = ${m.id} and revoked_at is null returning id`;
    let pruned = 0;
    if (live) {
      for (const h of await t<{ id: string }[]>`select id from hosts where member_id = ${m.id} and ephemeral and pruned_at is null order by id`) {
        if (await pruneWrapper(ctx, t, snap, h.id, "fleet_revoked", actor.memberId)) pruned++;
      }
    }
    await emit(t, { kind: "fleet.token_revoked", actor_id: actor.memberId, payload: { member_id: m.id, revoked: revoked.length > 0, pruned } });
    return { handle: m.handle, member_id: m.id, revoked: revoked.length > 0, wrappers_pruned: pruned };
  });
  if (r.wrappers_pruned) ctx.wake("ready");
  return r;
}

/** Prune one ephemeral wrapper now (`mue fleet kick`): its session ends and its claims go back to the queue. */
export async function kickWrapper(ctx: Ctx, actor: Actor, hostId: string) {
  const r = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const [h] = await t<{ member_id: string; ephemeral: boolean; pruned_at: Date | null }[]>`select member_id, ephemeral, pruned_at from hosts where id = ${hostId} for update`;
    if (!h) throw notFound("wrapper");
    // A class whose `fleet:` was taken off can still have its wrappers kicked.
    const m = managedClass(snap, actor, h.member_id, false);
    if (!h.ephemeral) throw invalid("not_ephemeral", `this is @${m.handle}'s permanent wrapper: stop it where it runs, or suspend @${m.handle}`);
    const pruned = await pruneWrapper(ctx, t, snap, hostId, "wrapper_revoked", actor.memberId);
    return { host_id: hostId, handle: m.handle, pruned };
  });
  if (r.pruned) ctx.wake("ready");
  return r;
}

/**
 * For each worker class, how many new wrappers have something to do now, by environment (`classDemand`), beside those it
 * has: what a launcher outside Mue reads to know when to start a machine. Any member may ask, and it counts only threads
 * in channels they can read, as `mue queue` lists them; the rest is what `members` shows everyone.
 */
export async function fleetDemand(ctx: Ctx, actor: Actor) {
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t);
    const classes = [];
    for (const m of [...snap.members.values()].filter((x) => isWorkerClass(snap, x.id))) {
      const [n] = await t<{ live: number; busy: number }[]>`
        select count(*)::int live, (count(*) filter (where exists (select 1 from claims c where c.host_id = h.id and c.status in ('offered','active'))))::int busy
        from hosts h where h.member_id = ${m.id} and h.ephemeral and h.pruned_at is null`;
      const holds = await providerHolds(t, classHolder(m.id));
      classes.push({
        handle: m.handle, max: m.fleet!.max, live: n!.live, busy: n!.busy,
        demand: await classDemand(ctx, t, snap, m.id, holds, (ch) => visible(snap, actor, ch)),
        holds: holds.map(({ provider, reason, until }) => ({ provider, reason, until })),
      });
    }
    return { classes };
  });
}

/**
 * Enrol an ephemeral wrapper with a class token (`host.enrol` with `class_token`): a fresh `hosts` row of the class
 * agent that never takes leads' wakes, with a bound host session of FLEET_SESSION. The class's live ephemeral wrappers
 * stay below `fleet.max`, counted under the agent's row lock so concurrent boots cannot pass it together.
 */
export async function enrolWrapper(ctx: Ctx, input: { token: string; name: string | null; instance_id: string | null; client: string }) {
  if (enrolFailures.count(input.client) >= FAILURES_PER_MINUTE) throw new Problem(429, "rate_limited", `more than ${FAILURES_PER_MINUTE} failed class-token enrolments a minute from here; wait a minute`);
  if (input.name !== null && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(input.name)) {
    throw invalid("bad_name", "a wrapper's name is 1 to 64 letters, digits, dots, dashes and underscores", { invalid: [{ path: "name", message: `got ${JSON.stringify(input.name)}` }] });
  }
  try {
    return await tx(ctx.sql, async (t) => {
      const tokenInvalid = () => new Problem(401, "token_invalid", "This class token was revoked, rotated or never issued", { try: "ask an admin or the class's manager for the current one: mue fleet rotate <agent>" });
      // Unlocked, only to find the class; the token's state is judged again below, under the lock rotate and revoke take.
      const [found] = await t<{ member_id: string }[]>`select member_id from fleet_tokens where token_hash = ${sha256(input.token)} and revoked_at is null`;
      if (!found) throw tokenInvalid();
      const snap = await active(ctx, t, true);
      const m = snap.members.get(found.member_id);
      if (!m?.fleet || !isWorkerClass(snap, m.id)) throw forbidden("this token's agent is no longer a worker class");
      const [row] = await t<{ disabled_at: Date | null }[]>`select disabled_at from members where id = ${m.id} for update`;
      if (!row || row.disabled_at) throw forbidden("member disabled");
      // Lock order member, then token, as in rotate and revoke: a rotation or revocation that held the member lock first
      // has committed by now, and an enrolment queued behind it sees that its token is no longer live.
      const [ft] = await t<{ id: string }[]>`select id from fleet_tokens where token_hash = ${sha256(input.token)} and member_id = ${m.id} and revoked_at is null for update`;
      if (!ft) throw tokenInvalid();
      const [live] = await t<{ n: number }[]>`select count(*)::int n from hosts where member_id = ${m.id} and ephemeral and pruned_at is null`;
      if ((live?.n ?? 0) >= m.fleet.max) {
        throw conflict("fleet_full", `@${m.handle} already has ${live?.n} live wrappers, its fleet.max: one is pruned when it stops or goes unheard for ${fleetOfflineAfter(m)}`);
      }
      const hostId = newId("hs");
      const name = input.name ?? `${m.handle}-${hostId.slice(-6)}`;
      await t`insert into hosts (id, member_id, name, instance_id, ephemeral, leads, offline_after)
              values (${hostId}, ${m.id}, ${name}, ${input.instance_id}, true, false, ${Math.round(parseDuration(fleetOfflineAfter(m)) / 1000)}::int * interval '1 second')`;
      const token = randomToken();
      await t`insert into sessions (id, member_id, kind, token_hash, device, expires_at, host_id)
              values (${newId("ss")}, ${m.id}, 'host', ${sha256(token)}, ${input.instance_id}, now() + ${FLEET_SESSION}::interval, ${hostId})`;
      await t`update fleet_tokens set last_used_at = now() where id = ${ft.id}`;
      await emit(t, { kind: "wrapper.enrolled", actor_id: m.id, payload: { host_id: hostId, member_id: m.id, ephemeral: true } });
      await emit(t, { kind: "session.created", actor_id: m.id, payload: { kind: "host", purpose: "fleet", host_id: hostId } });
      return { token, member_id: m.id, handle: m.handle, host_id: hostId, name, ephemeral: true, expires_in: FLEET_SESSION };
    });
  } catch (e) {
    if (e instanceof Problem && e.status === 401) enrolFailures.record(input.client);
    throw e;
  }
}
