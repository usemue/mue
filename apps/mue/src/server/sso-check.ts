// Whether the account behind a provider sign-in still exists (ADR 0030): its refresh token is tried every
// `refresh_check_interval`, before a session of its is let in, and by a sweep for what asks nothing of the server itself.
import * as oidc from "openid-client";
import type { Snapshot } from "../domain/config.ts";
import { checkDue, LAST_RETRY_MS, providerTitle, type LastCheck, type SsoProvider } from "../domain/sso.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { errorCode, openRefresh, providerConfig, sealRefresh } from "./sso.ts";

/** A linked account, as a check reads it. */
export interface CheckedAccount extends LastCheck { id: string; member_id: string; provider_id: string; refresh_token_enc: string | null; refresh_client_id: string | null }

/** A refresh token works only for the client it was given to: once the provider's is replaced, nothing can check it. One stored before Mue kept its client counts as the current one's. */
const ofClient = (p: SsoProvider, a: Pick<CheckedAccount, "refresh_client_id">) => a.refresh_client_id === null || a.refresh_client_id === p.client_id;

/** The columns of an account whose token is gone, for an update's `set`. */
export const forgetToken = (q: Sql | Tx) => q`refresh_token_enc = null, refresh_client_id = null, refresh_error = null, refresh_error_at = null, refresh_failing_since = null`;

/** The tries under way, by account. Each gives the token as stored, when the provider just took it, or null. */
const running = new WeakMap<Ctx, Map<string, Promise<string | null>>>();
/** The longest a request or a sign-in waits for the provider: past it, it goes on, and the answer still ends the session when it comes. */
const WAIT_MS = 3_000;

/** Tries further apart than this do not fail in a row: nothing tried in between, as the account was idle or the server down. */
const IN_A_ROW = `${2 * LAST_RETRY_MS} milliseconds`;

function runningIn(ctx: Ctx): Map<string, Promise<string | null>> {
  let all = running.get(ctx);
  if (!all) running.set(ctx, (all = new Map()));
  return all;
}

/** The try under way for this account, or a new one, of a token last taken at least `everyMs` ago. */
function tryOnce(ctx: Ctx, p: SsoProvider, a: { id: string; member_id: string; refresh_token_enc: string }, everyMs: number): Promise<string | null> {
  const all = runningIn(ctx);
  let check = all.get(a.id);
  if (!check) {
    check = tryToken(ctx, p, a.id, a.member_id, a.refresh_token_enc, everyMs)
      .catch((e) => { console.error("sign-in check", e instanceof Error ? e.message : e); return null; }).finally(() => all.delete(a.id));
    all.set(a.id, check);
  }
  return check;
}
const inTime = (check: Promise<string | null>) => Promise.race([check, Bun.sleep(WAIT_MS).then(() => null)]);

/** Check this account when it is due. One check at a time for each, however many ask. True once one ran: what was read before it may not hold. */
export async function checkAccount(ctx: Ctx, a: CheckedAccount): Promise<boolean> {
  let check = runningIn(ctx).get(a.id);
  if (!check) {
    if (!a.refresh_token_enc) return false;
    const p = (await active(ctx)).sso.get(a.provider_id);
    if (!p || !ofClient(p, a) || !checkDue(a.id, a, p.refreshCheckMs, Date.now())) return false;
    check = tryOnce(ctx, p, { ...a, refresh_token_enc: a.refresh_token_enc }, p.refreshCheckMs);
  }
  await inTime(check);
  return true;
}

/**
 * For a sign-in that brought no refresh token: try the account's stored one now, due or not. The token as stored if the provider
 * just took it, or null: there is none, it was refused, or no answer came in time or to a try in the last 30 seconds. Never in
 * the sign-in's transaction, whose member lock a refusal needs too.
 */
export async function tryStored(ctx: Ctx, p: SsoProvider, subject: string): Promise<string | null> {
  const [a] = await ctx.sql<{ id: string; member_id: string; refresh_token_enc: string; refresh_client_id: string | null }[]>`
    select id, member_id, refresh_token_enc, refresh_client_id from member_identities
    where provider_id = ${p.id} and subject = ${subject} and revoked_at is null and refresh_token_enc is not null`;
  return a && ofClient(p, a) ? inTime(tryOnce(ctx, p, a, 0)) : null;
}

