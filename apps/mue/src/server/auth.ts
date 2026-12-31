// Sessions and enrolment tickets. Tokens are random; only hashes are stored.
// Every request carries a session, claim or host token; loopback is never trusted (invariant 18).
import type { Actor, SignIn } from "../domain/access.ts";
import { adminActor, isOwner, isWorkerClass, ownAgentPerson, ownerActor, ownSession, refuse } from "../domain/access.ts";
import { newId, randomToken, readableCode, sha256 } from "../domain/ids.ts";
import { forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import { active, stillActs, stillEnabled } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { closeHostingAsk } from "./hosting.ts";
import { actInWake, leadAdmits, type LeadTrust } from "./leadlane.ts";
import { slidingWindow } from "./ratelimit.ts";
import { checkAccount, type CheckedAccount } from "./sso-check.ts";

export type SessionKind = "browser" | "cli" | "host" | "claim";
export type TicketPurpose = "login" | "cli-login" | "host" | "setup" | "invite";

const LIFETIME: Record<SessionKind, string> = {
  browser: "30 days",
  cli: "90 days",
  host: "365 days",
  claim: "7 days",
};
const TICKET_LIFETIME: Record<TicketPurpose, string> = {
  login: "15 minutes",
  "cli-login": "15 minutes",
  host: "24 hours",
  setup: "1 hour",
  invite: "7 days",
};

export interface AuthedSession {
  sessionId: string;
  kind: SessionKind;
  actor: Actor;
  /** A host session's wrapper (ADR 0014): its own `hosts` row, which may be one of several of its agent's. */
  hostId?: string;
  /** The wake this session is the pass of (`claims.redeem`, ADR 0028): it acts in no other. */
  pass?: string;
  /** Set when a sliding session was just extended: the browser cookie should be refreshed. */
  extended?: boolean;
}

/** People's sessions slide: each use (at most once a day) moves expiry to a full lifetime from now. */
const SLIDING: readonly SessionKind[] = ["browser", "cli"];
export const BROWSER_SECONDS = 30 * 86400;
/** From now: a session's full lifetime. One a sign-in provider began lasts 30 days unused, a terminal's too (ADR 0030). */
const lifetime = (kind: SessionKind, identity: string | null | undefined) => (identity ? LIFETIME.browser : LIFETIME[kind]);

export async function authenticate(ctx: Ctx, token: string | null | undefined): Promise<AuthedSession> {
  if (!token) throw new Problem(401, "unauthenticated", "Sign in first", { try: "mue login --server <url>" });
  const [s] = await ctx.sql<({ id: string; member_id: string; kind: SessionKind; claim_id: string | null; device: string | null; host_id: string | null; disabled_at: Date | null; reauth_at: Date | null; identity_id: string | null; signed_in_at: Date | null } & Omit<CheckedAccount, "id">)[]>`
    select s.id, s.member_id, s.kind, s.claim_id, s.device, s.host_id, m.disabled_at, s.reauth_at, s.identity_id, s.signed_in_at, i.provider_id, i.refresh_token_enc, i.refresh_client_id, i.refresh_checked_at, i.refresh_error_at, i.refresh_failing_since
    from sessions s join members m on m.id = s.member_id left join member_identities i on i.id = s.identity_id
    where s.token_hash = ${sha256(token)} and s.revoked_at is null and s.expires_at > now() and (s.reauth_at is null or s.reauth_at > now())`;
  if (!s || s.disabled_at) {
    // An ended claim's token says "stop", never "log in again" (an agent must not restore authority); so does a wake's pass.
    const [ended] = await ctx.sql`select 1 from sessions where token_hash = ${sha256(token)} and (kind = 'claim' or device = ${PASS_DEVICE})`;
    if (ended) throw new Problem(409, "claim_superseded", "This claim has ended; stop working on it", { try: "stop" });
    throw new Problem(401, "unauthenticated", "Session expired or revoked", { try: "mue login --server <url>" });
  }
  // Its provider is asked whether the account still exists, when that is due: if not, this session has just ended.
  if (s.identity_id && (await checkAccount(ctx, { ...s, id: s.identity_id })) && !(await ctx.sql`select 1 from sessions where id = ${s.id} and revoked_at is null`).length) {
    throw new Problem(401, "unauthenticated", "Session expired or revoked", { try: "mue login --server <url>" });
  }
  const actor: Actor = { memberId: s.member_id, sessionKind: s.kind };
  if (s.identity_id) actor.signIn = { identity: s.identity_id, until: s.reauth_at, at: s.signed_in_at, session: s.id };
  // The session its leads act with is capped unless a request names an admitted wake in a restricted channel (`capped`).
  if (s.kind === "cli" && s.device === LEAD_DEVICE) actor.leadSession = true;
  // Also a work claim's token, on a computer we do not control, stops an hour after the claim's lease lapsed.
  if (s.device === PASS_DEVICE && s.kind === "claim" && !(await ctx.sql`select 1 from claims where id = ${s.claim_id} and status <> 'ended' and lease_until > now() - interval '1 hour'`).length) {
    throw new Problem(409, "claim_superseded", "This claim has ended; stop working on it", { try: "stop" });
  }
  if (s.device === PASS_DEVICE && s.kind !== "claim") {
    // A wake's pass (ADR 0028): the agent's lead session, for that wake alone, until an hour after its lease lapsed.
    const [c] = await ctx.sql`select 1 from claims where id = ${s.claim_id} and kind = 'lead' and status <> 'ended' and lease_until > now() - interval '1 hour'`;
    if (!c) throw new Problem(409, "claim_superseded", "This lead wake has ended; stop working on it", { try: "stop" });
    actor.leadSession = true;
    await actInWake(ctx, actor, s.claim_id!);
  } else if (s.claim_id) {
    const [c] = await ctx.sql<{ status: string; scope: { verbs: string[]; threads: string[] } | null; trust: string; channel_id: string; kind: string; member_id: string; thread_id: string; lead_trust: LeadTrust | null }[]>`
      select c.status, c.scope, t.trust, t.channel_id, c.kind, c.member_id, c.thread_id, c.lead_trust from claims c join threads t on t.id = c.thread_id where c.id = ${s.claim_id}`;
    if (!c || c.status === "ended") throw new Problem(409, "claim_superseded", "This claim has ended", { try: "stop" });
    // A lead's wake acts only while the one lead predicate admits it (ADR 0009), not until its next heartbeat:
    // an owner or admin agent's lead token holds its rights only while it leads from a restricted channel.
    if (c.kind === "lead" && !(await tx(ctx.sql, async (t) => leadAdmits(t, await active(ctx, t), c)))) {
      throw new Problem(409, "claim_superseded", "This lead wake is no longer admitted; stop working on it", { try: "stop" });
    }
    actor.claimId = s.claim_id;
    // Its role counts only while this channel is restricted, judged by each check's snapshot (`capped`, ADR 0013).
    actor.claimChannel = c.channel_id;
    if (c.scope) actor.scope = c.scope;
    if (c.trust === "untrusted") actor.untrusted = true;
  }
  void ctx.sql`update sessions set last_seen_at = now() where id = ${s.id} and (last_seen_at is null or last_seen_at < now() - interval '1 minute')`.catch(() => {});
  let extended = false;
  if (SLIDING.includes(s.kind) && s.device !== PASS_DEVICE) {
    const full = lifetime(s.kind, s.identity_id);
    const r = await ctx.sql`update sessions set expires_at = now() + ${full}::interval
                            where id = ${s.id} and expires_at < now() + ${full}::interval - interval '1 day' returning 1`;
    extended = r.length > 0;
  }
  return { sessionId: s.id, kind: s.kind, actor, ...(s.device === PASS_DEVICE ? { pass: s.claim_id! } : {}), ...(s.kind === "host" ? { hostId: s.host_id ?? s.member_id } : {}), ...(extended ? { extended } : {}) };
}

export async function createSession(ctx: Ctx, memberId: string, kind: SessionKind, device: string | null = null, q: Sql | Tx = ctx.sql): Promise<string> {
  const token = randomToken();
  await q`insert into sessions (id, member_id, kind, token_hash, device, expires_at)
                values (${newId("ss")}, ${memberId}, ${kind}, ${sha256(token)}, ${device}, now() + ${LIFETIME[kind]}::interval)`;
  return token;
}

export async function issueTicket(ctx: Ctx, purpose: TicketPurpose, memberId: string | null, createdBy: string | null, lifetime?: string, q: Sql | Tx = ctx.sql, signIn?: SignIn): Promise<string> {
  const token = randomToken(24);
  await q`insert into enrolment_tickets (id, token_hash, purpose, member_id, created_by, expires_at, reauth_at, identity_id, signed_in_at)
                values (${newId("et")}, ${sha256(token)}, ${purpose}, ${memberId}, ${createdBy}, now() + ${lifetime ?? TICKET_LIFETIME[purpose]}::interval, ${signIn?.until ?? null}, ${signIn?.identity ?? null}, ${signIn?.at ?? null})`;
  return token;
}

/**
 * What `actor` hands on to a session they make for themself: their provider sign-in's account, time and end (ADR 0030), or nothing
 * when they signed in otherwise. In `t`, under their member lock (`stillEnabled`): refused once their own session ended, since what
 * ended it (an unlink, or the provider refusing the account) ends the sessions and tickets it finds and would miss this one.
 */
async function handedOn(t: Tx, actor: Actor): Promise<SignIn | undefined> {
  if (!actor.signIn) return undefined;
  const [live] = await t`select 1 from sessions where id = ${actor.signIn.session} and revoked_at is null`;
  if (!live) throw new Problem(401, "unauthenticated", "Session expired or revoked", { try: "mue login --server <url>" });
  return actor.signIn;
}

/** How long a `mue login` code works: long enough to carry it from a phone to a terminal. */
const CODE_MINUTES = 10;
/** What a terminal's `mue login` puts in its link: the SHA-256, in hex, of the verifier it keeps. */
const CHALLENGE = /^[0-9a-f]{64}$/;
/** A code as typed or pasted: letters and digits alone, in upper case. */
const plainCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** A code is stored with its terminal's challenge, so the same letters for two terminals are two tickets. */
const codeToken = (challenge: string, code: string) => `${challenge}.${plainCode(code)}`;

/**
 * A person signs a terminal in (`mue login`, ADR 0030): in their own browser session only (never the CLI, which may be an
 * agent's hands, a claim, a lead or a chat), they get a short code to give it, on that computer or another. The code works
 * once, and only with the verifier the terminal kept, so whoever reads the link or the code alone gets nothing.
 */
export async function issueLoginCode(ctx: Ctx, actor: Actor, challenge: string): Promise<{ code: string; expires_in: string }> {
  const snap = await active(ctx);
  if (actor.sessionKind !== "browser" || !ownSession(actor) || snap.members.get(actor.memberId)?.kind !== "human") throw refuse(snap, actor, "a person signs a terminal in from their own signed-in browser");
  if (!CHALLENGE.test(challenge)) throw invalid("bad_challenge", "this link is not complete: open the whole link mue login printed");
  const code = readableCode(8);
  await tx(ctx.sql, async (t) => {
    await stillEnabled(t, actor.memberId);
    const signIn = await handedOn(t, actor);
    await t`insert into enrolment_tickets (id, token_hash, purpose, member_id, created_by, expires_at, reauth_at, identity_id, signed_in_at, challenge)
            values (${newId("et")}, ${sha256(codeToken(challenge, code))}, 'cli-login', ${actor.memberId}, ${actor.memberId}, now() + ${`${CODE_MINUTES} minutes`}::interval, ${signIn?.until ?? null}, ${signIn?.identity ?? null}, ${signIn?.at ?? null}, ${challenge})`;
  });
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expires_in: `${CODE_MINUTES} minutes` };
}

