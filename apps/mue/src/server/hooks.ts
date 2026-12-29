// Inbound webhooks: one secret URL per hook, Standard Webhooks
// signatures, deduplicated deliveries, each one an untrusted root thread in an intake channel.
// `auth: none` channels instead take unsigned deliveries at one fixed URL, with no secret.
import { createHmac, timingSafeEqual } from "node:crypto";
import { adminActor, refuse, type Actor } from "../domain/access.ts";
import { resolveChannelRef, type Channel, type Snapshot } from "../domain/config.ts";
import { newId, randomToken, sha256 } from "../domain/ids.ts";
import { forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import { fenceUntrusted } from "../domain/prompt.ts";
import { active, stillActs } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { slidingWindow } from "./ratelimit.ts";
import { createRoot, defaultOwner } from "./work.ts";

const MAX_BODY = 256 * 1024;

export async function createHook(ctx: Ctx, actor: Actor, channelRef: string) {
  const snap = await active(ctx);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "hooks are created by installation admins");
  const chId = resolveChannelRef(snap, "", channelRef);
  const ch = chId ? snap.channels.get(chId) : undefined;
  if (!ch) throw notFound("channel");
  if (!ch.ops.hooks) throw invalid("not_intake", `${ch.path} has no ops.hooks: only intake channels take webhooks`);
  if (ch.ops.hooks.auth === "none") throw invalid("open_hook", `${ch.path} takes webhooks without a secret at ${openHookUrl(ctx, ch.id)}`);
  const urlSecret = randomToken(24);
  const signing = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64");
  const id = newId("hk");
  await tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    await t`insert into channel_hooks (id, channel_id, url_secret_hash, signing_secret, created_by)
            values (${id}, ${ch.id}, ${sha256(urlSecret)}, ${signing}, ${actor.memberId})`;
  });
  return { id, channel: ch.path, url: `${ctx.publicUrl}/hooks/${urlSecret}`, signing_secret: `whsec_${signing}`, auth: ch.ops.hooks.auth ?? "standard-webhooks" };
}

export async function listHooks(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins only");
  const rows = await ctx.sql<{ id: string; channel_id: string; created_at: Date; revoked_at: Date | null }[]>`select id, channel_id, created_at, revoked_at from channel_hooks order by created_at desc`;
  return rows.map((r) => ({ ...r, channel: snap.channels.get(r.channel_id)?.path ?? r.channel_id }));
}

export async function revokeHook(ctx: Ctx, actor: Actor, id: string) {
  const snap = await active(ctx);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "admins only");
  const r = await tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    return t`update channel_hooks set revoked_at = now() where id = ${id} and revoked_at is null returning 1`;
  });
  if (!r.length) throw notFound("hook");
}

/** Standard Webhooks: v1 HMAC-SHA256 over "{id}.{timestamp}.{body}", timestamp within ±5 min. */
export function verifySignature(secret: string, headers: Headers, body: string, nowMs = Date.now()): boolean {
  const id = headers.get("webhook-id");
  const ts = headers.get("webhook-timestamp");
  const sig = headers.get("webhook-signature");
  if (!id || !ts || !sig || Math.abs(nowMs / 1000 - Number(ts)) > 300) return false;
  const expected = createHmac("sha256", Buffer.from(secret, "base64")).update(`${id}.${ts}.${body}`).digest();
  return sig.split(" ").some((part) => {
    const [v, b64] = part.split(",");
    if (v !== "v1" || !b64) return false;
    const got = Buffer.from(b64, "base64");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

const deliveries = slidingWindow(60_000);

/** 60 deliveries a minute per hook (verified or not), in memory: one server node. A refused delivery is not recorded. */
function rateLimited(hookId: string): boolean {
  if (deliveries.count(hookId) >= 60) return true;
  deliveries.record(hookId);
  return false;
}

export async function inbound(ctx: Ctx, urlSecret: string, headers: Headers, body: string): Promise<{ thread: string | null; duplicate: boolean }> {
  if (Buffer.byteLength(body) > MAX_BODY) throw new Problem(413, "too_large", "webhook body over 256 KB");
  const [hook] = await ctx.sql<{ id: string; channel_id: string; signing_secret: string; created_by: string }[]>`
    select id, channel_id, signing_secret, created_by from channel_hooks where url_secret_hash = ${sha256(urlSecret)} and revoked_at is null`;
  if (!hook) throw new Problem(404, "not_found", "no such hook");
  if (rateLimited(hook.id)) throw new Problem(429, "rate_limited", "more than 60 deliveries a minute");
  const snap = await active(ctx);
  const ch = snap.channels.get(hook.channel_id);
  // An open channel has no secret URLs: a URL minted before the switch stops working.
  if (!ch?.ops.hooks || ch.ops.hooks.auth === "none") throw new Problem(404, "not_found", "no such hook");
  const urlOnly = ch.ops.hooks.auth === "secret-url-only";
  if (!urlOnly && !verifySignature(hook.signing_secret, headers, body)) throw new Problem(401, "bad_signature", "signature or timestamp invalid");
  return deliver(ctx, snap, ch, hook.id, snap.members.has(hook.created_by) ? hook.created_by : defaultOwner(snap), headers, body);
}

/** `auth: none`: the channel's fixed URL takes unsigned deliveries, no secret at all. */
export async function inboundOpen(ctx: Ctx, channelId: string, headers: Headers, body: string): Promise<{ thread: string | null; duplicate: boolean }> {
  if (Buffer.byteLength(body) > MAX_BODY) throw new Problem(413, "too_large", "webhook body over 256 KB");
  const snap = await active(ctx);
  const ch = snap.channels.get(channelId);
  if (ch?.ops.hooks?.auth !== "none") throw new Problem(404, "not_found", "no such hook");
  if (rateLimited(`open:${ch.id}`)) throw new Problem(429, "rate_limited", "more than 60 deliveries a minute");
  return deliver(ctx, snap, ch, null, defaultOwner(snap), headers, body);
}

/** The fixed URL of an `auth: none` channel. */
export function openHookUrl(ctx: Ctx, channelId: string): string {
  return `${ctx.publicUrl}/hooks/channel/${channelId}`;
}

async function deliver(ctx: Ctx, snap: Snapshot, ch: Channel, hookId: string | null, ownerId: string | null, headers: Headers, body: string): Promise<{ thread: string | null; duplicate: boolean }> {
  const deliveryId = headers.get("webhook-id") ?? headers.get("x-delivery-id") ?? headers.get("x-github-delivery") ?? sha256(body);
  return tx(ctx.sql, async (t) => {
    const ins = await t`insert into hook_deliveries (channel_id, delivery_id, raw, headers) values (${ch.id}, ${deliveryId}, ${body},
                        ${t.json(Object.fromEntries([...headers].filter(([k]) => !/authorization|cookie|signature/i.test(k))) as never)})
                        on conflict do nothing returning 1`;
    if (!ins.length) return { thread: null, duplicate: true };
    let pretty = body;
    try {
      pretty = JSON.stringify(JSON.parse(body), null, 2);
    } catch {}
    const th = await createRoot(ctx, t, {
      channel: ch, snap, title: `Webhook ${deliveryId.slice(0, 40)}`, author: { kind: "system", id: null }, trust: "untrusted", ownerId,
      body: fenceUntrusted(pretty), source: { connector: "webhook", external_id: deliveryId, hook: hookId },
    });
    await t`update hook_deliveries set thread_id = ${th.id} where channel_id = ${ch.id} and delivery_id = ${deliveryId}`;
    return { thread: th.id, duplicate: false };
  });
}
