// Joining without an invite (ADR 0030): somebody of a sign-in provider's tenant is let in by its `domain_auto`, or asks to be by
// its `domain_approve` and an administrator decides. `sso.ts` comes here with an account that is linked to nobody, was never
// linked, and whose address is on nobody's file.
import { stringify as toYaml } from "yaml";
import { adminInOwnSession, refuse, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, invalid, notFound, Problem } from "../domain/problem.ts";
import { joinHandle, joinName, providerTitle, tenantDoor, type ProviderAccount, type SsoProvider } from "../domain/sso.ts";
import type { Admission } from "../schema/config.ts";
import { active, applyRule, closeDraft, createDraft, mergeDraft } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";

/** How many requests of one tenant may be open at once, and how many new ones it may make in an hour. */
export const MAX_OPEN = 200;
export const MAX_NEW_PER_HOUR = 100;

type Account = Pick<ProviderAccount, "subject" | "tenant">;
const memberFile = (id: string, name: string, teams: readonly string[]) => toYaml({ id, name, kind: "human", role: "member", teams });
const memberPath = (handle: string) => `people/members/${handle}.yaml`;

/**
 * `address`, which the account `subject` is linked with, or null when another account of the provider used it up: it links one, for
 * good. An account also uses up the address it was last seen with, which it may have got since, if that is one the provider answers
 * for (`ownAddress`). That never takes an address from the account recorded with it, so `subject`'s own row comes first.
 */
export async function freeAddress(t: Tx, providerId: string, subject: string, address: string): Promise<string | null> {
  const [holder] = await t<{ subject: string }[]>`
    select subject from member_identities
    where provider_id = ${providerId} and (matched_email = ${address}
      or (subject <> ${subject} and email = ${address} and (tenant is not null or email like '%@gmail.com')))
    order by subject <> ${subject} limit 1`;
  return holder && holder.subject !== subject ? null : address;
}

/** In the transaction that adds member `memberId`: their row, which a configuration's revision and the account name, and the account, which uses up its address. */
async function addLinked(t: Tx, p: Pick<SsoProvider, "id" | "issuer">, a: Account & { email: string }, memberId: string, via: "domain_auto" | "domain_approve", by: string | null): Promise<void> {
  const id = newId("mi");
  await t`insert into members (id) values (${memberId})`;
  await t`insert into member_identities (id, provider_id, issuer, subject, tenant, member_id, email, matched_email, linked_via, linked_by)
          values (${id}, ${p.id}, ${p.issuer}, ${a.subject}, ${a.tenant}, ${memberId}, ${a.email}, ${await freeAddress(t, p.id, a.subject, a.email)}, ${via}, ${by})`;
  await emit(t, { kind: "identity.linked", actor_id: by ?? memberId, payload: { identity_id: id, provider: p.id, member_id: memberId, via } });
  await settleRequest(t, p.id, a.subject, memberId, by);
}

/** This account was linked to `memberId`, however that came: its request to join, a denied one too, is answered. */
export async function settleRequest(t: Tx, providerId: string, subject: string, memberId: string, by: string | null): Promise<void> {
  const [r] = await t<{ id: string }[]>`
    update signup_requests set status = 'approved', member_id = ${memberId}, decided_by = ${by}, decided_at = now()
    where provider_id = ${providerId} and subject = ${subject} and status <> 'approved' returning id`;
  if (r) await emit(t, { kind: "signup.approved", actor_id: by, payload: { request_id: r.id, member_id: memberId } });
}

/**
 * `people.sso_join`: the member for account `a`, whom `domain_auto` lets in. Mue adds them itself, under that rule (`applyRule`),
 * always with the member role. Decided by `snap`, so `moved` when that is no longer the configuration, or when somebody linked the
 * account meanwhile (its other sign-in): the caller looks again. A request an administrator denied stays denied here too.
 */
