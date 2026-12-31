// Runners (ADR 0028) as people and the leads' computers use them: what Operations shows, the stop switch, a runner's key,
// and the swap of that key for a wake's pass.
import { adminActor, adminInOwnSession, refuse, type Actor } from "../../domain/access.ts";
import { runnerOf, type Files, type Runner, type Snapshot } from "../../domain/config.ts";
import { newId, randomToken, sha256 } from "../../domain/ids.ts";
import { conflict, notFound, Problem } from "../../domain/problem.ts";
import { PASS_DEVICE } from "../auth.ts";
import { active, pinnedFor } from "../config.ts";
import type { Ctx } from "../context.ts";
import { tx, type Tx } from "../db.ts";
import { emit } from "../events.ts";
import { hostedList } from "../hosting.ts";
import { leadAdmits, leadSkill, sensitiveLead } from "../leadlane.ts";
import { getClaim, pinRefused } from "../work.ts";
import { spentOn } from "./spend.ts";
import { takesNoWork, workingOn } from "./work.ts";
import { amount, awakeOn, blockedText, KEY_VAR, reachability, runnerAdvert, runnerRow, sessionKeys, unitOf, vendorName } from "./state.ts";

/** Every configured runner for Operations: how it is, whom it runs, and its key. Administrators. */
export async function listRunners(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins see runners");
  const own = adminInOwnSession(snap, actor);
  const { sql } = ctx;
  const handle = (id: string | null) => (id ? snap.members.get(id)?.handle ?? id : null);
  const runners = [];
  for (const r of snap.runners.values()) {
    const row = await runnerRow(sql, r.name);
    // The runner of people's own agents lists every one: those on it now are the ones it runs.
    const hosted = await hostedList(sql, snap, r);
    const agents = hosted ? hosted.filter((x) => x.on).map((x) => snap.byHandle.get(x.agent)!) : r.agents;
    const [n] = await sql<{ leads: number; waiting: number }[]>`
      select (select count(*)::int from projects p where p.lead_id = any(${agents}) and not p.paused and p.lead_thread_id is not null) leads,
             (select count(*)::int from runner_sessions s where s.runner = ${r.name} and s.ended_at is null and s.pending is not null) waiting`;
    const computers = await sql<{ thread_id: string; name: string; state: string; seen_at: Date | null }[]>`select thread_id, name, state, seen_at from runner_machines where runner = ${r.name} order by created_at`;
    const [key] = await sql<{ created_at: Date; created_by: string | null; last_used_at: Date | null }[]>`select created_at, created_by, last_used_at from runner_keys where runner = ${r.name} and revoked_at is null`;
    const [h] = await sql<{ adverts: { runs?: unknown }; draining_at: Date | null; last_seen_at: Date | null }[]>`select adverts, draining_at, last_seen_at from hosts where runner = ${r.name} and pruned_at is null order by last_seen_at desc nulls last limit 1`;
    // One that hosts nobody yet has no row, and is heard from all the same.
    const seen = h ?? { adverts: { runs: r.runs }, draining_at: null, last_seen_at: row?.ok_at ?? null };
    const spent = await spentOn(sql, r.name);
    const b = row?.blocked ? blockedText(r.adapter, row.blocked) : null;
    runners.push({
      name: r.name, adapter: r.adapter, vendor: vendorName(r.adapter), agents: agents.map((a) => handle(a)!), hosted, runs: r.runs, workspaces: r.workspaces, runtime_mode: r.runtime_mode, capacity: r.capacity,
      state: row?.stopped_at ? "stopped" as const : row?.blocked ? "blocked" as const : reachability(seen, { row, machine: null }) === "online" ? "working" as const : row?.ok_at ? "offline" as const : "starting" as const,
      why: row?.stopped_at ? null : b && `${b.why.charAt(0).toUpperCase()}${b.why.slice(1)}. ${b.fix}`,
      error: row?.error ?? null, ok_at: row?.ok_at ?? null, stopped: row?.stopped_at ? { at: row.stopped_at, by: handle(row.stopped_by) } : null,
      ...n!, awake: await awakeOn(sql, r.name), work: r.work ? { ...r.work, running: await workingOn(sql, r.name) } : null, environments: Object.keys(r.environments), spent: `${amount(spent, r.max_budget, r.adapter)} this month`, spend: { spent, max: r.max_budget, unit: unitOf(r.adapter) }, computers, key: key ? { created_at: key.created_at, created_by: handle(key.created_by), last_used_at: key.last_used_at } : null, session_keys: sessionKeys(r), can: { switch: true, key: own && !sessionKeys(r) },
    });
  }
  // Computers of a runner taken out of the configuration: Mue has no key to delete them with.
  const left = await sql<{ runner: string; name: string }[]>`select runner, name from runner_machines where not runner = any(${[...snap.runners.keys()]}) order by runner, name`;
  return { runners, left };
}