/** Wrong or right, the codes one client may try a minute, in memory. */
export const CODES_PER_MINUTE = 30;
const codeTries = slidingWindow(60_000);

/** The terminal trades the code its person brought back, with the verifier it kept, for its session. */
export async function redeemCode(ctx: Ctx, code: string, verifier: string, device: string | null, client: string): Promise<{ token: string; member_id: string }> {
  if (codeTries.count(client) >= CODES_PER_MINUTE) throw new Problem(429, "rate_limited", `more than ${CODES_PER_MINUTE} codes a minute from here; wait a minute`);
  codeTries.record(client);
  const challenge = sha256(verifier);
  return redeem(ctx, codeToken(challenge, code), ["cli-login"], "cli", device, challenge);
}

/** An admin issues a login/cli/host ticket for a member (agents included), lasting `lifetime` (the purpose's by default). */
export async function issueTicketAs(ctx: Ctx, actor: Actor, purpose: TicketPurpose, handle: string, lifetime?: string): Promise<{ ticket: string; member_id: string; expires_in: string }> {
  const snap = await active(ctx);
  const id = snap.byHandle.get(handle);
  if (!id) throw notFound("member");
  // A host ticket enrols a wrapper for an agent member (ADR 0002).
  if (purpose === "host" && snap.members.get(id)?.kind !== "agent") throw invalid("not_an_agent", `@${handle} is not an agent: host tickets enrol an agent's wrapper`);
  // A ticket mints a lasting session that outlives a claim or wake and is never capped (ADR 0013): tickets come only
  // from a member's own session (`ownSession`), never a claim, lead session or connector, for its own member or anyone.
  if (!ownSession(actor)) throw forbidden("tickets are issued from a member's own session, never from a claim or a lead session");
  // Members may issue their own CLI login (to log in another device).
  if (!adminActor(snap, actor) && !(purpose === "cli-login" && id === actor.memberId)) throw refuse(snap, actor, "tickets are issued by admins");
  // Owners' credentials are owner business.
  if (isOwner(snap, id) && id !== actor.memberId && !ownerActor(snap, actor)) throw refuse(snap, actor, "only owners issue tickets for owners");
  const ticket = await tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    await stillEnabled(t, actor.memberId);
    // For themself, it is their own sign-in going on; anyone else's session is theirs.
    return issueTicket(ctx, purpose, id, actor.memberId, lifetime, t, id === actor.memberId ? await handedOn(t, actor) : undefined);
  });
  return { ticket, member_id: id, expires_in: lifetime ?? TICKET_LIFETIME[purpose] };
}

