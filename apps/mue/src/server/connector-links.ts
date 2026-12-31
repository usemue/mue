// Linking outside users to members (ADR 0016). An outside user asks from the chat tool and gets, privately, a
// single-use link; a person claims it signed in to Mue in a browser, then signs in to the platform from that same
// browser; the link is made only when the platform names the account that asked. Only a linked user's messages count as
// a member's.
import { adminInOwnSession, ownSession, refuse, type Actor } from "../domain/access.ts";
import { randomToken, sha256 } from "../domain/ids.ts";
import { conflict, notFound, Problem } from "../domain/problem.ts";
import { active, stillActs, stillEnabled } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { emit } from "./events.ts";

/** The cookie holding a claimed link's verification value, on the claiming browser only (never in a URL). */
export const LINK_COOKIE = "mue_link";
const CODE_MINUTES = 15;
/** Live link codes one outside user may hold at once: asking again past them is refused, not given another. */
const CODES_MAX = 3;
/** A code that is not (or no longer) claimable: used, older than 15 minutes, or never issued. */
const gone = () => new Problem(404, "not_found", "this link code was used or is older than 15 minutes: ask again from the chat", { ui: "This link was already used or is older than 15 minutes. Ask again from the chat." });

/** A link URL for an outside user, asked through `app`; null when they already hold CODES_MAX live codes. */
export async function linkCode(ctx: Ctx, connector: string, m: { app: string; workspace: string; user: string; user_name?: string | null }): Promise<string | null> {
  return tx(ctx.sql, async (t) => {
    // One outside user's asks in turn, so a burst never holds more than CODES_MAX.
    await t`select pg_advisory_xact_lock(hashtext(${`link:${connector}:${m.workspace}:${m.user}`}))`;
    const [live] = await t<{ n: number }[]>`
      select count(*)::int n from connector_link_codes
      where connector = ${connector} and workspace = ${m.workspace} and external_user = ${m.user} and used_at is null and claimed_by is null and expires_at > now()`;
    if ((live?.n ?? 0) >= CODES_MAX) return null;
    const code = randomToken(24);
    await t`insert into connector_link_codes (code_hash, connector, app, workspace, external_user, name, expires_at)
            values (${sha256(code)}, ${connector}, ${m.app}, ${m.workspace}, ${m.user}, ${m.user_name ?? null}, now() + ${`${CODE_MINUTES} minutes`}::interval)`;
    return `${ctx.publicUrl}/link?code=${code}`;
  });
}

/** What a link code would link, for the signed-in member to confirm (`mue link`, the link page). */
export async function linkPreview(ctx: Ctx, actor: Actor, code: string) {
  if (actor.sessionKind !== "browser" && actor.sessionKind !== "cli") throw refuse(await active(ctx), actor, "a person looks at a link code from their own session");
  const [r] = await ctx.sql<{ connector: string; workspace: string; external_user: string; name: string | null; member_id: string | null }[]>`
    select c.connector, c.workspace, c.external_user, c.name, i.member_id from connector_link_codes c
    left join connector_identities i on i.connector = c.connector and i.workspace = c.workspace and i.external_user = c.external_user
    where c.code_hash = ${sha256(code)} and c.used_at is null and c.claimed_by is null and c.expires_at > now()`;
  if (!r) throw gone();
  return { connector: r.connector, workspace: r.workspace, user: r.external_user, name: r.name, linked_to_you: r.member_id === actor.memberId, linked_to_other: !!r.member_id && r.member_id !== actor.memberId };
}

/**
 * The member's half: a person, in their own browser session (never the CLI, which may be an agent's hands, a claim, a
 * lead or a connector), claims the code. Nothing is linked yet. The browser is given `verify`, a value only it holds
 * (the route sets it as an HttpOnly cookie; the code is known to whoever asked in the chat), and is sent to sign in to
 * the platform (`/connectors/<connector>/link`).
 */
export async function confirmLink(ctx: Ctx, actor: Actor, code: string) {
  const snap = await active(ctx);
  if (actor.sessionKind !== "browser" || actor.untrusted || snap.members.get(actor.memberId)?.kind !== "human") {
    throw refuse(snap, actor, "a person links their own account, signed in to Mue in a browser");
  }
  const verify = randomToken(24);
  return tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    await stillEnabled(t, actor.memberId);
    const [r] = await t<{ connector: string; workspace: string; external_user: string }[]>`
      update connector_link_codes set claimed_by = ${actor.memberId}, claimed_at = now(), verify_hash = ${sha256(verify)}
      where code_hash = ${sha256(code)} and used_at is null and claimed_by is null and expires_at > now()
      returning connector, workspace, external_user`;
    if (!r) throw gone();
    const [held] = await t<{ member_id: string }[]>`select member_id from connector_identities where connector = ${r.connector} and workspace = ${r.workspace} and external_user = ${r.external_user}`;
    if (held && held.member_id !== actor.memberId) throw conflict("linked_to_other", "this outside account is linked to another member: they unlink it first", { ui: "This chat account is linked to another member. They unlink it first." });
    return { connector: r.connector, redirect: `${ctx.publicUrl}/connectors/${r.connector}/link`, verify };
  });
}

