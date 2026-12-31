// Signing in with a provider (ADR 0030): the trip to it and back, linking an account to a member, and unlinking. An account is
// found by `(provider_id, subject)` alone; an address only ever links one the first time.
import * as oidc from "openid-client";
import { isOwner, ownSession, refuse, type Actor } from "../domain/access.ts";
import { afterSignIn } from "../domain/after-sign-in.ts";
import type { Member, Snapshot } from "../domain/config.ts";
import { normAddress } from "../domain/email.ts";
import { newId, sha256 } from "../domain/ids.ts";
import { notFound, Problem } from "../domain/problem.ts";
import { ownAddress, providerTitle, signInLasts, tenantDoor, type ProviderAccount, type SsoProvider } from "../domain/sso.ts";
import { burnTicket, mintSession, ticketMember } from "./auth.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { managesCredentialsOf } from "./passkeys.ts";
import { slidingWindow } from "./ratelimit.ts";
import { endSignIns, forgetToken, tryStored } from "./sso-check.ts";
import { derivedKey, openText, sealText, serverSecret } from "./secrets.ts";
import { freeAddress, join, requestToJoin, settleRequest } from "./signups.ts";

/** Why a sign-in did not work, as the page people land on says it (`web/sign-in.tsx`). */
export type Refusal =
  | "cancelled" | "expired" | "failed" | "off" | "rate_limited" | "sign_in_first"
  | "not_invited" | "address_used" | "needs_address" | "linked_elsewhere" | "link_invalid" | "suspended"
  // Somebody of a tenant with `domain_approve` asked to join, or may not; or a lot joined at once (`signups.ts`).
  | "requested" | "denied" | "requests_full" | "busy";
export class SignInRefused extends Error {
  constructor(readonly reason: Refusal, readonly linking = false) {
    super(reason);
  }
}

/** The cookie a trip to the provider travels in, back to this browser alone. */
export const FLOW_COOKIE = "mue_sign_in";
export const FLOW_SECONDS = 600;
interface Flow {
  provider: string;
  state: string;
  nonce: string;
  verifier: string;
  expires: number;
  /** Where to go on to after (`afterSignIn`). */
  next: string;
  /** A one-time login link's ticket: what lets an account in that no address does. */
  ticket?: string;
  /** The signed-in member who is linking an account, in the session they have. */
  member?: string;
  /** Sent back once already, for a refresh token. */
  consented?: true;
}
const flowKey = (ctx: Ctx) => derivedKey(ctx, "mue-sso-flow-v1");
const refreshKey = (ctx: Ctx) => derivedKey(ctx, "mue-sso-refresh-v1");

/** The account's refresh token as stored: sealed for this account alone, so one row's never opens as another's. */
export const sealRefresh = (ctx: Ctx, identityId: string, token: string): string => sealText(refreshKey(ctx), token, identityId);
export const openRefresh = (ctx: Ctx, identityId: string, sealed: string): string | null => openText(refreshKey(ctx), sealed, identityId);

/** Where the provider sends people back to: registered there, so built from this server's own address, never a request's. */
export const callbackUrl = (ctx: Ctx, providerId: string): string => `${ctx.publicUrl}/auth/${providerId}/callback`;

const DAY = 86_400_000;
const built = new WeakMap<Ctx, Map<string, { key: string; at: number; config: Promise<oidc.Configuration> }>>();

/**
 * What talks to a provider: the one place a `Configuration` is made. Always strict: by default openid-client takes an ID token
 * unchecked when it came from the token endpoint over TLS; `enableNonRepudiationChecks` has it check every signature. Kept in
 * memory, with the provider's keys, for a day or until its client changes.
 */
