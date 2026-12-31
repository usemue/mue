// Provider holds (`provider_holds`) as people see and clear them: a wrapper whose provider hit its usage limit or could
// not sign in takes no runs on it until the hold's time, nor does any other of its worker class (`holderOf`). work.ts places them, reads them for offers and lifts them.
import { admissionOf, mayManageClass, refuse, type Actor } from "../domain/access.ts";
import { conflict, invalid, notFound } from "../domain/problem.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { emit } from "./events.ts";
import { classHolder, closeHoldNotices, LIMIT_GRACE, limitPinned } from "./work.ts";

/** One hold as `members` shows it. `probing`: its time is over, and one run at a time goes there until one gets through. */
export interface HoldView { provider: string; reason: "limit" | "auth"; until: Date; probing: boolean }

/** What names a worker class's own holds, where a wrapper's ID names a permanent wrapper's (`hold-clear --wrapper class`). */
const CLASS = "class";

/** Every hold, by its holder (`holderOf`): a permanent wrapper's ID, or a worker class's (`classHolder`), whether it has a wrapper now or not. */
export async function holdsByHolder(ctx: Ctx): Promise<Map<string, HoldView[]>> {
  const rows = await ctx.sql<(HoldView & { host_id: string })[]>`
    select p.host_id, p.provider, p.reason, p.until, p.until <= now() probing
    from provider_holds p order by p.host_id, p.provider`;
  const by = new Map<string, HoldView[]>();
  for (const { host_id, ...hold } of rows) by.set(host_id, [...(by.get(host_id) ?? []), hold]);
  return by;
}

/**
 * Lift an agent's provider holds now (`mue hold-clear`): one provider's or all, on one of its wrappers or all. A worker
 * class's ephemeral wrappers share theirs: `class`, or any of their IDs, a gone one's too, names it. Their open
 * sign-in notices close, and the wrapper is offered runs on the provider at its next poll (one already waiting wakes).
 * Threads a usage limit pinned there stay its own for LIMIT_GRACE more, then any wrapper may take them. The person
 * vouches that the account works again: a run that still fails places a new hold. A lead's wake that ended on the hold is
 * not hurried: it still waits out its retry pause (`leadRetryAt`, 5 to 30 minutes). For those who may end the agent's
 * wrappers (`mayManageClass`): admins and anyone above it in People, never a claim.
 */
export async function clearHolds(ctx: Ctx, actor: Actor, handle: string, given: Record<string, unknown>) {
  // A malformed or misnamed filter is refused, never read as "all of them".
  const unknown = Object.keys(given).filter((k) => k !== "provider" && k !== "wrapper");
  if (unknown.length) throw invalid("bad_field", "only provider and wrapper choose which holds to clear", { invalid: unknown.map((path) => ({ path, message: "is not a field here" })) });
  const only = (path: "provider" | "wrapper"): string | null => {
    const v = given[path] ?? null;
    if (v !== null && (typeof v !== "string" || !v)) throw invalid("bad_field", `${path}, when given, is a non-empty string`, { invalid: [{ path, message: `got ${JSON.stringify(v)}` }] });
    return v;
  };
  const which = { provider: only("provider"), wrapper: only("wrapper") };
  const r = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const m = snap.members.get(snap.byHandle.get(handle.replace(/^@/, "")) ?? "");
    if (!m) throw notFound("member");
    if (!mayManageClass(snap, actor, m.id)) throw refuse(snap, actor, `only admins and those above @${m.handle} in People clear its provider holds`);
    if (m.kind !== "agent") throw invalid("not_an_agent", `@${m.handle} is a person: only an agent's wrapper holds a provider`);
    const lifted = await t<{ host_id: string; provider: string; reason: "limit" | "auth"; notice_id: string | null }[]>`
      delete from provider_holds p using hosts h where h.member_id = ${m.id} and p.host_id in (h.id, case when h.ephemeral then ${classHolder(m.id)} end)
        ${which.provider ? t`and p.provider = ${which.provider}` : t``}
        ${which.wrapper === CLASS ? t`and p.host_id = ${classHolder(m.id)}` : which.wrapper ? t`and h.id = ${which.wrapper}` : t``}
      returning p.host_id, p.provider, p.reason, p.notice_id`;
    if (!lifted.length) {
      throw conflict("no_hold", `@${m.handle} has no provider hold${which.provider ? ` on ${which.provider}` : ""}${which.wrapper ? ` on ${which.wrapper === CLASS ? "its class's wrappers" : `wrapper ${which.wrapper}`}` : ""}: it may have lifted already`, { try: "mue members" });
    }
    await closeHoldNotices(t, lifted);
    // Threads a usage limit pinned there keep only the grace.
    for (const l of lifted) {
      await t`update threads r set affinity_until = now() + ${LIMIT_GRACE}::interval
              where r.affinity_until > now() + ${LIMIT_GRACE}::interval and ${limitPinned(t, l.host_id, l.provider)}`;
    }
    const wrapper = (l: { host_id: string }) => (l.host_id === classHolder(m.id) ? CLASS : l.host_id);
    for (const l of lifted) await emit(t, { kind: "provider_hold.cleared", actor_id: actor.memberId, payload: { host_id: wrapper(l), member_id: m.id, provider: l.provider, reason: l.reason } });
    return { handle: m.handle, cleared: lifted.map((l) => ({ wrapper: wrapper(l), provider: l.provider, reason: l.reason })) };
  });
  ctx.wake("ready");
  return r;
}
