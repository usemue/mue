// Passkeys: a person registers a passkey from a signed-in browser,
// then signs in with it. Browsers only allow this on HTTPS origins.
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { adminInOwnSession, isOwner, ownerActor, refuse, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { randomToken } from "../domain/ids.ts";
import { forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import { createSession } from "./auth.ts";
import { active, stillEnabled } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { emit } from "./events.ts";
import { slidingWindow } from "./ratelimit.ts";

/** The relying party as the browser sees it: host and origin of the request, HTTPS only (or localhost). */
export interface Rp { id: string; origin: string }

export function rpFrom(headers: { host?: string; forwardedHost?: string; forwardedProto?: string; url: string }): Rp {
  const url = new URL(headers.url);
  const host = headers.forwardedHost ?? headers.host ?? url.host;
  const hostname = host.replace(/:\d+$/, "");
  // Tailscale serve terminates TLS for *.ts.net; whether or not it forwards the scheme, the browser
  // saw HTTPS there (a plain-HTTP page cannot use passkeys, and verification checks the exact origin).
  const proto = headers.forwardedProto ?? (hostname.endsWith(".ts.net") ? "https" : url.protocol.replace(":", ""));
  if (proto !== "https" && hostname !== "localhost") {
    throw new Problem(400, "https_required", "Passkeys need HTTPS: open Mue at its https://…ts.net address");
  }
  return { id: hostname, origin: `${proto}://${host}` };
}

// Challenges live a few minutes in memory: one server node. Every flow has the same lifetime, so the map's insertion
// order is expiry order: expired ones are dropped from the front, and past MAX_FLOWS the oldest goes, so a flood of
// unauthenticated sign-in requests costs O(1) work per call and bounded memory.
const FLOW_MS = 5 * 60_000;
export const MAX_FLOWS = 10_000;
const flows = new Map<string, { challenge: string; memberId: string | null; rp: Rp; expires: number }>();
function remember(challenge: string, memberId: string | null, rp: Rp): string {
  const now = Date.now();
  for (const [k, f] of flows) {
    if (f.expires >= now && flows.size < MAX_FLOWS) break;
    flows.delete(k);
  }
  const flow = randomToken(16);
  flows.set(flow, { challenge, memberId, rp, expires: now + FLOW_MS });
  return flow;
}

/** Pending passkey flows, for tests: bounded by MAX_FLOWS. */
export const pendingFlows = (): number => flows.size;

/** Passkey sign-in requests (options and verifies, which need no session) allowed per client a minute, in memory. */
export const SIGN_INS_PER_MINUTE = 30;
const signIns = slidingWindow(60_000);
function limitSignIn(client: string): void {
  // A refused request is not recorded: a flood neither grows the window nor keeps the client locked out past it.
  if (signIns.count(client) >= SIGN_INS_PER_MINUTE) throw new Problem(429, "rate_limited", `more than ${SIGN_INS_PER_MINUTE} passkey sign-in requests a minute from here; wait a minute`);
  signIns.record(client);
}
function take(flow: string, rp: Rp) {
  const f = flows.get(flow);
  flows.delete(flow);
  if (!f || f.expires < Date.now() || f.rp.id !== rp.id) throw invalid("passkey_flow", "This passkey request expired; try again");
  return f;
}

export async function registerOptions(ctx: Ctx, actor: Actor, rp: Rp) {
  const snap = await active(ctx);
  const m = snap.members.get(actor.memberId);
  // A passkey is a person's device credential, added from their own signed-in browser.
  if (!m || m.kind !== "human" || actor.sessionKind !== "browser") throw forbidden("passkeys are added from your own signed-in browser");
  const existing = await ctx.sql<{ id: string; transports: string[] }[]>`select id, transports from passkeys where member_id = ${actor.memberId} and revoked_at is null`;
  const options = await generateRegistrationOptions({
    rpName: `Mue (${snap.installation.name})`, rpID: rp.id, userName: m.handle, userDisplayName: m.name,
    userID: new TextEncoder().encode(actor.memberId), attestationType: "none",
    excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports as never })),
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
  });
  return { flow: remember(options.challenge, actor.memberId, rp), options };
}

export async function registerVerify(ctx: Ctx, actor: Actor, rp: Rp, input: { flow: string; response: RegistrationResponseJSON; name?: string }) {
  const f = take(input.flow, rp);
  if (f.memberId !== actor.memberId) throw forbidden("this passkey request belongs to another session");
  const v = await verifyRegistrationResponse({ response: input.response, expectedChallenge: f.challenge, expectedOrigin: rp.origin, expectedRPID: rp.id });
  if (!v.verified) throw invalid("passkey_invalid", "The passkey could not be verified");
  const cred = v.registrationInfo.credential;
  await tx(ctx.sql, async (t) => {
    await stillEnabled(t, actor.memberId);
    await t`insert into passkeys (id, member_id, public_key, counter, transports, name, rp_id)
            values (${cred.id}, ${actor.memberId}, ${Buffer.from(cred.publicKey)}, ${cred.counter}, ${(cred.transports ?? []) as string[]}, ${(input.name ?? "").slice(0, 60) || "Passkey"}, ${rp.id})`;
    await emit(t, { kind: "credential.added", actor_id: actor.memberId, payload: { kind: "passkey" } });
  });
  return { id: cred.id };
}

