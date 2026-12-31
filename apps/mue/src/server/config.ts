// Configuration revisions, drafts and apply. Postgres holds immutable bundles;
// compile runs outside the activation transaction; apply is one short transaction.
import { canonical, compile, ConfigError, contentHash, dirname, joinPath, resolveChannelRef, shortened, validConfigPath, type Channel, type Files, type Snapshot } from "../domain/config.ts";
import { parse as parseYaml } from "../domain/config-yaml.ts";
import { moveChannel } from "../domain/channel-move.ts";
import { configOf } from "../domain/reroute.ts";
import { changedRuns, droppedSso, droppedStepEnvironments, nameAdapter } from "../domain/run-adapters.ts";
import { adminActor, admissionOf, can, holds, isAdmin, isChannelAdmin, matches, ownerActor, ownSession, personalManager, refuse, visible, workChannels, type Actor } from "../domain/access.ts";
import { mayPost } from "./experiments.ts";
import { sharedEmails } from "../domain/sso.ts";
import { newId, sha256 } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import type { Ctx } from "./context.ts";
import { ownClusterProblem } from "./dbtarget.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { cappedLeads, claimMayAct, leadsCappedBy } from "./leadlane.ts";
import { endOverrides } from "./override.ts";
import { activeReroutes, settleReroutes, syncSlots, under } from "./reroute.ts";
import { cutOff, handProject, projectFallbackOwner } from "./work.ts";

/** A revision as configured, reroutes aside: `pinnedFor` is what work runs on. */
export async function snapshotFor(ctx: Ctx, rev: string, q: Sql | Tx = ctx.sql): Promise<Snapshot> {
  const hit = ctx.snapshots.get(rev);
  if (hit) return hit;
  const [row] = await q<{ files: Files }[]>`select files from config_revisions where id = ${rev}`;
  if (!row) throw notFound(`configuration revision ${rev}`);
  const snap = compile(rev, row.files);
  ctx.snapshots.set(rev, snap);
  return snap;
}

/** The revision a thread is pinned to, under the reroutes `snap` (the active snapshot) is read under: a reroute applies whatever the pin (ADR 0023). */
export async function pinnedFor(ctx: Ctx, snap: Snapshot, rev: string, q: Sql | Tx = ctx.sql): Promise<Snapshot> {
  return under(await snapshotFor(ctx, rev, q), snap.reroutes);
}

/**
 * The committed active snapshot, under the active reroutes (`configOf` takes them off). Inside a transaction, `guard` takes the short shared guard on
 * config_active so apply (exclusive) orders with authority-sensitive work. `claimId` is the acting claim's,
 * when the work is a request made with a claim token: a lead's wake must still be admitted (ADR 0009), read in
 * the same transaction as the snapshot its rights are judged against, so a revocation committed since the request
 * authenticated refuses it (`claim_superseded`) instead of leaving the agent's own role to authorise it.
 */
export async function active(ctx: Ctx, q: Sql | Tx = ctx.sql, guard = false, claimId?: string): Promise<Snapshot> {
  const rows = guard
    ? await q<{ revision_id: string; reroutes: string | null }[]>`select revision_id, reroutes from config_active for share`
    : await q<{ revision_id: string; reroutes: string | null }[]>`select revision_id, reroutes from config_active`;
  const row = rows[0];
  if (!row) throw new Problem(503, "not_configured", "no active configuration; run mue-server admin setup");
  const snap = under(await snapshotFor(ctx, row.revision_id, q), await activeReroutes(ctx, q, row.reroutes));
  if (claimId && !(await claimMayAct(q as Tx, snap, claimId))) throw leadGone();
  return snap;
}

/**
 * The snapshot an actor's write outside a transaction is authorised against: for a claim, or a lead session elevated by
 * its wake (`admissionOf`), read under the shared guard with the claim rechecked (`active`'s `claimId`); for anyone
 * else, as before.
 */
export async function activeFor(ctx: Ctx, actor: Actor): Promise<Snapshot> {
  const claimId = admissionOf(actor);
  return claimId ? tx(ctx.sql, (t) => active(ctx, t, true, claimId)) : active(ctx);
}

/**
 * First in a write's own transaction, when its snapshot was read before it: the acting claim may still act (`active`'s
 * `claimId`), ordered with any revocation that committed before this transaction. Anyone not on a claim: nothing.
 */
export async function stillActs(ctx: Ctx, t: Tx, actor: Actor): Promise<void> {
  const claimId = admissionOf(actor);
  if (claimId) await active(ctx, t, true, claimId);
}

/**
 * First in a transaction that makes what outlives its request (a session, a ticket, a passkey, a claim by hand): `ids` are
 * all enabled, and stay so until it ends. It locks their member rows, in ID order and before any other row, and so does the
 * cut-off of a member (`cutOff`): that one either waits and ends what was made here, or came first and this is refused.
 */
export async function stillEnabled(t: Tx, ...ids: string[]): Promise<void> {
  const want = [...new Set(ids)];
  const live = await t`select 1 from members where id = any(${want}) and disabled_at is null order by id for share`;
  if (live.length !== want.length) throw forbidden("member disabled");
}

export const leadGone = () => new Problem(409, "claim_superseded", "This lead wake is no longer admitted; stop working on it", { try: "stop" });

export async function revisionNumber(q: Sql | Tx, rev: string): Promise<number> {
  const [r] = await q<{ number: string }[]>`select number from config_revisions where id = ${rev}`;
  return Number(r?.number ?? 0);
}

/** Who a refusal is for: `actor`, judged by the current revision `snap`, writing `changes`. */
export interface Reader {
  snap: Snapshot;
  actor: Actor;
  changes: Changes;
}

/**
 * Validate a complete bundle as new configuration (`fresh`: shapes only old revisions may hold are refused, unless kept
 * as `prior` has them), throwing a 422 with every problem. With a `reader`, a problem in a file that names channels (a
 * channel's own files, the routing table) that the reader neither writes nor may read is counted, not named. An address on
 * two members' files is refused here only to an administrator (`sharedEmails`), and to everyone by `activate`.
 */
export function validateBundle(files: Files, o: { prior?: Snapshot; reader?: Reader } = {}): Snapshot {
  try {
    const snap = compile("cf_candidate", files, { fresh: true, ...(o.prior ? { prior: configOf(o.prior) } : {}) });
    // What the compiler cannot know: which Postgres is Mue's own.
    const own = [...snap.databases.values()].flatMap((db) => {
      const was = o.prior?.databases.get(db.name);
      const message = was && was.host === db.host && was.port === db.port && was.path === db.path ? null : ownClusterProblem(db);
      return message ? [{ path: db.file, message }] : [];
    });
    if (own.length) throw new ConfigError(own);
    const shared = o.reader && adminActor(o.reader.snap, o.reader.actor) ? sharedEmails(snap.members.values()) : [];
    if (shared.length) throw new ConfigError(shared);
    return snap;
  } catch (e) {
    if (e instanceof ConfigError) throw invalid("config_invalid", "Configuration not valid", { invalid: shortened(o.reader ? shownProblems(o.reader, e.invalid) : e.invalid) });
    throw e;
  }
}

function shownProblems(r: Reader, list: { path: string; message: string }[]): { path: string; message: string }[] {
  const unread = new Set([...new Set(list.map((i) => i.path))].filter((p) => !(p in r.changes) && (p.startsWith("channels/") || p.startsWith("ops/email/")) && !readableConfig(r.snap, r.actor, p)));
  if (!unread.size) return list;
  const hidden = list.filter((i) => unread.has(i.path));
  // Still says what to do: a binding left from before routing is the move's to fix.
  const moved = hidden.some((i) => i.message.startsWith("ops.email moved to"));
  return [...list.filter((i) => !unread.has(i.path)), {
    path: "",
    message: `${hidden.length} problem${hidden.length === 1 ? "" : "s"} in configuration you cannot read${moved ? " (channels still bind email addresses with ops.email: an installation admin moves them with mue email move-routes)" : ""}: ask an installation admin`,
  }];
}

/** The routing table's warnings (ADR 0021), only for a reader of the table: they name its routes and channels. */
export function routeWarnings(snap: Snapshot, actor: Actor, next: Snapshot): string[] {
  return next.email && readableConfig(snap, actor, next.email.routes.file) ? next.email.routes.warnings : [];
}