/**
 * Try the account's refresh token. Every write names the token it is about: a sign-in that stored a new one meanwhile, a
 * cut-off or an unlink is never undone, and an old token refused ends no new session: one that brought no token of its own is
 * let in with the stored one only once the provider has just taken it (`tryStored`), and otherwise replaces or clears it.
 */
async function tryToken(ctx: Ctx, p: SsoProvider, id: string, memberId: string, sealed: string, everyMs: number): Promise<string | null> {
  // Written before the provider is asked: another server leaves it to this one, and a try that never gets its answer is a failed one.
  const begun = await ctx.sql`
    update member_identities set refresh_error = coalesce(refresh_error, 'no_answer'), refresh_error_at = now(),
      refresh_failing_since = case when refresh_error_at > now() - ${IN_A_ROW}::interval then coalesce(refresh_failing_since, now()) else now() end
    where id = ${id} and refresh_token_enc = ${sealed} and (refresh_checked_at is null or refresh_checked_at <= now() - ${`${everyMs} milliseconds`}::interval)
      and (refresh_error_at is null or refresh_error_at < now() - interval '30 seconds') returning 1`;
  if (!begun.length) return null;
  const token = openRefresh(ctx, id, sealed);
  if (token === null) {
    // Sealed with another installation's key: there is nothing to check with (`endUnchecked`).
    await ctx.sql`update member_identities set ${forgetToken(ctx.sql)} where id = ${id} and refresh_token_enc = ${sealed}`;
    return null;
  }
  let next: string | undefined;
  try {
    next = (await oidc.refreshTokenGrant(await providerConfig(ctx, p), token)).refresh_token;
  } catch (e) {
    if (e instanceof oidc.ResponseBodyError && e.status === 400 && e.error === "invalid_grant") {
      await refused(ctx, p, id, memberId, sealed);
      return null;
    }
    // Anything else says nothing about the account: nobody is signed out for it.
    await ctx.sql`update member_identities set refresh_error = ${errorCode(e)}, refresh_error_at = now() where id = ${id} and refresh_token_enc = ${sealed}`;
    return null;
  }
  const [taken] = await ctx.sql<{ refresh_token_enc: string }[]>`
    update member_identities set refresh_checked_at = now(), refresh_client_id = ${p.client_id}, refresh_error = null, refresh_error_at = null, refresh_failing_since = null, refresh_token_enc = ${next && next !== token ? sealRefresh(ctx, id, next) : sealed}
    where id = ${id} and refresh_token_enc = ${sealed} returning refresh_token_enc`;
  return taken?.refresh_token_enc ?? null;
}

/**
 * The provider takes the token no more: the account ended, or its password or consent changed. What it began ends, and its
 * holder signs in there again, which only an account that still exists can. It stays linked, and its member is not suspended.
 */
async function refused(ctx: Ctx, p: SsoProvider, id: string, memberId: string, sealed: string): Promise<void> {
  await tx(ctx.sql, async (t) => {
    // As `unlinkIdentity`: what is in flight with it committed before, and is ended here, or waits and is refused.
    await t`select 1 from members where id = ${memberId} for no key update`;
    const r = await t`update member_identities set ${forgetToken(t)} where id = ${id} and refresh_token_enc = ${sealed} returning 1`;
    if (!r.length) return;
    const sessions = await endSignIns(t, id);
    await emit(t, { kind: "identity.refused", actor_id: null, payload: { identity_id: id, provider: p.id, member_id: memberId, sessions } });
  });
}

/** End what an account began, in `t`, under its member's lock: its sessions, terminals signed in from them too, and unused tickets. */
export async function endSignIns(t: Tx, id: string): Promise<number> {
  const sessions = (await t`update sessions set revoked_at = now() where identity_id = ${id} and revoked_at is null`).count;
  await t`update enrolment_tickets set expires_at = created_at where identity_id = ${id} and used_at is null and expires_at > now()`;
  return sessions;
}

/** Accounts with a session used in the last day, an open socket's included. A preview's viewer opened it from one within the 12 hours it lasts. */
const inUse = (q: Sql) => q`exists (select 1 from sessions s where s.identity_id = i.id and s.revoked_at is null and s.expires_at > now()
  and (s.reauth_at is null or s.reauth_at > now()) and coalesce(s.last_seen_at, s.created_at) > now() - interval '1 day')`;

/** The accounts one turn of the sweep checks, and how many at a time. */
const PER_SWEEP = 200, AT_ONCE = 10;