const named = (snap: Snapshot, name: string): Runner => {
  const r = snap.runners.get(name);
  if (!r) throw notFound("runner");
  return r;
};

/** The stop switch: what it runs ends now and nothing starts, until it is started again. Leads' messages wait, and work is back in the queue. */
export async function switchRunner(ctx: Ctx, actor: Actor, name: string, stop: boolean) {
  await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins stop and start runners");
    const r = named(snap, name);
    await t`insert into runners (name) values (${r.name}) on conflict do nothing`;
    const done = stop ? await t`update runners set stopped_at = now(), stopped_by = ${actor.memberId} where name = ${r.name} and stopped_at is null returning 1`
      : await t`update runners set stopped_at = null, stopped_by = null, checked_at = null where name = ${r.name} and stopped_at is not null returning 1`;
    if (!done.length) throw conflict(stop ? "already_stopped" : "not_stopped", `runner ${r.name} is ${stop ? "stopped already" : "not stopped"}`);
    if (stop) await endPasses(t, r.name);
    await emit(t, { kind: stop ? "runner.stopped" : "runner.started", actor_id: actor.memberId, payload: { runner: r.name } });
  });
  ctx.wake("ready");
  return { name, stopped: stop };
}

/** No pass of a runner's works from here on, whatever its vendor's sessions still do. */
const endPasses = (t: Tx, runner: string) => t`
  update sessions s set revoked_at = now() from claims c join hosts h on h.id = c.host_id where s.claim_id = c.id and h.runner = ${runner} and s.device = ${PASS_DEVICE} and s.revoked_at is null`;

/** A new key for a runner, shown this once; the one before it stops at once. From an administrator's own session: it is a credential. */
export async function newRunnerKey(ctx: Ctx, actor: Actor, name: string) {
  const key = randomToken();
  await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    if (!adminInOwnSession(snap, actor)) throw refuse(snap, actor, "admins make a runner's key, from their own session");
    const r = named(snap, name);
    if (sessionKeys(r)) throw conflict("session_keys", `Mue gives each session of runner ${r.name} a key of its own, so there is none to make or paste`);
    await t`select pg_advisory_xact_lock(hashtext(${`mue:runner-key:${r.name}`}))`;
    await t`update runner_keys set revoked_at = now() where runner = ${r.name} and revoked_at is null`;
    await t`insert into runner_keys (id, runner, token_hash, created_by) values (${newId("rk")}, ${r.name}, ${sha256(key)}, ${actor.memberId})`;
    await emit(t, { kind: "runner.key_made", actor_id: actor.memberId, payload: { runner: r.name } });
  });
  return { name, var: KEY_VAR, key };
}

/** Take a runner's key back: what it runs gets no pass until there is a new one. */
export async function revokeRunnerKey(ctx: Ctx, actor: Actor, name: string) {
  await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins revoke a runner's key");
    // Also one of a runner no longer configured.
    const gone = await t`update runner_keys set revoked_at = now() where runner = ${name} and revoked_at is null returning 1`;
    if (!gone.length) throw notFound("runner key");
    await emit(t, { kind: "runner.key_revoked", actor_id: actor.memberId, payload: { runner: name } });
  });
  return { name };
}

/** Tell the administrators of something about a claim, once. */
async function tellOnce(t: Tx, detector: string, c: { id: string; thread_id: string }, text: string): Promise<void> {
  const first = await t`insert into detector_firings (detector, subject_id, thread_id) values (${detector}, ${c.id}, ${c.thread_id}) on conflict do nothing returning 1`;
  if (!first.length) return;
  await t`insert into questions (id, thread_id, blocking, to_kind, to_id, body, pattern) values (${newId("qn")}, ${c.thread_id}, false, 'role', 'admin', ${text}, 'fyi')`;
  await emit(t, { kind: "detector.fired", thread_id: c.thread_id, payload: { detector, subject: c.id } });
}

/**
 * `claims.redeem`: an agent's computer swaps its runner's key, the ID of a wake or work claim that runs there now and the code
 * in the message that started it for that wake's pass or that claim's token, once. The key is in reach of every droid of the account and the ID of everyone who
 * reads the thread; the code is only in that message, and alone opens nothing. A try without it, and a second one, are
 * refused and told to the administrators.
 */