/**
 * Configuration files are readable by admins (not an untrusted or capped claim), plus channel sources the reader can see
 * (ConfigView). `at` is the revision the path is read from: its governing channel is found there (as the tree was then),
 * and the current policy `snap` decides by that channel's ID, so a channel removed or moved since keeps its old sources
 * as hidden as it is now (admins only once the ID is gone). `created` names channels an open draft would create (absent
 * from `snap`): the current policy judges them as defined there instead.
 */
export function readableConfig(snap: Awaited<ReturnType<typeof active>>, actor: Actor, path: string, at: Awaited<ReturnType<typeof active>> = snap, created?: (id: string) => Channel | undefined): boolean {
  if (adminActor(snap, actor)) return true;
  // What a run's machine is made from (ADR 0029): every member and claim, as for policies.
  if (path.startsWith("environments/")) return true;
  if (path.startsWith("people/") || path.startsWith("hosts/") || path.startsWith("skills/") || path.startsWith("policies/")) return path.startsWith("people/teams") || path.startsWith("skills/") || path.startsWith("policies/");
  const m = /^channels\/(.+)\/[^/]+$/.exec(path);
  // The email routing table names channels, restricted ones included (ADR 0021): members see its routes through
  // email.status, filtered by what they may read.
  if (!m) return path.startsWith("ops/") && !path.startsWith("ops/email/");
  let dir = m[1]!;
  for (;;) {
    const id = at.byPath.get(dir);
    if (id) {
      const ch = snap.channels.get(id) ?? created?.(id);
      return !!ch && visible(snap, actor, ch);
    }
    // No channel governs this source in `at` (removed or never existed): admins only.
    if (!dir.includes("/")) return false;
    dir = dir.slice(0, dir.lastIndexOf("/"));
  }
}

/**
 * Refuse (422, as `validateBundle`) a schedule `owner:` that `next` names anew and that is a suspended person (ADR 0020):
 * suspension is live state, so the server checks it, not the compiler. One `cur` already names stays, as other members do.
 */
export async function checkScheduleOwners(q: Sql | Tx, cur: Snapshot, next: Snapshot): Promise<void> {
  const named = [...next.channels.values()].flatMap((ch) => (ch.ops.schedules ?? [])
    .filter((s) => s.owner !== undefined && cur.channels.get(ch.id)?.ops.schedules?.find((x) => x.id === s.id)?.owner !== s.owner)
    .map((s) => ({ path: ch.file, id: s.id, handle: s.owner!, member: next.byHandle.get(s.owner!) })));
  const ids = named.flatMap((n) => (n.member ? [n.member] : []));
  if (!ids.length) return;
  const off = new Set((await q<{ id: string }[]>`select id from members where id = any(${ids}) and disabled_at is not null`).map((r) => r.id));
  const bad = named.filter((n) => n.member && off.has(n.member)).map((n) => ({ path: n.path, message: `schedule ${n.id}: owner @${n.handle} is suspended` }));
  if (bad.length) throw invalid("config_invalid", "Configuration not valid", { invalid: bad });
}

/**
 * Refuse (422, as `validateBundle`) a sign-in provider that is another issuer than the one accounts were linked at under
 * its name (ADR 0030): a subject is unique at one issuer only, so another's would sign strangers in as these people. A
 * type fixes its issuer. Judged by the rows, revoked ones included, not the last revision: a provider taken out and put
 * back is the same one. Caller holds config_active exclusively; whoever links an account holds it shared.
 */
async function checkIssuers(t: Tx, next: Snapshot): Promise<void> {
  const invalidProviders: { path: string; message: string }[] = [];
  for (const p of next.sso.values()) {
    const [other] = await t<{ issuer: string }[]>`select issuer from member_identities where provider_id = ${p.id} and issuer <> ${p.issuer} limit 1`;
    if (other) invalidProviders.push({ path: "ops/installation.yaml", message: `auth.providers.${p.id}: people linked accounts of ${other.issuer} under this name, so it cannot become ${p.issuer}: give the new provider another name` });
  }
  if (invalidProviders.length) throw invalid("config_invalid", "Configuration not valid", { invalid: invalidProviders });
}

