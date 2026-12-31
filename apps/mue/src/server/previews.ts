// Live previews (ADR 0022), the server's half: the record of each, who sees and stops it, and when it must end. The
// wrapper owns the process: this only ever tells it, by ID, which of its own previews to end.
import { adminActor, hasCapability, isChannelAdmin, manages, ownSession, visible, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { newId, randomToken, sha256 } from "../domain/ids.ts";
import { GATEWAY_PORT, HARD_TTL_MS, IDLE_TTL_MS, isEndReason, NOTES_MAX, OFF_REASON, PORT_FIRST, PORT_LAST, previewOrigin, TICKET_S, TITLE_MAX, VIEWER_S, type EndReason, type PreviewState } from "../domain/previews.ts";
import { conflict, forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import type { AuthedSession } from "./auth.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { scrubForClaim } from "./secrets.ts";

/** How long the wrapper has to act on a limit before this server gives up on hearing from it. */
const GRACE_MS = 5 * 60_000;
/** How often a preview's use is recorded while it is used: well within that. */
const USED_MS = 30_000;

interface Row {
  id: string; thread_id: string; lineage_id: string; claim_id: string; host_id: string; member_id: string; port: number | null;
  title: string | null; notes: string | null; state: PreviewState; started_at: Date; last_used_at: Date;
  expires_at: Date; ended_reason: EndReason | null; stopped_by: string | null; shared: boolean;
}

/**
 * End the previews `where` picks (a condition on `p`), in the caller's transaction. `stopping` leaves the process to its
 * wrapper, which hears of it on its next heartbeat and confirms; `ended` is for one whose wrapper is gone or said so.
 * The first reason given is the one kept.
 */
export async function endPreviews(t: Tx, where: ReturnType<Tx>, to: "stopping" | "ended", reason: EndReason, by: string | null = null): Promise<number> {
  const rows = await t<{ id: string; thread_id: string; lineage_id: string; channel_id: string; ended_reason: string }[]>`
    update previews p set state = ${to}, ended_reason = coalesce(p.ended_reason, ${reason}), stopped_by = coalesce(p.stopped_by, ${by}),
      ended_at = case when ${to} = 'ended' then now() end
    from threads th where th.id = p.thread_id and p.state <> 'ended' and p.state <> ${to} and ${where}
    returning p.id, p.thread_id, p.lineage_id, th.channel_id, p.ended_reason`;
  for (const r of rows) {
    await emit(t, { kind: `preview.${to}`, thread_id: r.thread_id, lineage_id: r.lineage_id, channel_id: r.channel_id, actor_id: by, payload: { preview: r.id, reason: r.ended_reason } });
  }
  return rows.length;
}

const textField = (x: unknown, name: string, max: number): string | null => {
  if (x === undefined || x === null) return null;
  if (typeof x !== "string" || x.length > max) throw invalid("bad_field", `${name} is text of at most ${max} characters`);
  return x.trim() || null;
};

/** A wrapper registers a preview it is about to run for one of its live claims. */
export async function startPreview(ctx: Ctx, hostId: string, input: Record<string, unknown>): Promise<{ id: string; expires_at: Date }> {
  if (!ctx.previewDomain) throw new Problem(409, "previews_off", OFF_REASON);
  const claimId = String(input["claim_id"] ?? "");
  const title = await scrubForClaim(ctx, claimId, textField(input["title"], "title", TITLE_MAX) ?? "");
  const notes = await scrubForClaim(ctx, claimId, textField(input["notes"], "notes", NOTES_MAX) ?? "");
  return tx(ctx.sql, async (t) => {
    // Lock order as a prune's: the wrapper, the thread, its claim. A thread that ends after this finds the row and ends it.
    const [h] = await t<{ pruned_at: Date | null; draining_at: Date | null }[]>`select pruned_at, draining_at from hosts where id = ${hostId} for share`;
    if (!h || h.pruned_at || h.draining_at) throw conflict("wrapper_stopping", "This wrapper is stopping, so it starts no preview");
    const [c] = await t<{ thread_id: string; member_id: string; lineage_id: string; channel_id: string; live: boolean }[]>`
      select c.thread_id, c.member_id, th.lineage_id, th.channel_id, c.status in ('active', 'stale') and th.claim_id = c.id live
      from claims c join threads th on th.id = c.thread_id
      where c.id = ${claimId} and c.host_id = ${hostId} and c.kind = 'agent' for share of th, c`;
    if (!c) throw notFound("claim");
    if (!c.live) throw conflict("claim_superseded", "This claim has ended, so it starts no preview", { try: "stop" });
    const id = newId("pv");
    const [r] = await t<{ expires_at: Date }[]>`
      insert into previews (id, thread_id, lineage_id, claim_id, host_id, member_id, title, notes, expires_at)
      values (${id}, ${c.thread_id}, ${c.lineage_id}, ${claimId}, ${hostId}, ${c.member_id}, ${title || null}, ${notes || null}, now() + ${`${HARD_TTL_MS} milliseconds`}::interval)
      returning expires_at`;
    await emit(t, { kind: "preview.starting", thread_id: c.thread_id, lineage_id: c.lineage_id, channel_id: c.channel_id, actor_id: c.member_id, claim_id: claimId, payload: { preview: id } });
    return { id, expires_at: r!.expires_at };
  });
}

/** What a wrapper reports about its own preview: it answers on its port, it ended, or its agent changed the notes. */
export async function reportPreview(ctx: Ctx, hostId: string, id: string, input: Record<string, unknown>): Promise<Record<string, never>> {
  const [p] = await ctx.sql<Row[]>`select * from previews where id = ${id} and host_id = ${hostId}`;
  if (!p) throw notFound("preview");
  if ("notes" in input) {
    const notes = (await scrubForClaim(ctx, p.claim_id, textField(input["notes"], "notes", NOTES_MAX) ?? "")) || null;
    await tx(ctx.sql, async (t) => {
      const [r] = await t<{ channel_id: string }[]>`
        update previews p set notes = ${notes} from threads th where p.id = ${id} and p.state <> 'ended' and th.id = p.thread_id returning th.channel_id`;
      if (!r) throw conflict("preview_ended", "This preview has ended");
      await emit(t, { kind: "preview.notes", thread_id: p.thread_id, lineage_id: p.lineage_id, channel_id: r.channel_id, actor_id: p.member_id, payload: { preview: id } });
    });
    return {};
  }
  if (input["state"] === "ended") {
    const reason = input["reason"];
    if (!isEndReason(reason)) throw invalid("bad_field", "reason is not one a preview ends for");
    await tx(ctx.sql, (t) => endPreviews(t, t`p.id = ${id}`, "ended", reason));
    return {};
  }
  const port = input["port"];
  if (input["state"] !== "live" || typeof port !== "number" || !Number.isInteger(port) || port < PORT_FIRST || port > PORT_LAST) {
    throw invalid("bad_field", `report state: live with its port (${PORT_FIRST}-${PORT_LAST}), or state: ended with a reason`);
  }
  await tx(ctx.sql, async (t) => {
    const [r] = await t<{ channel_id: string }[]>`
      update previews p set state = 'live', port = ${port}, last_used_at = now() from threads th
      where p.id = ${id} and p.state in ('starting', 'live') and th.id = p.thread_id returning th.channel_id`;
    // Its thread ended, or someone stopped it, while it started: the wrapper ends it for the reason recorded.
    if (!r) {
      const [now] = await t<{ ended_reason: EndReason }[]>`select ended_reason from previews where id = ${id}`;
      throw conflict("preview_ended", "This preview was ended while it started", { reason: now!.ended_reason });
    }
    if (p.state === "starting") await emit(t, { kind: "preview.live", thread_id: p.thread_id, lineage_id: p.lineage_id, channel_id: r.channel_id, actor_id: p.member_id, claim_id: p.claim_id, payload: { preview: id } });
  });
  return {};
}

/**
 * A heartbeat naming the previews the wrapper runs: which of them must end, and why. One recorded here that the wrapper
 * does not name is gone (its end was never reported), unless it is too young to be sure.
 */
export async function beatPreviews(ctx: Ctx, hostId: string, running: string[]): Promise<{ on: boolean; stop: { id: string; reason: EndReason }[] }> {
  await tx(ctx.sql, (t) => endPreviews(t, t`p.host_id = ${hostId} and not (p.id = any(${running})) and p.started_at < now() - ${`${GRACE_MS} milliseconds`}::interval`, "ended", "wrapper_lost"));
  const rows = running.length ? await ctx.sql<Row[]>`select * from previews where host_id = ${hostId} and id = any(${running})` : [];
  const by = new Map(rows.map((r) => [r.id, r]));
  const stop = running.flatMap((id) => {
    const r = by.get(id);
    const reason: EndReason | null = !r ? "unknown" : r.ended_reason ?? (ctx.previewDomain ? null : "off");
    return reason ? [{ id, reason }] : [];
  });
  return { on: !!ctx.previewDomain, stop };
}

/** Previews past a limit that their wrapper enforces but never reported: it is unreachable, so the record closes here. */
export async function sweepPreviews(sql: Sql): Promise<void> {
  const late = `${GRACE_MS} milliseconds`;
  await tx(sql, async (t) => {
    await endPreviews(t, t`p.expires_at < now() - ${late}::interval`, "ended", "expired");
    await endPreviews(t, t`p.last_used_at < now() - ${`${IDLE_TTL_MS} milliseconds`}::interval - ${late}::interval`, "ended", "idle");
    await t`delete from preview_viewers where expires_at < now()`;
  });
}

type Listed = Row & { thread_title: string; channel_id: string; trust: string; owner_id: string | null; host_name: string | null; ephemeral: boolean };

/** Installation admins and operators: they see every preview and can stop any (D2). */
const operates = (snap: Snapshot, actor: Actor) => actor.sessionKind !== "connector" && hasCapability(snap, actor, "operator");

/** Whether this actor reads the thread a preview is of. */
const reads = (snap: Snapshot, actor: Actor, p: Listed): boolean => {
  const ch = snap.channels.get(p.channel_id);
  return !!ch && visible(snap, actor, ch);
};

/**
 * Who sees a preview (D2): installation admins and operators, its lineage's owner, its agent's managers and its channel's
 * admins, and once it is shared its thread's readers; of a thread that is untrusted now (mail can taint it after the
 * start), only the first two. A claim sees those of its own thread.
 */
function sees(snap: Snapshot, actor: Actor, claimThread: string | null, p: Listed): boolean {
  if (operates(snap, actor)) return true;
  if (actor.sessionKind === "connector") return false;
  if (actor.sessionKind === "claim") return p.thread_id === claimThread;
  if (p.owner_id === actor.memberId) return true;
  if (p.trust === "untrusted") return false;
  const ch = snap.channels.get(p.channel_id);
  return manages(snap, actor.memberId, p.member_id) || (!!ch && isChannelAdmin(snap, actor, ch)) || (p.shared && reads(snap, actor, p));
}

/**
 * Who may open a preview, share it and revoke it (D2): whoever sees it without its being shared, in their own session
 * (never a claim, a lead session or a chat connector). Of a thread that is untrusted now, its lineage's owner and
 * installation admins only, so not an operator.
 */
function controls(snap: Snapshot, actor: Actor, p: Listed): boolean {
  if (!ownSession(actor) || !snap.members.has(actor.memberId)) return false;
  if (p.trust === "untrusted") return p.owner_id === actor.memberId || adminActor(snap, actor);
  return sees(snap, actor, null, { ...p, shared: false });
}

/** Who may open it: those, and once it is shared its thread's readers. An untrusted thread's is never shared, whatever was set before. */
const opens = (snap: Snapshot, actor: Actor, p: Listed): boolean =>
  controls(snap, actor, p) || (p.shared && p.trust !== "untrusted" && ownSession(actor) && reads(snap, actor, p));

const LISTED = (sql: Sql) => sql`
  select p.*, th.title thread_title, th.channel_id, th.trust, l.owner_id, h.name host_name, h.ephemeral
  from previews p join threads th on th.id = p.thread_id join hosts h on h.id = p.host_id left join lineages l on l.root_id = p.lineage_id`;

/** The open previews this actor sees, newest first; of one thread, if given. */
async function openPreviews(ctx: Ctx, snap: Snapshot, actor: Actor, thread?: string): Promise<Listed[]> {
  const [own] = actor.claimId ? await ctx.sql<{ thread_id: string }[]>`select thread_id from claims where id = ${actor.claimId}` : [];
  const rows = await ctx.sql<Listed[]>`
    ${LISTED(ctx.sql)} where p.state <> 'ended' ${thread ? ctx.sql`and p.thread_id = ${thread}` : ctx.sql``} order by p.started_at desc, p.id desc`;
  return rows.filter((p) => sees(snap, actor, own?.thread_id ?? null, p));
}

/** Every open preview this actor sees, or one thread's: none there while previews are off, so its page shows nothing of them. */
export async function listPreviews(ctx: Ctx, actor: Actor, thread?: string) {
  if (thread && !ctx.previewDomain) return { enabled: false, previews: [] };
  const snap = await active(ctx);
  const handle = (id: string) => snap.members.get(id)?.handle ?? id;
  const rows = await openPreviews(ctx, snap, actor, thread);
  return {
    enabled: !!ctx.previewDomain,
    previews: rows.map((p) => {
      // Someone who sees the preview but may not read its thread's channel gets what identifies it, never what was written.
      const shown = reads(snap, actor, p);
      const idle = new Date(Math.min(p.last_used_at.getTime() + IDLE_TTL_MS, p.expires_at.getTime()));
      return {
        id: p.id, thread: p.thread_id, thread_title: shown ? p.thread_title : null, lineage: p.lineage_id,
        title: shown ? p.title : null, notes_md: shown ? p.notes : null, state: p.state, port: p.port,
        agent: handle(p.member_id), wrapper: p.ephemeral ? (p.host_name ?? p.host_id) : handle(p.host_id),
        started_at: p.started_at, last_used_at: p.last_used_at, idle_expires_at: idle, expires_at: p.expires_at,
        ended_reason: p.ended_reason, can_stop: operates(snap, actor) && p.state !== "stopping",
        // The link is Mue's, not the preview's: whoever follows it signs in here and is checked (previews.open).
        url_open: p.state === "live" && ctx.previewDomain ? `${ctx.publicUrl}/v1/previews/${p.id}/open` : null,
        can_open: p.state === "live" && !!ctx.previewDomain && opens(snap, actor, p),
        shared: p.shared && p.trust !== "untrusted", can_revoke: controls(snap, actor, p), can_share: controls(snap, actor, p) && p.trust !== "untrusted",
      };
    }),
  };
}

/** Stop a preview's process: installation admins and operators. Its wrapper ends it on its next heartbeat. */
export async function stopPreview(ctx: Ctx, actor: Actor, id: string): Promise<{ id: string; state: "stopping" }> {
  const snap = await active(ctx);
  await seen(ctx, snap, actor, id);
  if (!operates(snap, actor)) throw forbidden("only installation admins and operators stop a preview here; its agent stops it with `mue preview stop`");
  await tx(ctx.sql, (t) => endPreviews(t, t`p.id = ${id}`, "stopping", "person", actor.memberId));
  return { id, state: "stopping" };
}

/** The open preview `id` as this actor sees it, or not found. */
async function seen(ctx: Ctx, snap: Snapshot, actor: Actor, id: string): Promise<Listed> {
  const p = (await openPreviews(ctx, snap, actor)).find((x) => x.id === id);
  if (!p) throw notFound("open preview");
  return p;
}

const OWN_ONLY = "the preview's own viewers (its lineage's owner, its agent's managers, its channel's admins, installation admins and operators), in their own session";

/** Open a preview: the address on its own origin that signs this browser in there, once, within a minute. */
export async function openPreview(ctx: Ctx, session: AuthedSession, id: string): Promise<string> {
  if (!ctx.previewDomain) throw new Problem(409, "previews_off", OFF_REASON);
  const snap = await active(ctx);
  const p = await seen(ctx, snap, session.actor, id);
  if (!opens(snap, session.actor, p)) throw forbidden("you may see this preview but not open it");
  if (p.state !== "live") throw conflict("preview_not_live", p.state === "starting" ? "This preview is still starting: try again in a moment" : "This preview is ending");
  const ticket = randomToken();
  await ctx.sql`insert into preview_viewers (ticket_hash, preview_id, session_id, expires_at)
                values (${sha256(ticket)}, ${id}, ${session.sessionId}, now() + ${`${TICKET_S} seconds`}::interval)`;
  return `${previewOrigin(id, ctx.previewDomain, ctx.previewPort ?? GATEWAY_PORT)}/__mue/auth?t=${ticket}`;
}

/** Turn a ticket for this preview into its browser's session there; null when it was used, ran out or is another's. */
export async function redeemTicket(ctx: Ctx, id: string, ticket: string): Promise<string | null> {
  const token = randomToken();
  const done = await ctx.sql`
    update preview_viewers set token_hash = ${sha256(token)}, expires_at = now() + ${`${VIEWER_S} seconds`}::interval
    where ticket_hash = ${sha256(ticket)} and preview_id = ${id} and token_hash is null and expires_at > now() returning 1`;
  return done.length ? token : null;
}

/**
 * Whether a session on a preview's origin still opens it, asked for every request: the preview is live, the Mue session
 * that opened it still stands, and its member may open it now. The wrapper that runs it, and whether its last use was
 * recorded a while ago; or null.
 */
export async function viewing(ctx: Ctx, id: string, token: string): Promise<{ hostId: string; port: number; stale: boolean } | null> {
  if (!ctx.previewDomain) return null;
  const [p] = await ctx.sql<(Listed & { viewer_id: string; viewer_kind: Actor["sessionKind"] })[]>`
    select x.*, s.member_id viewer_id, s.kind viewer_kind
    from preview_viewers v join (${LISTED(ctx.sql)}) x on x.id = v.preview_id
      join sessions s on s.id = v.session_id join members m on m.id = s.member_id
    where v.token_hash = ${sha256(token)} and v.preview_id = ${id} and v.expires_at > now() and x.state = 'live' and x.expires_at > now()
      and s.revoked_at is null and s.expires_at > now() and (s.reauth_at is null or s.reauth_at > now()) and m.disabled_at is null`;
  if (!p || p.port === null || !opens(await active(ctx), { memberId: p.viewer_id, sessionKind: p.viewer_kind }, p)) return null;
  return { hostId: p.host_id, port: p.port, stale: Date.now() - p.last_used_at.getTime() > USED_MS };
}

/** A viewer's request or WebSocket is use (the wrapper counts it too, and ends what is idle). */
export async function usedPreview(ctx: Ctx, id: string): Promise<void> {
  await ctx.sql`update previews set last_used_at = now() where id = ${id}`;
}

/** Let the thread's readers open a preview, or (`undo`) no longer. */
export async function sharePreview(ctx: Ctx, actor: Actor, id: string, undo: boolean): Promise<{ id: string; shared: boolean }> {
  const snap = await active(ctx);
  const p = await seen(ctx, snap, actor, id);
  if (!controls(snap, actor, p)) throw forbidden(`a preview is shared by ${OWN_ONLY}`);
  if (!undo && p.trust === "untrusted") throw conflict("untrusted_thread", "This preview's thread is untrusted, so it cannot be shared");
  await change(ctx, p, actor, undo ? "preview.unshared" : "preview.shared", (t) => t`update previews set shared = ${!undo} where id = ${id} and shared = ${undo} returning 1`);
  return { id, shared: !undo };
}

/** End every viewer's session and ticket on a preview, and its sharing. Its process keeps running. */
export async function revokePreview(ctx: Ctx, actor: Actor, id: string): Promise<{ id: string; shared: false }> {
  const snap = await active(ctx);
  const p = await seen(ctx, snap, actor, id);
  if (!controls(snap, actor, p)) throw forbidden(`a preview is revoked by ${OWN_ONLY}`);
  await change(ctx, p, actor, "preview.revoked", async (t) => {
    await t`delete from preview_viewers where preview_id = ${id}`;
    return t`update previews set shared = false where id = ${id} returning 1`;
  });
  return { id, shared: false };
}

/** A change to who may open a preview, with its event when it changed something. */
async function change(ctx: Ctx, p: Listed, actor: Actor, kind: string, write: (t: Tx) => PromiseLike<readonly unknown[]>): Promise<void> {
  await tx(ctx.sql, async (t) => {
    if ((await write(t)).length) await emit(t, { kind, thread_id: p.thread_id, lineage_id: p.lineage_id, channel_id: p.channel_id, actor_id: actor.memberId, payload: { preview: p.id } });
  });
}