export async function join(ctx: Ctx, snap: Snapshot, p: SsoProvider, a: ProviderAccount): Promise<"joined" | "denied" | "moved"> {
  class Denied extends Error {}
  const door = tenantDoor(p, a)!;
  const id = newId("mb"), handle = joinHandle(door.email, snap.byHandle);
  try {
    await applyRule(ctx, { rule: "people.sso_join", requestedBy: id }, { [memberPath(handle)]: memberFile(id, joinName(a.name) || handle, door.teams) }, async (t) => {
      if ((await active(ctx, t)).rev !== snap.rev) throw conflict("config_moved", "Configuration changed meanwhile");
      const [r] = await t<{ status: string }[]>`select status from signup_requests where provider_id = ${p.id} and subject = ${a.subject} for update`;
      if (r?.status === "denied") throw new Denied();
      await addLinked(t, p, { ...a, email: door.email }, id, "domain_auto", null);
    });
    return "joined";
  } catch (e) {
    if (e instanceof Denied) return "denied";
    if ((e as { code?: string }).code === "23505" || (e instanceof Problem && ["config_moved", "path_exists"].includes(e.code))) return "moved";
    throw e;
  }
}

/**
 * Account `a` asks to join, for its tenant's `domain_approve`: one request for good, however often its holder tries (counted once
 * a minute). A denied one stays denied. `moved`: as for `join`.
 */
export async function requestToJoin(ctx: Ctx, snap: Snapshot, p: SsoProvider, a: ProviderAccount): Promise<"requested" | "denied" | "requests_full" | "moved"> {
  const door = tenantDoor(p, a)!, name = joinName(a.name);
  return tx(ctx.sql, async (t) => {
    // One new request of a tenant at a time, so the limits hold.
    await t`select pg_advisory_xact_lock(hashtext(${`signups:${p.id}:${door.tenant}`}))`;
    if ((await active(ctx, t, true)).rev !== snap.rev || (await t`select 1 from member_identities where provider_id = ${p.id} and subject = ${a.subject}`).length) return "moved";
    const [r] = await t<{ id: string; status: string }[]>`select id, status from signup_requests where provider_id = ${p.id} and subject = ${a.subject} for update`;
    if (r) {
      await t`update signup_requests set attempts = attempts + 1, last_attempt_at = now(), email = ${door.email}, name = ${name}, tenant = ${door.tenant}
              where id = ${r.id} and last_attempt_at < now() - interval '1 minute'`;
      return r.status === "denied" ? "denied" : "requested";
    }
    const [n] = await t<{ open: number; fresh: number }[]>`
      select count(*) filter (where status = 'pending')::int open, count(*) filter (where created_at > now() - interval '1 hour')::int fresh
      from signup_requests where provider_id = ${p.id} and tenant = ${door.tenant}`;
    if (n!.open >= MAX_OPEN || n!.fresh >= MAX_NEW_PER_HOUR) return "requests_full";
    const id = newId("sr");
    await t`insert into signup_requests (id, provider_id, issuer, subject, tenant, email, name) values (${id}, ${p.id}, ${p.issuer}, ${a.subject}, ${door.tenant}, ${door.email}, ${name})`;
    await emit(t, { kind: "signup.requested", payload: { request_id: id, provider: p.id } });
    return "requested";
  });
}

interface Row {
  id: string; provider_id: string; issuer: string; subject: string; tenant: string; email: string; name: string;
  status: "pending" | "approved" | "denied"; attempts: number; created_at: Date; last_attempt_at: Date; decided_by: string | null; decided_at: Date | null;
  /** Whose the account is, or was, if it was ever linked. */
  linked_to: string | null;
}
const rowsOf = (q: Sql | Tx) => q`
  select r.*, (select i.member_id from member_identities i where i.provider_id = r.provider_id and i.subject = r.subject) linked_to from signup_requests r`;
/** The tenant's entry in the configuration, or null when it is gone. */
const tenantOf = (snap: Snapshot, r: Pick<Row, "provider_id" | "issuer" | "tenant">) => {
  const p = snap.sso.get(r.provider_id), t = p?.issuer === r.issuer ? p.tenants.get(r.tenant) : undefined;
  return p && t ? { p, admission: t.admission, teams: t.teams } : null;
};