/** Insert and activate a revision, with its bounded consequences. Caller holds config_active exclusively. */
async function activate(ctx: Ctx, t: Tx, files: Files, actorId: string | null, parent: string | null, draftId: string | null, by?: { rule: ConfigRule; requestedBy: string }): Promise<string> {
  const id = newId("cf");
  const next = compile(id, files);
  const prev = parent ? await snapshotFor(ctx, parent, t) : null;
  await checkIssuers(t, next);
  // Every revision comes through here, and a merge only after `mayApply`: whoever changes people's files may read them.
  const shared = sharedEmails(next.members.values());
  if (shared.length) throw invalid("config_invalid", "Configuration not valid", { invalid: shared });
  await t`insert into config_revisions (id, parent_id, files, content_hash, actor_id, draft_id, rule, requested_by)
          values (${id}, ${parent}, ${t.json(files as never)}, ${contentHash(files)}, ${actorId}, ${draftId}, ${by?.rule ?? null}, ${by?.requestedBy ?? null})`;
  await t`insert into config_active (singleton, revision_id) values (1, ${id})
          on conflict (singleton) do update set revision_id = excluded.revision_id`;

  // Identities: members (an agent member is also its wrapper's identity, ADR 0002); channels anchor locking.
  const ids = [...next.members.keys()];
  if (ids.length) await t`insert into members (id) select unnest(${ids}::text[]) on conflict (id) do nothing`;
  if (prev) {
    const removed = [...prev.members.keys()].filter((m) => !next.members.has(m));
    if (removed.length) {
      // Whatever draft removed them. Their history (People audit) records it as a suspension, as it records a People remove.
      await cutOff(ctx, t, next, actorId, removed, "removed");
      // Runs staged for a removed member (ADR 0004) would never start: take them off, whatever draft removed them.
      await t`update threads set run_for = null, run_mode = null, run_at = null, run_by = null where run_for = any(${removed})`;
      // Their projects (ADR 0009, I-6), whatever their state, go to whoever merged the removal when that is a person in
      // the new configuration (not an agent merger), else to a person where one exists (`projectFallbackOwner`: the
      // default owner when a person, else the first human owner; `default_owner:` itself may be any member, D121);
      // through `handProject`, as transfer does, in this same transaction. No file names an owner.
      const handTo = actorId && next.members.get(actorId)?.kind === "human" ? actorId : projectFallbackOwner(next);
      if (handTo) {
        const handed = await t<{ id: string; lead_thread_id: string | null }[]>`
          select id, lead_thread_id from projects where owner_id = any(${removed}) order by id for update`;
        for (const p of handed) {
          await handProject(t, next, p, handTo);
          await emit(t, { kind: "project.transferred", actor_id: actorId, payload: { project_id: p.id, to: handTo, removed: true } });
        }
      }
    }
  }
  const chIds = [...next.channels.keys()];
  if (chIds.length) await t`insert into channels (id) select unnest(${chIds}::text[]) on conflict (id) do update set retired_at = null`;
  // Lead threads (ADR 0009) of projects without a `lead_channel:` live in the leads channel: when `leads:` names
  // another one, they move to it, so the old one can then be removed. Without `leads:` they stay where they are, and
  // that channel cannot go. A project's own lead channel is its project.yaml's: its thread moves on a write.
  // Only an actual change of `leads:` moves, and only the threads that followed the old one (all default-following
  // ones when there was none): a thread whose `lead_channel:` removal was not moved stays where it is.
  const leadsId = next.installation.leads ? resolveChannelRef(next, "", next.installation.leads) : null;
  const prevLeadsId = prev?.installation.leads ? resolveChannelRef(prev, "", prev.installation.leads) : null;
  if (leadsId && leadsId !== prevLeadsId) {
    const moved = await t<{ id: string; lineage_id: string; channel_id: string }[]>`
      update threads x set channel_id = ${leadsId}, version = x.version + 1, updated_at = now()
      from threads o where x.id = o.id and x.lead_of is not null and x.channel_id <> ${leadsId}
        and (${prevLeadsId}::text is null or x.channel_id = ${prevLeadsId})
        and not exists (select 1 from projects p where p.lead_thread_id = x.id and p.lead_channel is not null)
      returning x.id, x.lineage_id, o.channel_id`;
    for (const m of moved) {
      await emit(t, { kind: "lead.moved", thread_id: m.id, lineage_id: m.lineage_id, channel_id: leadsId, actor_id: actorId, payload: { from: m.channel_id } });
    }
  }
  if (prev) {
    const gone = [...prev.channels.keys()].filter((c) => !next.channels.has(c));
    if (gone.length) {
      const [busy] = await t<{ n: number }[]>`select count(*)::int n from threads where channel_id = any(${gone}) and state in ('blocked','ready','claimed','waiting')`;
      if ((busy?.n ?? 0) > 0) throw conflict("channel_has_work", "A removed channel still has unfinished threads", { hint: "Finish, cancel or migrate them first, or hide the channel instead." });
      const [leads] = await t<{ n: number }[]>`select count(*)::int n from threads where channel_id = any(${gone}) and lead_of is not null`;
      if ((leads?.n ?? 0) > 0) throw conflict("channel_has_work", "A removed channel still holds project lead threads", { hint: "Point those projects' lead_channel: (projects/<slug>/project.yaml) at another channel, or name another channel in leads: (ops/installation.yaml) for projects without one: their lead threads in the current leads: channel move there." });
      // Live pins keep their static routes (successors and fallbacks) until they drain.
      const pins = await t<{ config_rev: string; channel_id: string }[]>`
        select distinct config_rev, channel_id from threads where state in ('blocked','ready','claimed','waiting')`;
      for (const pin of pins) {
        const ps = await snapshotFor(ctx, pin.config_rev, t);
        const ch = ps.channels.get(pin.channel_id);
        if (!ch) continue;
        const routes = Object.values(ch.process.exits ?? {}).flatMap((e) => (e.create ?? []).map((c) => c.channel)).filter((c) => !c.startsWith("fields."));
        if (ch.process.on_error) routes.push(ch.process.on_error.channel);
        const hit = routes.map((r) => resolveChannelRef(ps, ch.path, r)).find((id) => id && gone.includes(id));
        if (hit) throw conflict("channel_routed", `Unfinished work in ${ch.path} still routes to ${ps.channels.get(hit)?.path}`, { hint: "Let that work finish first, or hide the channel instead." });
      }
      await t`update channels set retired_at = now() where id = any(${gone})`;
    }
  }
  // A router never holds a thread (ADR 0008): a channel with unfinished work cannot become one.
  const routers = [...next.channels.values()].filter((c) => c.experiment).map((c) => c.id);
  if (routers.length) {
    const [busy] = await t<{ n: number }[]>`select count(*)::int n from threads where channel_id = any(${routers}) and state in ('blocked','ready','claimed','waiting')`;
    if ((busy?.n ?? 0) > 0) throw conflict("router_has_work", "A channel with unfinished threads cannot become an experiment router", { hint: "Finish, cancel or migrate them first, or make a new channel the router." });
    const [leads] = await t<{ n: number }[]>`select count(*)::int n from threads where channel_id = any(${routers}) and lead_of is not null`;
    if ((leads?.n ?? 0) > 0) throw conflict("router_has_work", "A channel that holds project lead threads cannot become an experiment router", { hint: "Point those projects' lead_channel: at another channel, or name another channel in leads:, first; or make a new channel the router." });
  }
  // Reroutes (ADR 0023) stay on top of the new revision, but for one its channel no longer takes.
  const live = await settleReroutes(ctx, t, next, actorId);
  // Run overrides (ADR 0023) end where a channel now refuses them, on threads of any pin; a claimed or finished thread keeps the run it has.
  const denied = (sn: Snapshot | null, chId: string) => sn?.channels.get(chId)?.ops.run_override === "deny";
  await endOverrides(ctx, t, live, chIds.filter((c) => denied(next, c) && !denied(prev, c)), actorId);
  // Effective priority is a scheduling cache: refresh it where a channel's priority changed.
  for (const ch of next.channels.values()) {
    if (prev && prev.channels.get(ch.id)?.ops.priority === ch.ops.priority) continue;
    await t`update threads set eff_prio = ${ch.ops.priority} where channel_id = ${ch.id} and priority is null and state in ('blocked','ready','waiting')`;
  }
  for (const ch of live.channels.values()) await syncSlots(t, ch);
  await emit(t, { kind: "config.activated", actor_id: actorId, payload: { rev: id, parent, draft_id: draftId, ...(by ? { rule: by.rule, requested_by: by.requestedBy } : {}) } });
  ctx.snapshots.set(id, next);
  return id;
}

/**
 * What Mue changes in the configuration itself, on nobody's authority: `people.own_agent` makes a person's own agent (ADR
 * 0027), `people.sso_join` adds who a `domain_auto` tenant lets in (ADR 0030).
 */
export type ConfigRule = "people.own_agent" | "people.sso_join";

/**
 * A revision Mue makes itself under a named rule, asked for by member `requestedBy`: only new files, so it never changes
 * what someone wrote, and history shows the rule and who asked, with no actor. `within` runs in its transaction before
 * activation. Refused (`config_moved`) when the configuration changed meanwhile; the caller tries again.
 */
export async function applyRule(ctx: Ctx, by: { rule: ConfigRule; requestedBy: string }, added: Files, within: (t: Tx) => Promise<void>): Promise<string> {
  const cur = configOf(await active(ctx));
  validatePaths(added);
  checkExpect(cur, Object.fromEntries(Object.keys(added).map((p) => [p, "absent" as const])));
  const files = applyChanges(cur.files, added);
  validateBundle(files, { prior: cur });
  return tx(ctx.sql, async (t) => {
    const [a] = await t<{ revision_id: string }[]>`select revision_id from config_active for update`;
    if (a?.revision_id !== cur.rev) throw conflict("config_moved", "Configuration changed during apply; retry");
    await within(t);
    return activate(ctx, t, files, null, cur.rev, null, by);
  });
}

/** First boot only: install a bundle as the first revision. */
export async function bootstrap(ctx: Ctx, files: Files): Promise<string> {
  validateBundle(files);
  return tx(ctx.sql, async (t) => {
    const [cur] = await t<{ revision_id: string }[]>`select revision_id from config_active for update`;
    if (cur) return cur.revision_id;
    return activate(ctx, t, files, null, null, null);
  });
}

// ---- drafts -----------------------------------------------------------------------------------

export type Changes = Record<string, string | null>;
/**
 * Per path, what a draft expects to find there before it applies: `absent` makes the change create-only; `unchanged`
 * (stored by the server for a move, ADR 0007) means the file, or no file under the folder (`channels/a/`), was added,
 * removed or changed since the draft's base.
 */
export type Expect = Record<string, "absent" | "unchanged">;

export function diffHash(changes: Changes): string {
  return sha256(canonical(changes));
}

export function applyChanges(base: Files, changes: Changes): Files {
  const out: Files = { ...base };
  for (const [p, v] of Object.entries(changes)) {
    if (v === null) delete out[p];
    else out[p] = v;
  }
  return out;
}

export interface DraftRow {
  id: string;
  base_rev: string;
  version: number;
  files: Changes;
  diff_hash: string;
  title: string;
  created_by: string;
  status: string;
  applied_rev: string | null;
  expect: Expect;
}

/** Configuration changes come from trusted principals only; a claim on untrusted input proposes nothing. */
export function configActor(actor: Actor): string {
  if (actor.untrusted) throw forbidden("an untrusted claim cannot change configuration");
  return actor.memberId;
}

/**
 * A caller's `expect` may name only `absent`, and only for a path the draft writes, so an expectation never tells a
 * caller whether content they did not touch changed. `server` is for drafts the server works out itself (a move,
 * ADR 0007): the revision they were computed from, and the folders and files they read, stored as `unchanged`.
 */