/** The app a claimed, unspent link is verified through (its OIDC client), or null. */
export async function claimedApp(ctx: Ctx, connector: string, verify: string): Promise<string | null> {
  const [r] = await ctx.sql<{ app: string }[]>`
    select app from connector_link_codes where verify_hash = ${sha256(verify)} and connector = ${connector} and used_at is null and claimed_at > now() - interval '10 minutes'`;
  return r?.app ?? null;
}

export type LinkResult = "linked" | "mismatch" | "taken" | "expired";

/**
 * The platform's half: `account` signed in from the browser holding `verify`. Linked only when it is exactly the account
 * the code names, within 10 minutes of the claim; any answer spends the code, so a code sent to someone else never
 * links the sender's account to them.
 */
export async function linkVerified(ctx: Ctx, connector: string, verify: string, account: { workspace: string; user: string }): Promise<LinkResult> {
  return tx(ctx.sql, async (t) => {
    // Their member row before the code, the order `cutOff` takes: it voids the code, or waits and unlinks what this links.
    await t`select 1 from members where id = (select claimed_by from connector_link_codes where verify_hash = ${sha256(verify)}) for share`;
    const [r] = await t<{ workspace: string; external_user: string; name: string | null; claimed_by: string }[]>`
      update connector_link_codes set used_at = now()
      where verify_hash = ${sha256(verify)} and connector = ${connector} and used_at is null and claimed_at > now() - interval '10 minutes'
      returning workspace, external_user, name, claimed_by`;
    if (!r) return "expired";
    if (r.workspace !== account.workspace || r.external_user !== account.user) return "mismatch";
    const [m] = await t<{ disabled_at: Date | null }[]>`select disabled_at from members where id = ${r.claimed_by}`;
    if (!m || m.disabled_at) return "expired";
    const ins = await t`
      insert into connector_identities (connector, workspace, external_user, member_id, name) values (${connector}, ${r.workspace}, ${r.external_user}, ${r.claimed_by}, ${r.name})
      on conflict (connector, workspace, external_user) do update set name = excluded.name where connector_identities.member_id = ${r.claimed_by}
      returning 1`;
    if (!ins.length) return "taken";
    await emit(t, { kind: "connector.linked", actor_id: r.claimed_by, payload: { connector } });
    return "linked";
  });
}

/** Your linked outside accounts (`mue links`); an admin may ask for everyone's (`--all`). */
export async function listLinks(ctx: Ctx, actor: Actor, all = false) {
  const snap = await active(ctx);
  if (all && !adminInOwnSession(snap, actor)) throw refuse(snap, actor, "admins list everyone's links, from their own session");
  const rows = await ctx.sql<{ connector: string; workspace: string; external_user: string; name: string | null; member_id: string; linked_at: Date }[]>`
    select connector, workspace, external_user, name, member_id, linked_at from connector_identities
    ${all ? ctx.sql`` : ctx.sql`where member_id = ${actor.memberId}`} order by linked_at desc`;
  return rows.map((r) => ({ connector: r.connector, workspace: r.workspace, user: r.external_user, name: r.name, member: snap.members.get(r.member_id)?.handle ?? r.member_id, linked_at: r.linked_at }));
}

/** Unlink an outside account (`mue unlink`): its member or an admin, from their own session. From the chat: `unlinkOutside`. */
export async function unlink(ctx: Ctx, actor: Actor, input: { connector: string; workspace: string; user: string }) {
  const snap = await active(ctx);
  if (!ownSession(actor)) throw refuse(snap, actor, "a person unlinks, from their own session");
  const admin = adminInOwnSession(snap, actor);
  return tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    const r = await t`delete from connector_identities where connector = ${input.connector} and workspace = ${input.workspace} and external_user = ${input.user}
                      ${admin ? t`` : t`and member_id = ${actor.memberId}`} returning 1`;
    if (!r.length) throw notFound("link");
    await emit(t, { kind: "connector.unlinked", actor_id: actor.memberId, payload: { connector: input.connector } });
    return {};
  });
}

/** The outside side of unlinking: the outside user asks the connector to forget them (an adapter's `unlink` command). */
export async function unlinkOutside(ctx: Ctx, connector: string, workspace: string, user: string): Promise<boolean> {
  return tx(ctx.sql, async (t) => {
    const [r] = await t<{ member_id: string }[]>`delete from connector_identities where connector = ${connector} and workspace = ${workspace} and external_user = ${user} returning member_id`;
    if (r) await emit(t, { kind: "connector.unlinked", actor_id: r.member_id, payload: { connector, outside: true } });
    return !!r;
  });
}