interface Ticket { id: string; purpose: TicketPurpose; member_id: string | null; created_by: string | null; reauth_at: Date | null; identity_id: string | null; signed_in_at: Date | null }

/** Use a ticket up, in `t`, under its member's lock. `challenge` is the terminal's, for a `mue login` code: a ticket that has one is refused without it. */
export async function burnTicket(t: Tx, token: string, purposes: TicketPurpose[], challenge: string | null = null): Promise<Ticket & { member_id: string }> {
  const [tk] = await t<Ticket[]>`
    update enrolment_tickets set used_at = now()
    where token_hash = ${sha256(token)} and used_at is null and expires_at > now() and (reauth_at is null or reauth_at > now())
      and purpose = any(${purposes}) and challenge is not distinct from ${challenge}
    returning id, purpose, member_id, created_by, reauth_at, identity_id, signed_in_at`;
  if (!tk || !tk.member_id) throw new Problem(401, "ticket_invalid", challenge === null ? "This link was used, expired or is not for this purpose" : "This code is wrong, was used, expired or is another terminal's");
  return { ...tk, member_id: tk.member_id };
}

/** Whose ticket this is, unlocked: only to find which member to lock. */
export async function ticketMember(t: Tx, token: string): Promise<string | null> {
  const [found] = await t<{ member_id: string | null }[]>`select member_id from enrolment_tickets where token_hash = ${sha256(token)}`;
  return found?.member_id ?? null;
}