export async function providerConfig(ctx: Ctx, p: SsoProvider): Promise<oidc.Configuration> {
  const secret = await serverSecret(ctx, p.client_secret);
  if (!secret) throw new Error(`secret '${p.client_secret}' has no value`);
  let all = built.get(ctx);
  if (!all) built.set(ctx, (all = new Map()));
  const key = sha256(JSON.stringify([p.issuer, p.client_id, secret]));
  const have = all.get(p.id);
  if (have?.key === key && Date.now() - have.at < DAY) return have.config;
  const config = oidc.discovery(new URL(p.issuer), p.client_id, secret, undefined, {
    execute: [oidc.enableNonRepudiationChecks], timeout: 10, ...(ctx.ssoFetch ? { [oidc.customFetch]: ctx.ssoFetch as oidc.CustomFetch } : {}),
  });
  const entry = { key, at: Date.now(), config };
  all.set(p.id, entry);
  // A provider that did not answer is asked again next time.
  config.catch(() => { if (all.get(p.id) === entry) all.delete(p.id); });
  return config;
}

/** Trips to a provider, there or back, one client may make a minute, in memory. */
export const TRIPS_PER_MINUTE = 60;
const trips = slidingWindow(60_000);
function limit(client: string): void {
  if (trips.count(client) >= TRIPS_PER_MINUTE) throw new SignInRefused("rate_limited");
  trips.record(client);
}

/** The providers people sign in with here, for the sign-in page: nobody is signed in there yet. */
export async function listProviders(ctx: Ctx): Promise<{ id: string; title: string }[]> {
  return [...(await active(ctx)).sso.values()].map((p) => ({ id: p.id, title: providerTitle(p) }));
}

/** A login link's other form, for each provider: signs in there and links that account. The ticket works once, in either form. */
export async function linkForms(ctx: Ctx, ticket: string): Promise<{ provider: string; title: string; url: string }[]> {
  return (await listProviders(ctx)).map((p) => ({ provider: p.id, title: p.title, url: `${ctx.publicUrl}/auth/${p.id}/start?t=${ticket}` }));
}