/** Check every account in use that is due, the longest unchecked first, and end in a day what nothing can check, or when `reauth_after` says. */
export async function sweepAccounts(ctx: Ctx): Promise<void> {
  const { sso } = await active(ctx);
  await capSessions(ctx, sso.values());
  await endUnchecked(ctx, [...sso.values()]);
  const rows = await ctx.sql<CheckedAccount[]>`
    select id, member_id, provider_id, refresh_token_enc, refresh_client_id, refresh_checked_at, refresh_error_at, refresh_failing_since from member_identities i
    where refresh_token_enc is not null and provider_id = any(${[...sso.keys()]}) and ${inUse(ctx.sql)} order by refresh_checked_at nulls first, id`;
  const due = rows.filter((a) => { const p = sso.get(a.provider_id)!; return ofClient(p, a) && checkDue(a.id, a, p.refreshCheckMs, Date.now()); }).slice(0, PER_SWEEP);
  while (due.length) await Promise.all(due.splice(0, AT_ONCE).map((a) => checkAccount(ctx, a)));
}

/**
 * `reauth_after` as it is now, for what was signed in before it was set or shortened: sessions, and unused tickets and `mue
 * login` codes, end that long after the sign-in they came from. Where its time is not known, the account's link counts, which is no later.
 */
async function capSessions(ctx: Ctx, providers: Iterable<SsoProvider>): Promise<void> {
  for (const p of providers) {
    if (p.reauthAfterMs === null) continue;
    const cap = `${p.reauthAfterMs} milliseconds`;
    await ctx.sql`
      update sessions s set reauth_at = coalesce(s.signed_in_at, i.created_at) + ${cap}::interval
      from member_identities i where i.id = s.identity_id and i.provider_id = ${p.id} and s.revoked_at is null and s.expires_at > now()
        and (s.reauth_at is null or s.reauth_at > coalesce(s.signed_in_at, i.created_at) + ${cap}::interval)`;
    await ctx.sql`
      update enrolment_tickets k set reauth_at = coalesce(k.signed_in_at, i.created_at) + ${cap}::interval
      from member_identities i where i.id = k.identity_id and i.provider_id = ${p.id} and k.used_at is null and k.expires_at > now()
        and (k.reauth_at is null or k.reauth_at > coalesce(k.signed_in_at, i.created_at) + ${cap}::interval)`;
  }
}

/** A session that was to be checked and cannot be, its provider out of the configuration, its token gone or another client's, ends 24 hours after the provider last answered for the account. */
async function endUnchecked(ctx: Ctx, providers: SsoProvider[]): Promise<void> {
  await ctx.sql`
    update sessions s set reauth_at = least(now(), greatest(i.refresh_checked_at, i.last_sign_in_at)) + interval '24 hours'
    from member_identities i where i.id = s.identity_id and s.revoked_at is null and s.expires_at > now() and (s.reauth_at is null or s.reauth_at > now() + interval '24 hours')
      and (i.refresh_token_enc is null or not exists (
        select 1 from unnest(${providers.map((p) => p.id)}::text[], ${providers.map((p) => p.client_id)}::text[]) p(id, client) where p.id = i.provider_id and p.client = coalesce(i.refresh_client_id, p.client)))`;
}

/** How long checks fail before Operations says so: one that failed once is tried again first. */
const FAILING_MS = 15 * 60_000;

/** The providers whose checks keep failing, for Operations: how many accounts in use, when the first of them was last checked, and the error codes. */
export async function failingChecks(ctx: Ctx, snap: Snapshot): Promise<{ provider: string; title: string; accounts: number; since: Date | null; errors: string[] }[]> {
  const out = [];
  for (const p of snap.sso.values()) {
    const [r] = await ctx.sql<{ accounts: number; since: Date | null; errors: string[] | null }[]>`
      select count(*)::int accounts, min(refresh_checked_at) since, array_agg(distinct refresh_error) errors from member_identities i
      where provider_id = ${p.id} and refresh_token_enc is not null and coalesce(refresh_client_id, ${p.client_id}) = ${p.client_id} and refresh_error is not null
        and refresh_failing_since < now() - ${`${FAILING_MS} milliseconds`}::interval and refresh_error_at > now() - ${IN_A_ROW}::interval and ${inUse(ctx.sql)}`;
    if (r!.accounts) out.push({ provider: p.id, title: providerTitle(p), accounts: r!.accounts, since: r!.since, errors: r!.errors ?? [] });
  }
  return out;
}