/**
 * Why request `r` is nobody's to answer under `snap`, or null: its account was linked, its address is on a member's file, who is
 * let in as themself, or its tenant's admission is none of `modes`. The one rule for what is offered, approved, denied and reopened.
 */
function unanswerable(snap: Snapshot, r: Row, modes: readonly Admission[]): Problem | null {
  const handle = (id: string) => snap.members.get(id)?.handle;
  if (r.linked_to) {
    const h = handle(r.linked_to);
    return conflict("request_answered", `This account was linked ${h ? `to @${h}` : "to a member who is gone"} already`, { hint: h ? `If they cannot sign in with it, send them a login link: mue ticket login ${h}.` : "Invite them instead: mue invite <handle>." });
  }
  for (const m of snap.members.values()) {
    if (!m.emails?.includes(r.email)) continue;
    return conflict("address_on_file", `${r.email} is on @${m.handle}'s file: they sign in as that member`, { hint: `Tell them to sign in again. If another account used the address before, that is refused: unlink that account if @${m.handle} still has it, and send them a login link (mue ticket login ${m.handle}). If @${m.handle} is suspended, restore them first: mue suspend ${m.handle} --undo.` });
  }
  if (!modes.includes(tenantOf(snap, r)?.admission ?? "invite_only")) return conflict("not_asking", `${r.tenant} takes no requests to join any more`, { hint: "Invite them instead: mue invite <handle>." });
  return null;
}
const ASKS: readonly Admission[] = ["domain_approve"];

/**
 * Whether `actor` answers requests to join: an administrator in their own session, as for whatever else signs somebody in
 * (ADR 0013). They see the addresses too, which only administrators may.
 */
const decides = adminInOwnSession;
function mustDecide(snap: Snapshot, actor: Actor): void {
  if (!decides(snap, actor)) throw refuse(snap, actor, "admins decide who joins, from their own session");
}

const view = (snap: Snapshot, r: Row) => {
  const p = snap.sso.get(r.provider_id);
  return {
    id: r.id, status: r.status, name: r.name, email: r.email, tenant: r.tenant, provider: r.provider_id, title: p ? providerTitle(p) : r.provider_id,
    attempts: r.attempts, created_at: r.created_at, last_attempt_at: r.last_attempt_at,
    decided_by: r.decided_by && (snap.members.get(r.decided_by)?.handle ?? r.decided_by), decided_at: r.decided_at,
    // As approving it now would have them, unless told otherwise.
    handle: joinHandle(r.email, snap.byHandle), teams: tenantOf(snap, r)?.teams ?? [],
  };
};
export type SignupView = ReturnType<typeof view>;

async function openRows(q: Sql, snap: Snapshot, actor: Actor): Promise<Row[]> {
  if (!decides(snap, actor)) return [];
  return (await q<Row[]>`${rowsOf(q)} where status = 'pending' order by created_at, id`).filter((r) => !unanswerable(snap, r, ASKS));
}
/** The requests waiting on `actor`, for Needs me: none for whoever does not answer them. */
export const openSignups = async (q: Sql, snap: Snapshot, actor: Actor): Promise<SignupView[]> => (await openRows(q, snap, actor)).map((r) => view(snap, r));
export const openSignupCount = async (q: Sql, snap: Snapshot, actor: Actor): Promise<number> => (await openRows(q, snap, actor)).length;

/** Every open request, oldest first, and the newest 200 denied ones, which an administrator can reopen. */
export async function listSignups(ctx: Ctx, actor: Actor): Promise<SignupView[]> {
  const snap = await active(ctx);
  mustDecide(snap, actor);
  const denied = await ctx.sql<Row[]>`${rowsOf(ctx.sql)} where status = 'denied' order by decided_at desc, id limit 200`;
  return [...await openSignups(ctx.sql, snap, actor), ...denied.map((r) => view(snap, r))];
}