export async function redeemWake(ctx: Ctx, claimId: string, key: string, code: string | null) {
  type Out = { token: string; skill: Files; handle: string; kind: "lead" | "work" } | { again: string } | { wrong: string };
  // How what is said of it names it.
  let what = "wake", its = "a wake";
  const out = await tx<Out>(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    const [k] = await t<{ id: string; runner: string }[]>`select id, runner from runner_keys where token_hash = ${sha256(key)} and revoked_at is null`;
    // A session's own key: it is good for what that session does now, while it lasts.
    const [s] = k ? [] : await t<{ runner: string; wake_claim_id: string }[]>`select runner, wake_claim_id from runner_sessions where key_hash = ${sha256(key)} and ended_at is null`;
    const r = snap.runners.get((k ?? s)?.runner ?? "");
    if (!r || sessionKeys(r) !== !!s) throw new Problem(401, "unauthenticated", "This runner key is not valid");
    const row = await runnerRow(t, r.name);
    if (row?.stopped_at) throw conflict("runner_stopped", `runner ${r.name} is stopped`, { try: "stop" });
    const [own] = await t<{ id: string }[]>`select c.id from claims c join hosts h on h.id = c.host_id where c.id = ${claimId} and h.runner = ${r.name} and c.kind in ('lead', 'agent') for update of c`;
    // One answer for a claim that is not there and one that is somebody else's.
    if (!own || (s && s.wake_claim_id !== own.id)) throw notFound("wake or claim on this runner");
    const whose = s ? `its Devin session's key` : `runner ${r.name}'s key`, renew = s ? "stop the runner" : "stop the runner and make a new key";
    const c = (await getClaim(t, claimId))!, work = c.kind === "agent";
    if (work) [what, its] = ["claim", "a claim"];
    const pinned = work ? await pinnedFor(ctx, snap, c.config_rev ?? snap.rev, t) : null;
    const [th] = work ? await t<{ channel_id: string }[]>`select channel_id from threads where id = ${c.thread_id} and claim_id = ${c.id}` : [];
    // What the offer refuses, asked again: since then a channel may have turned sensitive, say.
    const holds = !(await sensitiveLead(t, snap, c.member_id))
      && (pinned ? th && !takesNoWork(r) && !pinRefused(snap, runnerAdvert(r), th.channel_id, pinned) : await leadAdmits(t, snap, c));
    if (!["active", "stale"].includes(c.status) || !runnerOf(snap, c.member_id) || !holds) throw new Problem(409, "claim_superseded", `This ${work ? "claim" : "lead wake"} has ended; stop working on it`, { try: "stop" });
    const handle = snap.members.get(c.member_id)!.handle;
    const [w] = await t<{ redeem_hash: string | null }[]>`select redeem_hash from claims where id = ${c.id}`;
    // Null: a wake that began before there were codes.
    if (w!.redeem_hash !== null && (code === null || sha256(code) !== w!.redeem_hash)) {
      await tellOnce(t, "wake_wrong_code", c, `Somebody with ${whose} asked for the pass of ${its} of @${handle} (${c.id}) without the code from the message that started it, and was refused. It may be @${handle} itself, which left the code out. If it goes on, somebody else at that account may be trying to act as @${handle}: ${renew}.`);
      return { wrong: c.id };
    }
    const once = await t`update claims set redeemed_at = now() where id = ${c.id} and redeemed_at is null returning 1`;
    if (k) await t`update runner_keys set last_used_at = now() where id = ${k.id}`;
    if (!once.length) {
      await tellOnce(t, "wake_redeemed_twice", c, `Somebody with ${whose} asked a second time for the pass of ${its} of @${handle} (${c.id}), and was refused. It may be @${handle} itself, trying again after an answer that never reached it. If it goes on, ${renew}.`);
      return { again: c.id };
    }
    const token = randomToken();
    await t`insert into sessions (id, member_id, kind, claim_id, device, token_hash, expires_at) values (${newId("ss")}, ${c.member_id}, ${work ? "claim" : "cli"}, ${c.id}, ${PASS_DEVICE}, ${sha256(token)}, now() + interval '7 days')`;
    await emit(t, { kind: "session.created", actor_id: c.member_id, claim_id: c.id, payload: { kind: work ? "claim" : "cli", purpose: what } });
    // Work has the skill its thread is pinned to, as on a wrapper.
    const skill = pinned ? pinned.skill : leadSkill(snap.skill);
    return { token, skill, handle, kind: work ? "work" : "lead" };
  });
  // Outside the transaction, which keeps what the administrators are told.
  if ("wrong" in out) throw new Problem(403, "wrong_code", `This ${what}'s pass is given only with the code in the message that started it: run the mue redeem line of that message as it is written`, { try: "stop" });
  if ("again" in out) throw new Problem(409, "already_redeemed", `This ${what}'s pass was handed out already, and it is handed out once`, { try: "stop" });
  return { wake: claimId, ...out };
}