/** What an administrator needs to fix a wrong client: codes and an HTTP status alone, never an address, a token or the provider's words. */
export function errorCode(e: unknown): string {
  const x = e as { code?: unknown; error?: unknown; status?: unknown; cause?: { status?: unknown } };
  const code = [x.code, x.error, String(x.status ?? x.cause?.status ?? "")].filter((v) => typeof v === "string" && /^[\w-]{1,60}$/.test(v)).join(" ");
  return code || (e instanceof Error && /^secret '/.test(e.message) ? e.message : "error");
}
const failed = (p: string, e: unknown) => {
  console.error(JSON.stringify({ sign_in: p, failed: errorCode(e) }));
  return new SignInRefused("failed");
};

/** Set off for the provider: where to send the browser, and the cookie that brings the trip back to it. */
async function setOff(ctx: Ctx, p: SsoProvider, trip: Pick<Flow, "next" | "ticket" | "member" | "consented">, o: { choose?: boolean; hint?: string } = {}): Promise<{ url: string; cookie: string }> {
  const flow: Flow = { ...trip, provider: p.id, state: oidc.randomState(), nonce: oidc.randomNonce(), verifier: oidc.randomPKCECodeVerifier(), expires: Date.now() + FLOW_SECONDS * 1000 };
  let url: URL;
  try {
    url = oidc.buildAuthorizationUrl(await providerConfig(ctx, p), {
      redirect_uri: callbackUrl(ctx, p.id), scope: "openid email profile", state: flow.state, nonce: flow.nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(flow.verifier), code_challenge_method: "S256",
      // Google's: a refresh token, which it gives with the first consent, or when asked for consent again.
      access_type: "offline", ...(flow.consented ? { prompt: "consent" } : o.choose ? { prompt: "select_account" } : {}), ...(o.hint ? { login_hint: o.hint } : {}),
    });
  } catch (e) {
    throw failed(p.id, e);
  }
  return { url: url.href, cookie: sealText(flowKey(ctx), JSON.stringify(flow), FLOW_COOKIE) };
}

/** A person asks to sign in with a provider: from the sign-in page, a login link (`ticket`), or signed in, to link an account (`linking`). `choose`: the provider asks which account, as it always does for the other two. */
export async function startSignIn(ctx: Ctx, providerId: string, o: { client: string; next?: string | undefined; ticket?: string | undefined; choose?: boolean; linking: boolean; actor: Actor | null }): Promise<{ url: string; cookie: string }> {
  limit(o.client);
  const snap = await active(ctx);
  const p = snap.sso.get(providerId);
  if (!p) throw new SignInRefused("off");
  if (o.linking && (o.actor?.sessionKind !== "browser" || snap.members.get(o.actor.memberId)?.kind !== "human")) throw new SignInRefused("sign_in_first");
  const next = o.next && URL.canParse(o.next, "http://mue") ? afterSignIn(new URL(o.next, "http://mue")) : "/";
  return setOff(ctx, p, { next, ...(o.linking ? { member: o.actor!.memberId } : o.ticket ? { ticket: o.ticket } : {}) }, { choose: o.linking || !!o.ticket || !!o.choose });
}

export type SignedIn = { kind: "session"; token: string; next: string } | { kind: "linked" } | { kind: "again"; url: string; cookie: string };

/** Back from the provider: `search` is what it sent, `actor` whoever this browser is signed in as. */
export async function finishSignIn(ctx: Ctx, providerId: string, o: { client: string; cookie: string | undefined; search: string; actor: Actor | null; device: string | null }): Promise<SignedIn> {
  const text = o.cookie ? openText(flowKey(ctx), o.cookie, FLOW_COOKIE) : null;
  const flow = text === null ? null : (JSON.parse(text) as Flow);
  // Before anything is asked of the provider: only the browser that set off comes back, once, in time, and as who it was.
  if (!flow || flow.provider !== providerId || flow.expires < Date.now() || new URLSearchParams(o.search).get("state") !== flow.state) throw new SignInRefused("expired");
  try {
    limit(o.client);
    if (flow.member && (o.actor?.sessionKind !== "browser" || o.actor.memberId !== flow.member)) throw new SignInRefused("sign_in_first");
    const p = (await active(ctx)).sso.get(providerId);
    if (!p) throw new SignInRefused("off");
    const { account, refresh } = await answer(ctx, p, flow, o.search);
    const stored = refresh || flow.consented ? null : await tryStored(ctx, p, account.subject);
    const done = await letIn(ctx, p, flow, account, refresh, stored, o.device);
    return done === "again" ? { kind: "again", ...(await setOff(ctx, p, { ...pick(flow), consented: true }, { hint: account.email ?? account.subject })) } : done;
  } catch (e) {
    throw e instanceof SignInRefused ? new SignInRefused(e.reason, !!flow.member) : e;
  }
}
const pick = (f: Flow): Pick<Flow, "next" | "ticket" | "member"> => ({ next: f.next, ...(f.ticket ? { ticket: f.ticket } : {}), ...(f.member ? { member: f.member } : {}) });

/** Trade the provider's code for its answer, every check on: state, nonce, PKCE, issuer, audience, expiry and signature. */
async function answer(ctx: Ctx, p: SsoProvider, flow: Flow, search: string): Promise<{ account: ProviderAccount; refresh: string | null }> {
  try {
    const tokens = await oidc.authorizationCodeGrant(await providerConfig(ctx, p), new URL(callbackUrl(ctx, p.id) + search), {
      expectedState: flow.state, expectedNonce: flow.nonce, pkceCodeVerifier: flow.verifier, idTokenExpected: true,
    });
    const claims = tokens.claims()!;
    const email = claims["email"], tenant = claims["hd"], name = claims["name"];
    return {
      account: { subject: claims.sub, email: typeof email === "string" ? normAddress(email) : null, verified: claims["email_verified"] === true, tenant: typeof tenant === "string" && tenant ? tenant.toLowerCase() : null, name: typeof name === "string" ? name : null },
      refresh: tokens.refresh_token ?? null,
    };
  } catch (e) {
    if (e instanceof oidc.AuthorizationResponseError && e.error === "access_denied") throw new SignInRefused("cancelled");
    throw failed(p.id, e);
  }
}

interface Row { id: string; member_id: string; issuer: string; live: boolean; refresh_token_enc: string | null; matched_email: string | null }
const identityOf = async (t: Tx, p: SsoProvider, subject: string, lock: boolean): Promise<Row | null> => {
  const [r] = await t<Row[]>`
    select id, member_id, issuer, revoked_at is null live, refresh_token_enc, matched_email from member_identities
    where provider_id = ${p.id} and subject = ${subject} ${lock ? t`for update` : t``}`;
  return r ?? null;
};

/** How often a join is tried while other changes to the configuration, others' joins among them, come first. */
const JOIN_TRIES = 20;
/** `admit`, and for an account nobody here knows, what its tenant's admission says: a member made for it, who is then let in, or a request to join. */
async function letIn(ctx: Ctx, p: SsoProvider, flow: Flow, a: ProviderAccount, refresh: string | null, stored: string | null, device: string | null): Promise<Exclude<SignedIn, { kind: "again" }> | "again"> {
  for (let tries = 1; tries <= JOIN_TRIES; tries++) {
    // Read before `admit` looks for whose account it is: a join or request is refused as `moved` when it is no longer the configuration.
    const snap = await active(ctx), now = snap.sso.get(p.id);
    const done = await admit(ctx, p, flow, a, refresh, stored, device);
    if (done !== "unknown") return done;
    const door = tenantDoor(now, a);
    if (!now || !door) throw new SignInRefused("not_invited");
    if (door.mode === "domain_auto" && !refresh && !flow.consented) return "again";
    const r = door.mode === "domain_auto" ? await join(ctx, snap, now, a) : await requestToJoin(ctx, snap, now, a);
    if (r !== "joined" && r !== "moved") throw new SignInRefused(r);
  }
  throw new SignInRefused("busy");
}

/**
 * Let an account in, or link it, or refuse, in one transaction under the shared configuration guard (`checkIssuers`, and who has
 * which address) and its member's lock, which a cut-off, an unlink and another link of theirs wait for. `refresh`: the token
 * it brought. `stored`: the one it had, when the provider just took it (`tryStored`). `again`: it would be let in, but has neither,
 * so nothing was changed and the provider is asked once more. `unknown`: it was never linked, and nothing here says whose it is.
 * One that was, and is not now, does not get in again by itself.
 */
async function admit(ctx: Ctx, p: SsoProvider, flow: Flow, a: ProviderAccount, refresh: string | null, stored: string | null, device: string | null): Promise<Exclude<SignedIn, { kind: "again" }> | "again" | "unknown"> {
  class Again extends Error {}
  try {
    return await tx(ctx.sql, async (t) => {
      const snap = await active(ctx, t, true);
      if (snap.sso.get(p.id)?.issuer !== p.issuer) throw new SignInRefused("off");
      const seen = await identityOf(t, p, a.subject, false);
      const own = ownAddress(a);
      const memberId = flow.member ?? (flow.ticket ? await ticketMember(t, flow.ticket) : seen?.live ? seen.member_id : ([...snap.members.values()].find((m) => own !== null && m.emails?.includes(own))?.id ?? null));
      if (!memberId && !flow.ticket && !seen) return "unknown";
      if (!memberId) throw new SignInRefused(flow.ticket ? "link_invalid" : "not_invited");
      const member = snap.members.get(memberId);
      if (member?.kind !== "human") throw new SignInRefused("not_invited");
      const [m] = await t<{ disabled_at: Date | null }[]>`select disabled_at from members where id = ${memberId} for no key update`;
      if (!m || m.disabled_at) throw new SignInRefused("suspended");
      const row = await identityOf(t, p, a.subject, true);
      // It changed while this waited: whoever set off starts again.
      if (row?.live !== seen?.live || row?.member_id !== seen?.member_id) throw new SignInRefused("expired");
      if (row?.live && (row.member_id !== memberId || row.issuer !== p.issuer)) throw new SignInRefused("linked_elsewhere");
      const ticket = flow.ticket ? await burnTicket(t, flow.ticket, ["login"]).catch((e) => { throw e instanceof Problem ? new SignInRefused("link_invalid") : e; }) : null;

      const id = row?.id ?? newId("mi");
      if (!row?.live) {
        const matched = await linkable(t, p, a, snap.members.values(), member.emails ?? [], memberId, ticket && (ticket.created_by === memberId ? "self" : "other"));
        const via = ticket ? "invite_link" : flow.member ? "self" : "invite_email";
        const by = ticket ? ticket.created_by : flow.member ? memberId : null;
        // A row that was revoked is the same account's, back: whose it is, and by what, is decided anew. The address it used stays used.
        await t`insert into member_identities (id, provider_id, issuer, subject, tenant, member_id, email, matched_email, linked_via, linked_by)
                values (${id}, ${p.id}, ${p.issuer}, ${a.subject}, ${a.tenant}, ${memberId}, ${a.email}, ${matched}, ${via}, ${by})
                on conflict (provider_id, subject) do update set issuer = excluded.issuer, tenant = excluded.tenant, member_id = excluded.member_id, email = excluded.email,
                  matched_email = coalesce(member_identities.matched_email, excluded.matched_email), linked_via = excluded.linked_via, linked_by = excluded.linked_by, created_at = now(), last_sign_in_at = null,
                  ${forgetToken(t)}, refresh_checked_at = null, revoked_at = null, revoke_reason = null`;
        await emit(t, { kind: "identity.linked", actor_id: memberId, payload: { identity_id: id, provider: p.id, member_id: memberId, via } });
        await settleRequest(t, p.id, a.subject, memberId, by);
      } else if (row.matched_email === null && own !== null) {
        // Linked before a link always recorded its address.
        await t`update member_identities set matched_email = ${await freeAddress(t, p.id, a.subject, own)} where id = ${id}`;
      }
      // A stored token the provider did not just take may be refused at the next check, and end this sign-in with it: as good as none.
      const checked = !!refresh || (stored !== null && !!row?.live && row.refresh_token_enc === stored);
      if (!checked && !flow.consented) throw new Again();
      await t`update member_identities set email = ${a.email}, tenant = ${a.tenant}, last_sign_in_at = ${flow.member ? t`last_sign_in_at` : t`now()`} where id = ${id}`;
      if (refresh) await t`update member_identities set refresh_token_enc = ${sealRefresh(ctx, id, refresh)}, refresh_client_id = ${p.client_id}, refresh_checked_at = now(), refresh_error = null, refresh_error_at = null, refresh_failing_since = null where id = ${id}`;
      else if (!checked) await t`update member_identities set ${forgetToken(t)} where id = ${id}`;
      if (flow.member) return { kind: "linked" as const };
      const lasts = signInLasts(p, checked), at = new Date(), until = lasts === null ? null : new Date(at.getTime() + lasts);
      return { kind: "session" as const, next: flow.next, token: await mintSession(ctx, t, { memberId, kind: "browser", device, purpose: "sso", signIn: { identity: id, until, at } }) };
    });
  } catch (e) {
    if (e instanceof Again) return "again";
    // Two first sign-ins of one account, or with one address, at once: one of them linked it.
    if ((e as { code?: string }).code === "23505") throw new SignInRefused("expired");
    throw e;
  }
}

/**
 * Whether this account may be linked to `memberId`, who is locked, and the address it uses up, or null: one in their `emails:`, or
 * its own by the provider, though it is on no file yet, or whoever has it next would get in as them once it is.
 * An address does it alone where the provider answers for it. A login link (`link`: who made it) does it for any account, but a
 * second one, or one by a link its member made for themself, needs its address on the file too, or somebody could keep a way in
 * of their own. Each address links one account of a provider, for good.
 */
async function linkable(t: Tx, p: SsoProvider, a: ProviderAccount, members: Iterable<Member>, emails: readonly string[], memberId: string, link: "self" | "other" | null): Promise<string | null> {
  // Somebody else's address: their account, brought here by a link that is not theirs, stays theirs to link.
  const own = ownAddress(a);
  if (own !== null && [...members].some((m) => m.id !== memberId && m.emails?.includes(own))) throw new SignInRefused("linked_elsewhere");
  const listed = a.email !== null && a.verified && emails.includes(a.email) ? a.email : null;
  if (!link && (listed === null || own === null)) throw new SignInRefused("not_invited");
  const [others] = await t`select 1 from member_identities where member_id = ${memberId} and revoked_at is null and not (provider_id = ${p.id} and subject = ${a.subject}) limit 1`;
  const first = link === "other" && !others;
  if (listed === null && !first) throw new SignInRefused("needs_address");
  const address = listed ?? own, free = address && await freeAddress(t, p.id, a.subject, address);
  if (free === null && !first) throw new SignInRefused("address_used");
  return free;
}

/** A member's linked accounts: your own, or, for an admin, another member's (`handle`), as for passkeys. Never a token. */
export async function listIdentities(ctx: Ctx, actor: Actor, handle?: string) {
  const snap = await active(ctx);
  const memberId = handle ? snap.byHandle.get(handle.replace(/^@/, "")) : actor.memberId;
  if (!memberId) throw notFound("member");
  if (memberId !== actor.memberId && !managesCredentialsOf(snap, actor, memberId)) {
    throw refuse(snap, actor, isOwner(snap, memberId) ? "only owners manage an owner's sign-in accounts" : "admins manage other members' sign-in accounts, from their own session");
  }
  const rows = await ctx.sql<{ id: string; provider_id: string; email: string | null; tenant: string | null; linked_via: string; linked_at: Date; last_sign_in_at: Date | null }[]>`
    select id, provider_id, email, tenant, linked_via, created_at linked_at, last_sign_in_at from member_identities where member_id = ${memberId} and revoked_at is null order by created_at, id`;
  return rows.map(({ provider_id, ...r }) => ({ ...r, provider: provider_id, title: titleOf(snap, provider_id) }));
}
const titleOf = (snap: Snapshot, id: string) => { const p = snap.sso.get(id); return p ? providerTitle(p) : id; };

/**
 * Unlink an account: your own, or, for an admin, another member's; one you may not is not found. The sessions it began end
 * with it, terminals signed in from them too, and its refresh token is gone. The address it used stays used.
 */
export async function unlinkIdentity(ctx: Ctx, actor: Actor, id: string): Promise<{ id: string; sessions: number }> {
  const snap = await active(ctx);
  const [i] = await ctx.sql<{ member_id: string }[]>`select member_id from member_identities where id = ${id} and revoked_at is null`;
  if (!i || (i.member_id === actor.memberId ? !ownSession(actor) : !managesCredentialsOf(snap, actor, i.member_id))) throw notFound("sign-in account");
  return tx(ctx.sql, async (t) => {
    // What is in flight with it (a sign-in, a ticket used or made) committed before, and is ended here, or waits and is refused.
    await t`select 1 from members where id = ${i.member_id} for no key update`;
    const r = await t`update member_identities set revoked_at = now(), revoke_reason = 'unlinked', refresh_token_enc = null where id = ${id} and member_id = ${i.member_id} and revoked_at is null returning 1`;
    if (!r.length) throw notFound("sign-in account");
    const sessions = await endSignIns(t, id);
    await emit(t, { kind: "identity.unlinked", actor_id: actor.memberId, payload: { identity_id: id, member_id: i.member_id } });
    return { id, sessions };
  });
}