/** Burn a ticket and mint the session it registers. One transaction; a ticket is single-use. */
export async function redeem(ctx: Ctx, token: string, purposes: TicketPurpose[], kind: SessionKind, device: string | null, challenge: string | null = null): Promise<{ token: string; member_id: string }> {
  return tx(ctx.sql, async (t) => {
    // The ticket is judged under the member's lock.
    const member = await ticketMember(t, token);
    if (member) await stillEnabled(t, member);
    const tk = await burnTicket(t, token, purposes, challenge);
    const session = await mintSession(ctx, t, { memberId: tk.member_id, kind, device, purpose: tk.purpose, ...(tk.identity_id ? { signIn: { identity: tk.identity_id, until: tk.reauth_at, at: tk.signed_in_at } } : {}) });
    return { token: session, member_id: tk.member_id };
  });
}

/** A session for `memberId`, in `t`, for what let it be made (`purpose`): a ticket, a machine's approved request (`connect`), or a sign-in provider (`sso`, ADR 0030). */
export async function mintSession(ctx: Ctx, t: Tx, s: { memberId: string; kind: SessionKind; device: string | null; purpose: TicketPurpose | "connect" | "sso"; signIn?: SignIn }): Promise<string> {
  const token = randomToken();
  // A host session enrols its agent's permanent wrapper, whose id is the agent's (ADR 0002, 0014).
  const hostId = s.kind === "host" ? s.memberId : null;
  if (hostId) await t`insert into hosts (id, member_id) values (${hostId}, ${s.memberId}) on conflict (id) do nothing`;
  // A person's own agent (ADR 0027) runs on one machine: the one it moves to signs the last one out, its leads' session too,
  // and settles their request for the cloud.
  if (hostId && ownAgentPerson(await active(ctx, t), hostId) !== null) {
    await closeHostingAsk(t, hostId);
    await t`update sessions set revoked_at = now() where member_id = ${hostId} and (kind = 'host' or device = ${LEAD_DEVICE}) and revoked_at is null`;
  }
  await t`insert into sessions (id, member_id, kind, token_hash, device, expires_at, host_id, reauth_at, identity_id, signed_in_at)
          values (${newId("ss")}, ${s.memberId}, ${s.kind}, ${sha256(token)}, ${s.device}, now() + ${lifetime(s.kind, s.signIn?.identity)}::interval, ${hostId}, ${s.signIn?.until ?? null}, ${s.signIn?.identity ?? null}, ${s.signIn?.at ?? null})`;
  await emit(t, { kind: "session.created", actor_id: s.memberId, payload: { kind: s.kind, purpose: s.purpose } });
  return token;
}