export async function createDraft(ctx: Ctx, by: string | Actor, changes: Changes, title: string, expect: Expect = {}, server?: { base: Snapshot; unchanged: string[] }): Promise<DraftRow> {
  const actorId = typeof by === "string" ? by : configActor(by);
  validatePaths(changes);
  for (const [p, e] of Object.entries(expect)) {
    if (e !== "absent") throw invalid("bad_expect", `expect '${p}': only 'absent' is supported`);
    if (!(p in changes)) throw invalid("bad_expect", `expect '${p}': the draft does not change that path`);
  }
  const base = configOf(server?.base ?? await active(ctx));
  // Before validation, so a refused create says nothing about what is there.
  checkExpect(base, expect);
  await checkScheduleOwners(ctx.sql, base, validateBundle(applyChanges(base.files, changes), { prior: base, ...(await readerOf(ctx, by, changes)) }));
  const stored: Expect = { ...expect };
  for (const p of server?.unchanged ?? []) stored[p] ??= "unchanged";
  const id = newId("cd");
  const [row] = await ctx.sql<DraftRow[]>`
    insert into config_drafts (id, base_rev, files, diff_hash, title, created_by, expect)
    values (${id}, ${base.rev}, ${ctx.sql.json(changes as never)}, ${diffHash(changes)}, ${title}, ${actorId}, ${ctx.sql.json(stored as never)}) returning *`;
  return { ...row!, version: Number(row!.version) };
}

/** A draft's author as a `Reader` when given as an actor (a refusal then names only what they may read). */
async function readerOf(ctx: Ctx, by: string | Actor, changes: Changes): Promise<{ reader?: Reader }> {
  return typeof by === "string" ? {} : { reader: { snap: await active(ctx), actor: by, changes } };
}

/**
 * A caller-chosen draft base (`base_rev`): an existing revision no newer than the active one. A draft worked out from
 * files read at that revision is based on it, so merging refuses with `draft_conflict` once a file it touches changed
 * since, instead of overwriting the change.
 */
export async function draftBase(ctx: Ctx, rev: string): Promise<Snapshot> {
  const cur = configOf(await active(ctx));
  if (rev === cur.rev) return cur;
  const n = await revisionNumber(ctx.sql, rev);
  if (!n || n > await revisionNumber(ctx.sql, cur.rev)) throw invalid("bad_base_rev", `base_rev '${rev}' is not a configuration revision at or before the active one`);
  return snapshotFor(ctx, rev);
}

export async function updateDraft(ctx: Ctx, by: string | Actor, id: string, expectedVersion: number, changes: Changes): Promise<DraftRow> {
  const actorId = typeof by === "string" ? by : configActor(by);
  validatePaths(changes);
  const d = await getDraft(ctx, id);
  if (d.created_by !== actorId) throw forbidden("only the draft's author edits it");
  const base = await snapshotFor(ctx, d.base_rev);
  const merged = { ...d.files, ...changes };
  checkText(merged); // a draft from before the check may hold anything
  checkYamlSize(merged);
  await checkScheduleOwners(ctx.sql, base, validateBundle(applyChanges(base.files, merged), { prior: base, ...(await readerOf(ctx, by, merged)) }));
  const [row] = await ctx.sql<DraftRow[]>`
    update config_drafts set files = ${ctx.sql.json(merged as never)}, diff_hash = ${diffHash(merged)}, version = version + 1
    where id = ${id} and version = ${expectedVersion} and status = 'open' returning *`;
  if (!row) throw conflict("draft_changed", "The draft changed or closed; reload it");
  return { ...row, version: Number(row.version) };
}

export async function getDraft(ctx: Ctx, id: string, q: Sql | Tx = ctx.sql): Promise<DraftRow> {
  const [d] = await q<DraftRow[]>`select * from config_drafts where id = ${id}`;
  if (!d) throw notFound("draft");
  return { ...d, version: Number(d.version) };
}

/** A create-only path that exists answers 409 `path_exists`, naming the path and nothing of its content. */
function checkExpect(snap: Snapshot, expect: Expect): void {
  for (const [p, e] of Object.entries(expect)) {
    if (e === "absent" && snap.files[p] !== undefined) throw conflict("path_exists", `${p} already exists`, { path: p, hint: "Pick another path." });
  }
}

/**
 * A folder (`channels/a/`) or file expected unchanged since the draft's base that changed answers 409 `draft_conflict`,
 * naming nothing: a server-built guard can cover a file the merger may not read (ADR 0007).
 */
function checkUnchanged(cur: Snapshot, base: Snapshot, expect: Expect): void {
  if (cur.rev === base.rev) return;
  const at = (s: Snapshot, p: string) => canonical(Object.entries(s.files).filter(([f]) => (p.endsWith("/") ? f.startsWith(p) : f === p)).sort(([a], [b]) => a.localeCompare(b)));
  for (const [p, e] of Object.entries(expect)) {
    if (e === "unchanged" && at(cur, p) !== at(base, p)) throw conflict("draft_conflict", "Configuration this draft was worked out from changed since it was made", { hint: "Recreate the draft from the current configuration." });
  }
}

/**
 * The most text one file read as YAML may hold in a change, and all of them together. An installation of 137 such files
 * has 139 KB in all, 3 KB in its largest. With the refusals in domain/config-yaml.ts this limits what the hostile files we
 * know of cost; it promises no time, and does not bound a whole compile (a long chain of managers is still slow).
 */
const MAX_YAML = 256 * 1024;
const MAX_CHANGE_YAML = 1024 * 1024;
/** The longest path of a file in a change: looking for the channel above one reads each shorter path whole. */
const MAX_PATH = 500;

/** The `files` of a request as changes: each one's text, or null to delete it. Anything else is a 400, before a compiler reads it. */
export function sentChanges(files: unknown): Changes {
  if (files === undefined || files === null) return {};
  if (typeof files !== "object" || Array.isArray(files)) throw new Problem(400, "bad_file", "files maps each configuration path to its text, or null to delete it");
  const long = Object.keys(files).filter((p) => p.length > MAX_PATH);
  if (long.length) {
    throw invalid("bad_path", `A configuration path is at most ${MAX_PATH} characters`, {
      invalid: shortened(long.map((path) => ({ path, message: `the path is ${path.length} characters: at most ${MAX_PATH}` }))),
    });
  }
  checkText(files);
  checkYamlSize(files);
  return files;
}

function checkText(files: object): asserts files is Changes {
  const wrong = Object.entries(files).filter(([, v]) => v !== null && typeof v !== "string");
  if (wrong.length) {
    throw new Problem(400, "bad_file", "A configuration file is text, or null to delete it", {
      invalid: wrong.map(([path, v]) => ({ path, message: `the file's content must be a string (got ${Array.isArray(v) ? "a list" : typeof v === "object" ? "an object" : `a ${typeof v}`})` })),
    });
  }
}

/** Drafts the server writes itself are not held to these: an oversized file kept from before can still be edited by its own verbs. */
function checkYamlSize(changes: Changes): void {
  const kb = (n: number) => `${Math.ceil(n / 1024)} KB`;
  const wrong: { path: string; message: string }[] = [];
  let all = 0;
  for (const [path, text] of Object.entries(changes)) {
    // Every file the compiler reads as YAML: a lead template's front matter too.
    if (text === null || !(path.endsWith(".yaml") || path.startsWith("policies/leads/"))) continue;
    const size = Buffer.byteLength(text);
    all += size;
    if (size > MAX_YAML) wrong.push({ path, message: `the file is ${kb(size)}: a configuration file is at most ${kb(MAX_YAML)}` });
  }
  if (!wrong.length && all > MAX_CHANGE_YAML) wrong.push({ path: "", message: `the YAML files changed are ${kb(all)} together: at most ${kb(MAX_CHANGE_YAML)} in one change, so split it` });
  if (wrong.length) throw invalid("config_invalid", "Configuration not valid", { invalid: wrong });
}

function validatePaths(changes: Changes): void {
  for (const p of Object.keys(changes)) {
    if (!validConfigPath(p)) {
      throw invalid("bad_path", `invalid configuration path '${p}'`);
    }
  }
}

/**
 * Who may apply a change set: installation admins anything but
 * owner changes; owners everything; channel admins files of their subtree, minus installation keys;
 * every member their own attention file. `who` is the revision that says who the actor is (their role, membership and
 * grants, and whether a claim's role is capped, ADR 0013); `base` and `next` say what the change does. They differ for
 * a merge: who by the current revision, what by the draft as it was made.
 */