export async function loginOptions(rp: Rp, client: string) {
  limitSignIn(client);
  // Discoverable credentials: the device offers the passkeys it holds for this site.
  const options = await generateAuthenticationOptions({ rpID: rp.id, userVerification: "preferred" });
  return { flow: remember(options.challenge, null, rp), options };
}

/** Verify a passkey sign-in and mint a browser session; returns the session token for the cookie. */
export async function loginVerify(ctx: Ctx, rp: Rp, input: { flow: string; response: AuthenticationResponseJSON }, device: string | null, client: string) {
  limitSignIn(client);
  const f = take(input.flow, rp);
  const [p] = await ctx.sql<{ id: string; member_id: string; public_key: Buffer; counter: string; transports: string[]; rp_id: string }[]>`
    select id, member_id, public_key, counter, transports, rp_id from passkeys where id = ${input.response.id} and revoked_at is null`;
  if (!p || p.rp_id !== rp.id) throw new Problem(401, "unauthenticated", "Unknown passkey for this site");
  const v = await verifyAuthenticationResponse({
    response: input.response, expectedChallenge: f.challenge, expectedOrigin: rp.origin, expectedRPID: rp.id,
    credential: { id: p.id, publicKey: new Uint8Array(p.public_key), counter: Number(p.counter), transports: p.transports as never },
  });
  if (!v.verified) throw new Problem(401, "unauthenticated", "The passkey could not be verified");
  const snap = await active(ctx);
  if (snap.members.get(p.member_id)?.kind !== "human") throw forbidden("this member cannot sign in");
  const token = await tx(ctx.sql, async (t) => {
    await stillEnabled(t, p.member_id);
    // Judged again: it may have been revoked while this was verified.
    const live = await t`update passkeys set counter = ${v.authenticationInfo.newCounter}, last_used_at = now() where id = ${p.id} and revoked_at is null returning 1`;
    if (!live.length) throw new Problem(401, "unauthenticated", "Unknown passkey for this site");
    await emit(t, { kind: "session.created", actor_id: p.member_id, payload: { kind: "browser", via: "passkey" } });
    return createSession(ctx, p.member_id, "browser", device, t);
  });
  return { token, member_id: p.member_id };
}

/**
 * Whether `actor` manages another member's passkeys and sign-in accounts (ADR 0030): an admin from their own session (never a claim, lead session or
 * connector), and an owner's only an owner, as tickets for owners.
 */
export function managesCredentialsOf(snap: Snapshot, actor: Actor, memberId: string): boolean {
  return adminInOwnSession(snap, actor) && (!isOwner(snap, memberId) || ownerActor(snap, actor));
}

/** A member's live passkeys: your own, or, for an admin, another member's (`handle`). */
export async function listPasskeys(ctx: Ctx, actor: Actor, handle?: string) {
  let memberId = actor.memberId;
  if (handle) {
    const snap = await active(ctx);
    const id = snap.byHandle.get(handle.replace(/^@/, ""));
    if (!id) throw notFound("member");
    if (id !== actor.memberId && !managesCredentialsOf(snap, actor, id)) {
      throw refuse(snap, actor, isOwner(snap, id) && adminInOwnSession(snap, actor) ? "only owners manage an owner's passkeys" : "admins manage other members' passkeys, from their own session");
    }
    memberId = id;
  }
  return ctx.sql`select id, name, rp_id, created_at, last_used_at from passkeys where member_id = ${memberId} and revoked_at is null order by created_at`;
}

/** Remove a passkey: your own, or, for an admin, another member's. One you may not manage is not found, as a missing one. */
export async function revokePasskey(ctx: Ctx, actor: Actor, id: string) {
  const snap = await active(ctx);
  const [p] = await ctx.sql<{ member_id: string }[]>`select member_id from passkeys where id = ${id} and revoked_at is null`;
  if (!p || (p.member_id !== actor.memberId && !managesCredentialsOf(snap, actor, p.member_id))) throw notFound("passkey");
  await tx(ctx.sql, async (t) => {
    const r = await t`update passkeys set revoked_at = now() where id = ${id} and revoked_at is null returning 1`;
    if (!r.length) throw notFound("passkey");
    await emit(t, { kind: "credential.revoked", actor_id: actor.memberId, payload: { kind: "passkey", ...(p.member_id !== actor.memberId ? { member_id: p.member_id } : {}) } });
  });
}