const byId = async (q: Sql | Tx, id: string, lock = false): Promise<Row> => {
  const [r] = await q<Row[]>`${rowsOf(q)} where id = ${id} ${lock ? q`for update` : q``}`;
  if (!r) throw notFound("request to join");
  return r;
};
function mustBe(snap: Snapshot, r: Row, status: "pending" | "denied"): void {
  if (r.status === status) return;
  const by = r.decided_by ? ` by @${snap.members.get(r.decided_by)?.handle ?? r.decided_by}` : "";
  throw conflict("request_answered", r.status === "pending" ? "This request is open" : `This request was ${r.status} already${by}`, r.status === "denied" ? { hint: "Reopen it first: mue signup-reopen <id>." } : undefined);
}

/**
 * Let somebody who asked in, as a member, in `teams` (their tenant's when not given): the administrator's own configuration
 * change, as an invite is, with their account linked in the same transaction. They sign in with it from then on.
 */
export async function approveSignup(ctx: Ctx, actor: Actor, id: string, input: { teams?: string[] }): Promise<{ id: string; member_id: string; handle: string; teams: string[]; rev: string }> {
  for (let tries = 1; ; tries++) {
    const snap = await active(ctx);
    mustDecide(snap, actor);
    const r = await byId(ctx.sql, id);
    /** The tenant's entry, if this request can be approved under `at`. */
    const open = (at: Snapshot, row: Row) => {
      mustBe(at, row, "pending");
      const why = unanswerable(at, row, ASKS);
      if (why) throw why;
      return tenantOf(at, row)!;
    };
    const teams = [...new Set(input.teams ?? open(snap, r).teams)];
    for (const team of teams) if (!snap.teams.has(team)) throw invalid("unknown_team", `no team '${team}'`);
    const memberId = newId("mb"), handle = joinHandle(r.email, snap.byHandle), path = memberPath(handle);
    let draft: string | null = null;
    try {
      const d = await createDraft(ctx, actor, { [path]: memberFile(memberId, r.name || handle, teams) }, `Let @${handle} join`, { [path]: "absent" });
      draft = d.id;
      const { rev } = await mergeDraft(ctx, actor, d.id, d.version, d.diff_hash, async (t, cur) => {
        mustDecide(cur, actor);
        const now = await byId(t, id, true);
        await addLinked(t, open(cur, now).p, now, memberId, "domain_approve", actor.memberId);
      });
      return { id, member_id: memberId, handle, teams, rev };
    } catch (e) {
      if (draft) await closeDraft(ctx, actor, draft).catch(() => {});
      // The configuration moved meanwhile, or somebody took the handle: look again.
      if (!(e instanceof Problem) || !["config_moved", "path_exists"].includes(e.code) || tries >= 5) throw e;
    }
  }
}

async function decide(ctx: Ctx, actor: Actor, id: string, from: "pending" | "denied", modes: readonly Admission[], change: (t: Tx) => Promise<unknown>, kind: string): Promise<{ id: string; admission: Admission | null }> {
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    mustDecide(snap, actor);
    const r = await byId(t, id, true);
    mustBe(snap, r, from);
    const why = unanswerable(snap, r, modes);
    if (why) throw why;
    await change(t);
    await emit(t, { kind, actor_id: actor.memberId, payload: { request_id: id } });
    return { id, admission: tenantOf(snap, r)?.admission ?? null };
  });
}
/** Turn a request down: asking again changes nothing, and `domain_auto` does not let them in either, until it is reopened. */
export const denySignup = (ctx: Ctx, actor: Actor, id: string) =>
  decide(ctx, actor, id, "pending", ["invite_only", "domain_approve", "domain_auto"], (t) => t`update signup_requests set status = 'denied', decided_by = ${actor.memberId}, decided_at = now() where id = ${id}`, "signup.denied");
/** Take a denial back: the request is open again, or, where `admission` is `domain_auto` by now, its person joins at their next sign-in. */
export const reopenSignup = (ctx: Ctx, actor: Actor, id: string) =>
  decide(ctx, actor, id, "denied", ["domain_approve", "domain_auto"], (t) => t`update signup_requests set status = 'pending', decided_by = null, decided_at = null where id = ${id}`, "signup.reopened");