export function mayApply(base: Snapshot, next: Snapshot, actor: Actor, changes: Changes, who: Snapshot = base): { ok: true } | { ok: false; why: string; ch?: Channel } {
  // As configured: a reroute (ADR 0023) is no part of what a change is compared with.
  [base, next, who] = [configOf(base), configOf(next), configOf(who)];
  for (const p of Object.keys(changes)) {
    const m = /^people\/members\/(.+)\.yaml$/.exec(p);
    if (!m) continue;
    const before = base.byHandle.get(m[1]!);
    const after = next.byHandle.get(m[1]!);
    // An established identity is never reassigned (credentials and history hang off it).
    if (before && after && before !== after) return { ok: false, why: `@${m[1]}'s member ID cannot change` };
    const owner = (before && base.members.get(before)?.role === "owner") || (after && next.members.get(after)?.role === "owner");
    if (owner && !ownerActor(who, actor)) return { ok: false, why: "owner changes need an owner" };
  }
  // Whoever sits above an owner holds its read, post, reply and claim (ADR 0004, 0005): moving an
  // owner in the org graph is an owner change, whichever file draws the line.
  if (!ownerActor(who, actor)) {
    const above = (s: Snapshot, id: string) => [...s.reports].filter(([, below]) => below.includes(id)).map(([up]) => up).sort().join(",");
    const owners = new Set([...base.members.values(), ...next.members.values()].filter((m) => m.role === "owner").map((m) => m.id));
    for (const id of owners) {
      if (above(base, id) !== above(next, id)) return { ok: false, why: `owner changes need an owner: who is above @${(next.members.get(id) ?? base.members.get(id))!.handle} would change` };
    }
  }
  // An address on a member's file signs its holder in as them (ADR 0030), which outlives a claim or wake as a ticket does:
  // only a member's own session changes one (`issueTicketAs`, ADR 0013). By member ID, so a renamed file is no change.
  // Said to administrators alone: anyone else is refused below, without learning whether the addresses they wrote are the member's.
  if (adminActor(who, actor) && !ownSession(actor)) {
    const emails = (s: Snapshot, id: string) => canonical([...(s.members.get(id)?.emails ?? [])].sort());
    for (const m of next.members.values()) {
      if (emails(base, m.id) !== emails(next, m.id)) return { ok: false, why: `@${m.handle}'s \`emails\` sign them in, so they are changed from a member's own session, never from a claim or a lead session` };
    }
  }
  // Who a sign-in provider lets in, and the values only Mue uses, its client's among them (ADR 0030): a claim that could change
  // either would open a door that outlives it, or have a stored value handed to a run. A person's, in their own session.
  if (adminActor(who, actor) && !(ownSession(actor) && who.members.get(actor.memberId)?.kind === "human")) {
    const providers = (s: Snapshot) => canonical([...s.sso.values()].map((p) => ({ ...p, tenants: [...p.tenants] })).sort((a, b) => (a.id < b.id ? -1 : 1)));
    if (providers(base) !== providers(next)) return { ok: false, why: "`auth.providers` says who signs in here, so a person who administers Mue changes it from their own session, never an agent, a claim or a lead session" };
    for (const name of new Set([...base.secrets.keys(), ...next.secrets.keys()])) {
      const was = base.secrets.get(name), now = next.secrets.get(name);
      if ((was?.delivery === "server" || now?.delivery === "server") && canonical(was ?? null) !== canonical(now ?? null)) {
        return { ok: false, why: `secret '${name}' is Mue's own (\`delivery: server\`), so a person who administers Mue changes it from their own session, never an agent, a claim or a lead session` };
      }
    }
  }
  // Remotes send repository history off the server: owners only.
  if (Object.keys(changes).includes("repos.yaml") && !ownerActor(who, actor)) return { ok: false, why: "remotes (repos.yaml) are owner changes" };
  if (adminActor(who, actor)) return { ok: true };
  const me = who.members.get(actor.memberId);
  for (const p of Object.keys(changes)) {
    if (me && p === `people/attention/${me.handle}.yaml`) continue;
    const m = /^channels\/(.+)\/[^/]+$/.exec(p);
    if (!m) return { ok: false, why: `${p} needs an installation admin` };
    // The nearest existing channel at or above the file's directory must be one the actor administers: the one in
    // `base` and, when `who` is a later revision, the one there too (a sub-channel added or a channel moved since).
    const ch = nearestChannel(base, m[1]!);
    const now = ch && who.channels.get(ch.id);
    const there = nearestChannel(who, m[1]!);
    if (!now || !there || !isChannelAdmin(who, actor, now) || !isChannelAdmin(who, actor, there)) {
      return { ok: false, why: `${p} is outside a subtree you administer`, ...(now && !isChannelAdmin(who, actor, now) ? { ch: now } : there ? { ch: there } : {}) };
    }
  }
  // A base a file names anew lies in a subtree the actor administers: what it holds becomes theirs to read. A channel
  // that extended it before still may, at a new path too (a move keeps its base).
  for (const [p, text] of Object.entries(changes)) {
    const to = extendsOf(p, text);
    const was = base.channels.get(next.byPath.get(/^channels\/(.+)\/channel\.yaml$/.exec(p)?.[1] ?? "") ?? "");
    if (to === null || to === extendsOf(p, base.files[p] ?? null) || (was && to === extendsOf(was.file, base.files[was.file] ?? null))) continue;
    const ch = to.startsWith("channels/") ? nearestChannel(who, dirname(to).slice("channels/".length)) : undefined;
    if (!ch || !isChannelAdmin(who, actor, ch)) return { ok: false, why: `${p}: extends names a base outside a subtree you administer` };
  }
  // A refusal names a channel only to someone who may read it.
  const named = (ch: Channel) => {
    const s = who.channels.has(ch.id) ? who : next;
    return can(s, actor, "read", s.channels.get(ch.id) ?? ch) ? `#${ch.path}` : "a channel you cannot read";
  };
  // One rule, on what the change does rather than where its files live: every channel whose compiled form changes is
  // one the actor administers, by `who` and by `base`, or new in a subtree it administers. A base, a shared prompt or a
  // parent's keys reach every channel that reads them: a restricted sub-channel, or a channel outside that extends a base.
  const administers = (id: string) => {
    const b = base.channels.get(id), w = who.channels.get(id);
    return !!b && !!w && isChannelAdmin(base, actor, b) && isChannelAdmin(who, actor, w);
  };
  for (const id of new Set([...base.channels.keys(), ...next.channels.keys()])) {
    const b = base.channels.get(id), n = next.channels.get(id);
    if (compiledForm(base, b) === compiledForm(next, n)) continue;
    // A new channel: the nearest channel at or above its path, as the draft was made and now, as for its files.
    const made = n && nearestChannel(base, n.path), now = n && nearestChannel(who, n.path);
    if (b ? administers(id) : made && now && administers(made.id) && isChannelAdmin(who, actor, now)) continue;
    return { ok: false, why: `this change would alter ${named((n ?? b)!)}, which you do not administer`, ...(who.channels.has(id) ? { ch: who.channels.get(id)! } : {}) };
  }
  // On the channels it administers, installation-scoped keys stay with installation admins.
  const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);
  for (const after of next.channels.values()) {
    // A channel is compared with itself in `base`, else with the channel that was at its path (a new id
    // in place), else with what it would inherit from the nearest `base` channel above it: the one that
    // authorised its path. Never with its parent in `next`, which the same draft may have removed.
    const was = base.channels.get(after.id) ?? base.channels.get(base.byPath.get(after.path) ?? "");
    const before = was ?? baseline(base, after.path);
    // What runs on agent hosts and what the prompt reads (a script's process.script spawns on the host with its env).
    for (const k of PROCESS_KEYS) {
      if (!same(was?.process[k], after.process[k])) return { ok: false, why: `process.${k} is an installation-admin key: ask an installation admin to change ${named(after)}'s` };
    }
    // A schedule's swarm block names the person who owns the swarms its runs start, and their limit (ADR 0017, N4):
    // adding or changing one is an installation admin's. Removing one is not. It is judged against the block approved for
    // this (channel id, schedule id) only, never by path: a new channel id at a moved channel's old path is a new grant.
    const approved = base.channels.get(after.id);
    // Work for a person's own agent (ADR 0027) runs on their machine: a grant that names it, or a team it is in, is an
    // installation admin's, on this channel id as a schedule's block is, also one a new sub-channel inherits.
    for (const m of next.members.values()) {
      if (m.own_agent_of === undefined) continue;
      if ((["work", "overflow"] as const).some((k) => holds(next, m.id, k, after) && !(approved && holds(base, m.id, k, approved)))) {
        return { ok: false, why: `@${m.handle} is @${m.own_agent_of}'s own agent: only an installation admin gives it work or overflow in ${named(after)}` };
      }
    }
    for (const sc of after.ops.schedules ?? []) {
      if (sc.swarm && !same(approved?.ops.schedules?.find((x) => x.id === sc.id)?.swarm, sc.swarm)) {
        return { ok: false, why: `ops.schedules[].swarm is an installation-admin key: ask an installation admin to change ${named(after)}'s` };
      }
      // Whose compute a schedule's runs spend (ADR 0020): naming an owner, on a new schedule id or in place of another, is an
      // installation admin's. A schedule without one is the default owner's, however it got there (added, renamed, or its
      // owner dropped), so leaving it out is free, as a channel admin's schedules always were.
      if (sc.owner !== undefined && approved?.ops.schedules?.find((x) => x.id === sc.id)?.owner !== sc.owner) {
        return { ok: false, why: `ops.schedules[].owner is an installation-admin key: ask an installation admin to change ${named(after)}'s` };
      }
    }
    if (was?.process.script && scriptText(base, was) !== scriptText(next, after)) {
      return { ok: false, why: `${named(after)}'s script runs on agent hosts: only an installation admin changes it` };
    }
    // The same keys may resolve to other files once the channel moves: those stay in its own folder.
    const assets = assetPaths(after);
    if (was && !same(assetPaths(was), assets) && assets.some((a) => !a.startsWith(`${dirname(after.file)}/`))) {
      return { ok: false, why: `${named(after)} would read a prompt, policy or script outside its own folder` };
    }
    // A route the change adds (by the channel it reaches) needs post there (ADR 0013): routes already there stay.
    const had = new Set(was && base.channels.has(after.id) ? routedTo(base, was) : []);
    for (const id of routedTo(next, after)) {
      const target = had.has(id) ? undefined : (who.channels.get(id) ?? next.channels.get(id));
      if (target && !mayPost(who.channels.has(id) ? who : next, actor, target)) {
        return { ok: false, why: `${named(after)} would start threads in ${named(target)}, where you may not post` };
      }
    }
    const widenedSecrets = after.secretNames.some((n) => !(before?.secretNames ?? []).includes(n));
    if (widenedSecrets || !same(before?.capabilities ?? [], after.capabilities) || !same(before?.ops.hooks, after.ops.hooks) || !same(before?.ops.email, after.ops.email)
      || !same(before?.ops.agents, after.ops.agents) || (before?.sensitive && !after.sensitive)
      // An owner's or admin's claim acts with its role only in a restricted channel (ADR 0013): a channel admin who could
      // set it would hand that role to every such claim there, its own included.
      || !!before?.restricted !== after.restricted) {
      return { ok: false, why: "capabilities, added secrets, hooks, email, agents, sensitive and restricted are installation-admin keys" };
    }
  }
  return { ok: true };
}