export async function revokeSession(ctx: Ctx, sessionId: string): Promise<void> {
  await ctx.sql`update sessions set revoked_at = now() where id = ${sessionId}`;
}

/** The device name of what `claims.redeem` hands out (ADR 0028), and goes with its claim: a wake's pass, a session of its agent's that names the wake, or a work claim's token. */
export const PASS_DEVICE = "runner:wake";

/** The device name of the CLI session an agent's wrapper holds for its leads. */
export const LEAD_DEVICE = "wrapper:leads";

/**
 * A CLI session for this wrapper's agent, which its project leads act with. It holds the agent's rights, as
 * `mue login` would give it, for as long as the agent is enabled. One at a time: a new one revokes the previous, so a restarted wrapper never leaves one behind.
 *
 * Only an agent that leads a live project gets one; any other is refused (`not_a_lead`) and loses the
 * one it held at that call. A session it already holds stays valid until its next `host.agent_session` call (a wrapper
 * start or a lead launch), as ADR 0009 says. Issue is serialised
 * per agent (its member row, locked), so two concurrent requests leave one live session, the later one's. `keep`, the
 * SHA-256 of the session the wrapper holds, keeps it while it is live (null is returned): a lead launch checks it so,
 * and gets a new one in place of one revoked or expired.
 */
export async function agentSession(ctx: Ctx, agentId: string, keep: string | null = null): Promise<string | null> {
  return tx(ctx.sql, async (t) => {
    const [m] = await t<{ disabled_at: Date | null }[]>`select disabled_at from members where id = ${agentId} for update`;
    if (!m || m.disabled_at) throw forbidden("member disabled");
    // The configuration is read here, once the lock is held: a change that committed while this waited (fleet: added,
    // the agent removed) is judged. No config guard is held while waiting on the member row, so this never waits
    // against an activation that writes that row (a removal); an activation still being applied orders after this one,
    // and a removal's revocation, which waits on this row, revokes what it issued.
    const snap = await active(ctx, t);
    if (snap.members.get(agentId)?.kind !== "agent") throw forbidden("this wrapper's member is not an agent in the configuration");
    const [leads] = await t`select 1 from projects where lead_id = ${agentId} and lead_thread_id is not null and not paused limit 1`;
    // A worker class never leads (ADR 0014), even one a project still names.
    if (!leads || isWorkerClass(snap, agentId)) {
      await t`update sessions set revoked_at = now() where member_id = ${agentId} and kind = 'cli' and device = ${LEAD_DEVICE} and revoked_at is null`;
      return "refused" as const;
    }
    if (keep) {
      const [held] = await t`select 1 from sessions where member_id = ${agentId} and kind = 'cli' and device = ${LEAD_DEVICE} and token_hash = ${keep}
                             and revoked_at is null and expires_at > now()`;
      if (held) return null;
    }
    const token = randomToken();
    await t`update sessions set revoked_at = now() where member_id = ${agentId} and kind = 'cli' and device = ${LEAD_DEVICE} and revoked_at is null`;
    await t`insert into sessions (id, member_id, kind, token_hash, device, expires_at)
            values (${newId("ss")}, ${agentId}, 'cli', ${sha256(token)}, ${LEAD_DEVICE}, now() + ${LIFETIME.cli}::interval)`;
    await emit(t, { kind: "session.created", actor_id: agentId, payload: { kind: "cli", purpose: "leads" } });
    return token;
  }).then((r) => {
    if (r === "refused") throw new Problem(403, "not_a_lead", "This wrapper's agent leads no project, so it gets no session for leads");
    return r;
  });
}