/** The process keys that say what runs and what it reads: installation-admin keys (mayApply). */
const PROCESS_KEYS = ["script", "run", "prompt", "policy"] as const;

/** The files a channel's prompt, policies and script resolve to, as compile reads them. */
function assetPaths(ch: Channel): string[] {
  const p = ch.process;
  return [p.prompt, ...(p.policy ?? []), p.script].filter((r): r is string => !!r).map((r) => joinPath(dirname(ch.file), r));
}

/**
 * What a channel is once compiled, wherever it lives: the channel minus its path and file, the text of every file its
 * prompt, policies and script resolve to, and the channels its routes resolve to. Null when there is none.
 */
function compiledForm(snap: Snapshot, ch: Channel | undefined): string | null {
  return ch ? canonical([{ ...ch, path: null, file: null }, assetPaths(ch).map((a) => snap.files[a] ?? null), routeTargets(snap, ch)]) : null;
}

/** A script channel's script, as its host runs it. */
function scriptText(snap: Snapshot, ch: Channel): string | undefined {
  return ch.process.script ? snap.files[joinPath(dirname(ch.file), ch.process.script)] : undefined;
}

/** The base a configuration file's `extends` names, resolved (`!` when it does not resolve), or null when it names none. */
function extendsOf(path: string, text: string | null): string | null {
  if (text === null || !/^channels\/.+\.yaml$/.test(path)) return null;
  try {
    const raw = parseYaml(text) as unknown;
    const to = raw && typeof raw === "object" ? (raw as Record<string, unknown>)["extends"] : undefined;
    return typeof to === "string" ? joinPath(dirname(path), to) : null;
  } catch {
    return "!";
  }
}

/**
 * Every channel a channel starts threads in without a poster choosing it: its static successors and `on_error`
 * (`routeTargets`; an out label is already its router's `out.to`), and a router's arms and `out.to`.
 */
function routedTo(snap: Snapshot, ch: Channel): string[] {
  const ids = routeTargets(snap, ch).filter((id): id is string => !!id);
  if (ch.experiment) ids.push(...ch.experiment.arms.map((a) => a.channelId), ch.experiment.toId);
  return [...new Set(ids)];
}

/** The nearest channel at or above `dir`. */
function nearestChannel(snap: Snapshot, dir: string): Channel | undefined {
  let id: string | undefined;
  while (dir && !(id = snap.byPath.get(dir))) dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
  return id ? snap.channels.get(id) : undefined;
}

/**
 * The `base` channel at `path`, or, when there is none, what a channel there inherits from the nearest one
 * above it with no keys of its own: its secrets, agents, sensitive and restricted (the channel that authorised the path).
 */
function baseline(base: Snapshot, path: string): Pick<Channel, "secretNames" | "capabilities" | "sensitive" | "restricted"> & { ops: Pick<Channel["ops"], "agents" | "hooks" | "email"> } | undefined {
  const ch = nearestChannel(base, path);
  if (!ch || ch.path === path) return ch;
  return { secretNames: ch.secretNames, capabilities: [], ops: ch.ops.agents ? { agents: ch.ops.agents } : {}, sensitive: ch.sensitive, restricted: ch.restricted };
}

/**
 * Merge a draft: rebase cleanly onto an advanced base when the touched files are unchanged there,
 * validate, check authority, activate. `approvedBy` set when an approval carries the authority. The merger's claim, when
 * it acts on one (`admissionOf`: a claim token's, or the wake elevating a lead session): a lead's wake merges only while
 * it is admitted, ordered with any revocation.
 * `within` runs in the merge's transaction, under the exclusive `config_active` lock and before activation, with the
 * revision the merge replaces: live state the merge depends on is checked and changed there, and its refusal applies nothing.
 */
export async function mergeDraft(ctx: Ctx, actor: Actor, id: string, expectedVersion: number, expectedHash: string, within?: (t: Tx, cur: Snapshot) => Promise<void>): Promise<{ rev: string; warnings?: string[] }> {
  const actorId = configActor(actor);
  const claimId = admissionOf(actor);
  const d = await getDraft(ctx, id);
  if (d.status !== "open") throw conflict("draft_closed", `draft is ${d.status}`);
  if (d.version !== expectedVersion || d.diff_hash !== expectedHash) throw conflict("draft_changed", "The draft changed since you reviewed it");
  checkText(d.files); // a draft from before the check may hold anything
  const base = await snapshotFor(ctx, d.base_rev);
  const cur = configOf(await active(ctx));
  // One authority gate before anything that compares revisions: who the merger is by the current revision, what the
  // draft changes by the draft as it was made. Someone who may not merge it learns nothing from the answer about what
  // changed since, in files they may not read (a touched file, a move's guards, ADR 0007).
  const reader: Reader = { snap: cur, actor, changes: d.files };
  const made = mayApply(base, validateBundle(applyChanges(base.files, d.files), { prior: base, reader }), actor, d.files, cur);
  if (!made.ok) throw refuse(cur, actor, made.why, made.ch);
  // Against the revision this merge replaces; the transaction below refuses if that moved.
  checkExpect(cur, d.expect ?? {});
  for (const p of Object.keys(d.files)) {
    if (cur.files[p] !== base.files[p]) throw conflict("draft_conflict", `${p} changed since the draft's base`, { hint: "Recreate the draft from the current configuration." });
  }
  checkUnchanged(cur, base, d.expect ?? {});
  const files = applyChanges(cur.files, d.files);
  const next = validateBundle(files, { prior: cur, reader });
  const auth = mayApply(cur, next, actor, d.files);
  if (!auth.ok) throw refuse(cur, actor, auth.why, auth.ch);
  await checkScheduleOwners(ctx.sql, cur, next);
  return tx(ctx.sql, async (t) => {
    const [a] = await t<{ revision_id: string }[]>`select revision_id from config_active for update`;
    if (a?.revision_id !== cur.rev) throw conflict("config_moved", "Configuration changed during apply; retry");
    // Under the exclusive lock, `cur` is the configuration this merge replaces, and every project sync (shared lock) that
    // could end the lead's admission has committed or waits: a revocation is never followed by a merge it should stop.
    if (claimId && !(await claimMayAct(t, cur, claimId))) throw leadGone();
    const [locked] = await t<{ status: string; version: string }[]>`select status, version from config_drafts where id = ${id} for update`;
    if (locked?.status !== "open" || Number(locked.version) !== expectedVersion) throw conflict("draft_changed", "The draft changed");
    // A change that caps a lead (an agent lead made owner or admin, its lead channel unrestricted or `leads:` moving it
    // to one) says so: the leads capped before this merge's changes and after them, both read here, after against the
    // revision it activates. Each in its own savepoint: a failure costs the warning, never the merge.
    const before = await quietly(t, async (sp) => new Set((await cappedLeads(sp, cur)).map((w) => w.slug)));
    await within?.(t, cur);
    const rev = await activate(ctx, t, files, actorId, cur.rev, id);
    await t`update config_drafts set status = 'applied', applied_rev = ${rev} where id = ${id}`;
    await t`update questions set answered_at = now(), answered_via = 'closed', answer = 'applied'
            where answered_at is null and pattern = 'approval' and action->>'draft_id' = ${id}`;
    const leads = before ? (await quietly(t, async (sp) => leadsCappedBy(sp, before, await snapshotFor(ctx, rev, sp), actor))) ?? [] : [];
    const warnings = [...promotedWithoutRestrictedWork(cur, next), ...leads, ...ownerRunWarnings(next), ...routeWarnings(cur, actor, next)];
    return { rev, ...(warnings.length ? { warnings } : {}) };
  });
}

/**
 * Agents a change makes owner or admin whose `work` grants name no restricted channel (ADR 0013):
 * their claims act as a member everywhere, so the promotion gives their work nothing. Said at the merge that makes it.
 */
export function promotedWithoutRestrictedWork(cur: Snapshot, next: Snapshot): string[] {
  return [...next.members.values()].flatMap((m) => {
    if (m.kind !== "agent" || !isAdmin(next, m.id) || isAdmin(cur, m.id)) return [];
    const work = workChannels(next, m.id);
    if (!work.length || work.some((ch) => ch.restricted)) return [];
    return [`@${m.handle} is now ${m.role === "owner" ? "an owner" : "an admin"}, but none of the channels it works in is restricted: its claims act there as a member.`];
  });
}

/**
 * What `runs_on: owner` channels (ADR 0020) put on personal machines, said at validate and at merge; advisory, never a
 * refusal. S3: a secret such a channel requests is env-delivered to every agent that works it, on its person's machine,
 * so a `use` grant wider than named members (`member:`) reaches everyone's workstation. S4: a personal agent's claim
 * token and secrets sit on its person's disk, so its person has its rights: it should never read, work or use a secret
 * its person does not.
 */
export function ownerRunWarnings(snap: Snapshot): string[] {
  const owned = [...snap.channels.values()].filter((ch) => ch.ops.runs_on === "owner");
  if (!owned.length) return [];
  const out: string[] = [];
  for (const ch of owned) {
    for (const name of ch.process.secrets ?? []) {
      const wide = (snap.secrets.get(name)?.grants?.use ?? []).filter((p) => !p.startsWith("member:"));
      if (wide.length) out.push(`#${ch.path} runs on the owner's agents and requests secret ${name}, whose use grant names ${wide.join(", ")}: it is env-delivered to each of those agents' machines. Grant use to named members (member:), or let each machine use its own credentials.`);
    }
  }
  const at = (id: string) => `@${snap.members.get(id)?.handle ?? id}`;
  for (const m of snap.members.values()) {
    const person = m.kind === "agent" ? personalManager(snap, m.id) : null;
    if (!person || !owned.some((ch) => holds(snap, m.id, "work", ch))) continue;
    const as = (id: string): Actor => ({ memberId: id, sessionKind: "cli" });
    const more = [
      ...[...snap.channels.values()].filter((ch) => holds(snap, m.id, "read", ch) && !can(snap, as(person), "read", ch)).map((ch) => `reads #${ch.path}`),
      ...[...snap.channels.values()].filter((ch) => holds(snap, m.id, "work", ch) && !can(snap, as(person), "claim", ch)).map((ch) => `works #${ch.path}`),
      ...[...snap.secrets].filter(([, d]) => matches(snap, m.id, d.grants?.use ?? []) && !matches(snap, person, d.grants?.use ?? [])).map(([n]) => `uses secret ${n}`),
    ];
    if (more.length) out.push(`${at(m.id)} is ${at(person)}'s personal agent and works an owner-run channel, but ${more.slice(0, 3).join(", ")}${more.length > 3 ? ` (and ${more.length - 3} more)` : ""} where ${at(person)} does not: its claims run on ${at(person)}'s machine, so ${at(person)} has its rights.`);
  }
  return out;
}

/** `f` in a savepoint of `t`, or null when it fails: its failure is undone and leaves `t` standing. */
async function quietly<T>(t: Tx, f: (sp: Tx) => Promise<T>): Promise<T | null> {
  try {
    return (await t.savepoint(f)) as T;
  } catch {
    return null;
  }
}

/** Propose: an approval request to the people who may apply it. */
export async function proposeDraft(ctx: Ctx, actorId: string, id: string): Promise<{ question_id: string }> {
  const d = await getDraft(ctx, id);
  if (d.created_by !== actorId) throw forbidden("only the draft's author proposes it");
  const qid = newId("qn");
  await tx(ctx.sql, async (t) => {
    // Lock the draft so a concurrent close or merge cannot slip between the check and the insert.
    const [locked] = await t<{ status: string }[]>`select status from config_drafts where id = ${id} for update`;
    if (locked?.status !== "open") throw conflict("draft_closed", `draft is ${locked?.status ?? "gone"}`);
    await t`insert into questions (id, from_id, blocking, to_kind, to_id, body, pattern, options, action, deadline)
            values (${qid}, ${actorId}, false, 'role', 'admin', ${d.title || "Configuration change"}, 'approval',
                    ${t.json(["approve", "reject"])}, ${t.json({ type: "config.merge", draft_id: id, version: d.version, diff_hash: d.diff_hash })},
                    now() + interval '7 days')`;
    await emit(t, { kind: "approval.requested", actor_id: actorId, payload: { question_id: qid, draft_id: id } });
  });
  return { question_id: qid };
}

/** Close (discard) an open draft: its author or an installation admin; a pending approval closes with it. A claim's admission as for `active`. */
export async function closeDraft(ctx: Ctx, actor: Actor, id: string): Promise<{ status: "closed" }> {
  const actorId = configActor(actor);
  await getDraft(ctx, id);
  return tx(ctx.sql, async (t) => {
    // Shared guard on config_active before the draft lock (mergeDraft's order): a demotion, or the end of a lead's
    // admission (`claimId`), orders with this.
    const snap = await active(ctx, t, true, admissionOf(actor));
    const [d] = await t<{ status: string; created_by: string }[]>`select status, created_by from config_drafts where id = ${id} for update`;
    if (!d) throw notFound("draft");
    if (d.created_by !== actorId && !adminActor(snap, actor)) throw refuse(snap, actor, "only the draft's author or an admin closes it");
    if (d.status !== "open") throw conflict("draft_closed", `draft is ${d.status}`);
    await t`update config_drafts set status = 'closed' where id = ${id}`;
    const closed = await t<{ id: string }[]>`update questions set answered_at = now(), answered_via = 'closed', answer = 'closed'
            where answered_at is null and pattern = 'approval' and action->>'draft_id' = ${id} returning id`;
    await emit(t, { kind: "config.draft_closed", actor_id: actorId, payload: { draft_id: id } });
    for (const q of closed) await emit(t, { kind: "approval.closed", actor_id: actorId, payload: { question_id: q.id, draft_id: id } });
    return { status: "closed" as const };
  });
}

/**
 * A draft's diff. `readable` is the reader's current read access: a path they may not read shows no `before`
 * (`redacted` says one was left out), so a draft is never a way to read a file.
 */
export function draftPreview(base: Snapshot, d: DraftRow, readable: (path: string) => boolean): { path: string; before: string | null; after: string | null; redacted?: true }[] {
  return Object.entries(d.files).map(([path, after]) => {
    const before = base.files[path] ?? null;
    return before !== null && !readable(path) ? { path, before: null, after, redacted: true as const } : { path, before, after };
  });
}

/** Every route target of a channel, as channel IDs: exit successors (not `fields.` ones) and `on_error`. */
function routeTargets(snap: Snapshot, ch: Channel): (string | null)[] {
  const refs = Object.values(ch.process.exits ?? {}).flatMap((e) => (e.create ?? []).map((c) => c.channel)).filter((c) => !c.startsWith("fields."));
  if (ch.process.on_error) refs.push(ch.process.on_error.channel);
  return refs.map((r) => resolveChannelRef(snap, ch.path, r));
}

const HIDDEN_MOVE = "Moving this channel would change configuration you cannot read (a sub-channel or a route hidden from you). Ask an installation admin to move it.";
/** Every route in the email routing table to a moved channel is one the mover may read (email.status shows it to them). */
const ROUTED_MOVE = "Moving this channel would change its email routes, in the routing table only installation admins change (ADR 0021). Ask an installation admin to move it.";

/**
 * Move a channel, with its sub-channels, under `parentId` (null: the top level) as one draft computed from the whole
 * configuration `base` (ADR 0007). `readable` is the mover's read access: a move that would change a file they may not
 * read is refused, naming nothing hidden. Every route keeps its target channel, or the move is refused. The draft
 * stores everything the move was worked out from as `unchanged` (`Moved.unchanged`), so a merge after any of it changed
 * (a new sub-channel in either folder, an edit to an inherited base) answers 409.
 */
export async function moveDraft(ctx: Ctx, actorId: string, base: Snapshot, ch: Channel, parent: Channel | null, readable: (snap: Snapshot, path: string) => boolean): Promise<DraftRow & { path: string; channels: number }> {
  base = configOf(base);
  let m: ReturnType<typeof moveChannel>;
  try {
    m = moveChannel(base.files, ch.path, parent?.path ?? "");
  } catch (e) {
    throw invalid("bad_move", (e as Error).message);
  }
  const hidden = Object.keys(m.changes).filter((p) => base.files[p] !== undefined && !readable(base, p));
  if (hidden.length) throw forbidden(hidden.every((p) => p.startsWith("ops/email/")) ? ROUTED_MOVE : HIDDEN_MOVE);
  // What the mover may see: what they move or change, and what they could read already.
  const shown = (p: string) => p in m.changes || (base.files[p] !== undefined && readable(base, p));
  let next: Snapshot;
  try {
    next = compile("cf_candidate", applyChanges(base.files, m.changes), { fresh: true, prior: base });
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    const mine = e.invalid.filter((i) => shown(i.path));
    throw invalid("config_invalid", "Configuration not valid", { invalid: mine.length < e.invalid.length ? [...mine, { path: "", message: HIDDEN_MOVE }] : mine });
  }
  for (const c of base.channels.values()) {
    const after = next.channels.get(c.id);
    if (after && canonical(routeTargets(base, c)) === canonical(routeTargets(next, after))) continue;
    throw conflict("route_changed", readable(base, c.file)
      ? `Moving #${ch.path} would send a route of #${c.path} to another channel: one it takes from a shared _*.yaml base. Write that route in #${c.path}'s own channel.yaml, then move it.`
      : HIDDEN_MOVE);
  }
  const expect: Expect = {};
  for (const [p, v] of Object.entries(m.changes)) if (v !== null && base.files[p] === undefined) expect[p] = "absent";
  const d = await createDraft(ctx, actorId, m.changes, `Move #${ch.path} to #${m.path}`, expect, { base, unchanged: m.unchanged });
  return { ...d, path: m.path, channels: m.channels };
}

// ---- naming every run's adapter (ADR 0023) --------------------------------------------------------

/** The channels whose run still names no adapter: `config.get` counts them for installation admins until the move is merged. */
export const unnamedRuns = (snap: Snapshot): number => [...configOf(snap).channels.values()].filter((ch) => ch.process.run && ch.process.run.adapter === undefined).length;

/** `POST /v1/config/adapters` (installation admins): a draft naming `adapter: t3code` on every run without one, to review and merge. */
export async function adaptersDraft(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  if (!adminActor(snap, actor)) throw refuse(snap, actor, "an installation admin names the runs' adapters");
  let changes: Files;
  try {
    changes = changedRuns(snap.files, nameAdapter);
  } catch (e) {
    if (e instanceof ConfigError) throw invalid("config_invalid", "Not every run can be named", { invalid: e.invalid });
    throw e;
  }
  const files = Object.keys(changes).length;
  if (!files) throw conflict("nothing_to_name", "every process.run already names its adapter");
  const d = await createDraft(ctx, actor, changes, `Name adapter: t3code on ${files} run${files === 1 ? "" : "s"} (ADR 0023)`, {}, { base: snap, unchanged: [] });
  return { draft: d.id, version: d.version, diff_hash: d.diff_hash, files };
}

/** Rewrites every stored revision `change` changes, in place; returns how many. Only those whose text matches `may` are read. Caller holds `config_active`. */
async function rewriteRevisions(t: Tx, may: string, change: (files: Files) => Changes): Promise<number> {
  let revisions = 0;
  for (const { id } of await t<{ id: string }[]>`select id from config_revisions where files::text ~ ${may} order by number`) {
    const [row] = await t<{ files: Files }[]>`select files from config_revisions where id = ${id} for update`;
    const changes = change(row!.files);
    if (!Object.keys(changes).length) continue;
    const files = applyChanges(row!.files, changes);
    await t`update config_revisions set files = ${t.json(files as never)}, content_hash = ${contentHash(files)} where id = ${id}`;
    revisions++;
  }
  return revisions;
}

/**
 * `mue-server admin drop-step-environments`: before a server from before `run.environment` on a wrapper's step (ADR 0029) is
 * put back, which refuses it, also in a revision a thread is pinned to. It comes out of every stored revision, in place, so
 * those steps go to any wrapper that offers their run. A cloud runner's `environment` stays.
 */
export async function dropStepEnvironments(ctx: Ctx): Promise<{ revisions: number }> {
  return tx(ctx.sql, async (t) => {
    await t`select revision_id from config_active for update`;
    return { revisions: await rewriteRevisions(t, "environment", droppedStepEnvironments) };
  });
}

/**
 * `mue-server admin drop-sso`: before a server from before sign-in providers (ADR 0030) is put back. It refuses `auth:`,
 * `emails:` and `delivery: server`, also in a revision a thread is pinned to, so they come out of every stored revision, in
 * place. It also knows neither what ends a session early (`reauth_at`) nor linked accounts, which it would leave linked when it suspends
 * someone: so those sessions end, unused tickets that would hand such an end on, or that need a terminal's verifier, are void,
 * and every account is unlinked, its refresh token gone. Open requests to join, which nobody could answer there, are deleted; a
 * denial stays, for when providers are back.
 */
export async function dropSso(ctx: Ctx): Promise<{ revisions: number; sessions: number; identities: number }> {
  return tx(ctx.sql, async (t) => {
    await t`select revision_id from config_active for update`;
    const sessions = (await t`update sessions set revoked_at = now() where (identity_id is not null or reauth_at is not null) and revoked_at is null`).count;
    await t`update enrolment_tickets set expires_at = created_at where (reauth_at is not null or identity_id is not null or challenge is not null) and used_at is null and expires_at > now()`;
    const identities = (await t`update member_identities set revoked_at = coalesce(revoked_at, now()), revoke_reason = coalesce(revoke_reason, 'drop-sso'), refresh_token_enc = null
                                where revoked_at is null or refresh_token_enc is not null`).count;
    await t`delete from signup_requests where status = 'pending'`;
    // Every revision has these files: read them all, since a key may be written in more ways than a pattern finds.
    return { sessions, identities, revisions: await rewriteRevisions(t, "ops/installation.yaml|people/members/|secrets.yaml", droppedSso) };
  });
}
