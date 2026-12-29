// The throttled event feed (ADR 0009). The ops tick collects the events on a project's tagged threads (created,
// state changes, exits, staging, claims, run summaries), the new posts in the lead threads below it (its child
// projects', and those its lead has messaged) and the instances that follow it or stop (ADR 0025), and posts at most
// one digest to its lead thread every `feed_every`, only when something happened. A digest lists thread IDs, states,
// exits and post IDs, never free text nor a project's slug (a follower is its lead thread's ID): it is posted into a
// channel with its own readers, who may not read that project. It wakes the lead through the lead lane's one admission
// (leadAdmits); a person who leads reads it in their inbox.
import { can, directsLead, leadActor, ownAgentPerson, tagVouched } from "../domain/access.ts";
import { parseDuration, type Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { threadTags } from "./tags.ts";

/** How often a project's lead gets a digest when its `project.yaml` names no `feed_every:`. */
export const FEED_EVERY = "5m";
/** The shortest `feed_every:` a write may set: each digest can wake the lead, a model run. */
export const FEED_FLOOR_MS = 60_000;

/** The events on a tagged thread a digest reports. */
export const FEED_KINDS = ["thread.created", "thread.state", "thread.exit", "thread.run", "thread.unrun", "claim.activated", "run.summarized"];
/** An instance's follow of a department, or its end (ADR 0025), on the instance's lead thread: the department's digest reports it. */
const FOLLOW_KINDS = ["project.followed", "project.unfollowed"];
/** What a lead hears of a budget (ADR 0028), at once and in a digest of its own (`budgetNews`). */
export const BUDGET = "lead.budget";

/** A digest lists at most this many threads, and this many events of one thread. */
const MAX_THREADS = 40;
const MAX_ITEMS = 12;

/** A `feed_every:` value in milliseconds, or null when it is not a duration. */
export function feedInterval(text: string): number | null {
  try {
    return parseDuration(text);
  } catch {
    return null;
  }
}

export interface FeedEvent {
  kind: string;
  thread_id: string;
  from_state: string | null;
  to_state: string | null;
  exit: string | null;
  claim_id: string | null;
  payload: Record<string, unknown> | null;
  /** In a lead thread below this one (a child project's, or one its lead messaged), not a tagged thread. */
  lead: boolean;
}

// Only what looks like an ID or an enum is ever rendered: event payloads hold none but those, and this keeps
// a digest free of text even if one ever did.
const TOKEN = /^[A-Za-z0-9_.:-]{1,80}$/;
const tok = (v: unknown): string | null => (typeof v === "string" && TOKEN.test(v) ? v : null);

function item(e: FeedEvent): string | null {
  switch (e.kind) {
    case "thread.created":
      return `created${tok(e.to_state) ? ` (${e.to_state})` : ""}`;
    case "thread.state":
      return tok(e.to_state) ? `${tok(e.from_state) ?? "?"} → ${e.to_state}` : null;
    case "thread.exit":
      return tok(e.exit) ? `exit \`${e.exit}\`` : "exit";
    case "thread.run":
      return `staged${tok(e.payload?.["mode"]) ? ` --${e.payload!["mode"]}` : ""}`;
    case "thread.unrun":
      return "unstaged";
    case "claim.activated":
      return `claimed${tok(e.claim_id) ? ` (${e.claim_id})` : ""}`;
    case "run.summarized":
      return `run summary${tok(e.claim_id) ? ` (${e.claim_id})` : ""}`;
    case "message.posted":
      return tok(e.payload?.["message_id"]) ? `\`${e.payload!["message_id"]}\`` : null;
    case "project.followed":
    case "project.unfollowed":
      return `\`${e.thread_id}\` ${e.kind === "project.followed" ? "follows" : "no longer follows"} this project`;
    default:
      return null;
  }
}

/** Per thread, in the order things happened: its rendered items. */
function groups(events: FeedEvent[], lead: boolean): Map<string, string[]> {
  const by = new Map<string, string[]>();
  for (const e of events) {
    if (e.lead !== lead || !tok(e.thread_id) || FOLLOW_KINDS.includes(e.kind)) continue;
    const it = item(e);
    if (it === null) continue;
    by.set(e.thread_id, [...(by.get(e.thread_id) ?? []), it]);
  }
  return by;
}

/** The follows and unfollows among these events, one line each, in the order they happened. */
const followLines = (events: FeedEvent[]): string[] => events.flatMap((e) => {
  const it = FOLLOW_KINDS.includes(e.kind) && tok(e.thread_id) ? item(e) : null;
  return it ? [`- ${it}`] : [];
});

/** How a lead, or a work claim, stands with its budget, one line for each thread, its latest: numbers and an ID, as everything in a digest. */
function budgetLines(events: FeedEvent[]): string[] {
  const lines = new Map<string, string>();
  for (const e of events) {
    const { spent, max, unit, own, claim } = e.payload ?? {};
    if (e.kind !== BUDGET || !tok(e.thread_id) || typeof spent !== "number" || typeof max !== "number" || typeof unit !== "string" || !/^[A-Za-z ]{1,40}$/.test(unit)) continue;
    const n = (x: number) => x.toLocaleString("en-CA"), used = `${n(spent)} of ${n(max)} ${unit}`;
    lines.set(e.thread_id, claim !== undefined
      ? `- \`${e.thread_id}\`: its run has used ${used}. At ${n(max)} it is stopped, and the thread waits for its owner.`
      : own
      ? `- You have used ${used} this month. At ${n(max)} you are stopped in the middle of what you do, until next month (UTC) or until your budget is raised. Do what matters most first, and tell your project's owner if it will not be enough.`
      : `- \`${e.thread_id}\`: its lead has used its budget for this month (${used}). It is stopped until next month (UTC), or until its budget is raised, and its messages wait.`);
  }
  return [...lines.values()];
}

/**
 * A digest's text: per thread, in the order things happened; tagged threads first, then lead threads' new posts, then
 * the instances that started or stopped following this project, each by its lead thread's ID.
 */
export function renderDigest(events: FeedEvent[], since: Date | null): string {
  const lines = (gs: [string, string[]][], prefix: string) => {
    const shown = gs.slice(0, MAX_THREADS).map(([id, its]) => {
      const more = its.length > MAX_ITEMS ? ` · and ${its.length - MAX_ITEMS} more` : "";
      return `- \`${id}\`: ${prefix}${its.slice(0, MAX_ITEMS).join(prefix ? ", " : " · ")}${more}`;
    });
    return gs.length > MAX_THREADS ? [...shown, `- and ${gs.length - MAX_THREADS} more threads`] : shown;
  };
  const tagged = [...groups(events, false)];
  const leads = [...groups(events, true)];
  const n = tagged.reduce((s, [, its]) => s + its.length, 0);
  const follows = followLines(events);
  const budgets = budgetLines(events);
  if (budgets.length === events.length && budgets.length) return ["**Budget**", ...budgets].join("\n");
  const at = since ? ` since ${since.toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
  return [
    `**Feed**${at}: ${n} event${n === 1 ? "" : "s"} on ${tagged.length} tagged thread${tagged.length === 1 ? "" : "s"}${leads.length ? `, new posts in ${leads.length} lead thread${leads.length === 1 ? "" : "s"}` : ""}${follows.length ? `, ${follows.length} follower change${follows.length === 1 ? "" : "s"}` : ""}.`,
    ...lines(tagged, ""),
    ...(leads.length ? ["", "**Lead threads**", ...lines(leads, "new posts ")] : []),
    ...(follows.length ? ["", "**Followers**", ...follows.slice(0, MAX_THREADS), ...(follows.length > MAX_THREADS ? [`- and ${follows.length - MAX_THREADS} more`] : [])] : []),
    "",
    "Read one with `mue thread <id>`.",
  ].join("\n");
}

/** A folded feed lists at most this many threads, and the latest this many items of each. */
const FOLD_THREADS = 40;
const FOLD_ITEMS = 6;

/**
 * Every digest a wake has not seen, folded into one block for its prompt (ADR 0009): per thread, its latest items
 * (state changes, exits, post IDs), lead threads kept before tagged ones, the threads last active first, bounded by
 * FOLD_THREADS with the rest counted. It stands apart from the members' posts, so digests never crowd them out. IDs
 * and enums only, as a digest. `events` holds what is still true of budgets; `past`, that some of it no longer was.
 */
export function foldDigests(events: FeedEvent[], digests: number, leadThread: string, past = false): string {
  const order = (lead: boolean) => {
    const last = new Map<string, number>();
    events.forEach((e, i) => e.lead === lead && last.set(e.thread_id, i));
    return [...groups(events, lead)].sort(([a], [b]) => last.get(b)! - last.get(a)!);
  };
  const tagged = order(false);
  const leads = order(true);
  // Lead threads first: a child lead's report is never crowded out by tagged threads.
  const shown = [...leads.map((g) => [g, "new posts "] as const), ...tagged.map((g) => [g, ""] as const)].slice(0, FOLD_THREADS);
  const line = ([[id, its], prefix]: (typeof shown)[number]) => {
    const earlier = its.length > FOLD_ITEMS ? `${its.length - FOLD_ITEMS} earlier · ` : "";
    return `- \`${id}\`: ${earlier}${prefix}${its.slice(-FOLD_ITEMS).join(prefix ? ", " : " · ")}`;
  };
  const left = tagged.length + leads.length - shown.length;
  const t = shown.filter(([, p]) => !p);
  const l = shown.filter(([, p]) => p);
  // The latest follower changes, so a lead can greet a new follower.
  const follows = followLines(events).slice(-FOLD_THREADS);
  const budgets = budgetLines(events).slice(-FOLD_THREADS);
  return [
    `${digests} feed digest${digests === 1 ? "" : "s"} you have not seen, folded: ${tagged.length} tagged thread${tagged.length === 1 ? "" : "s"}${leads.length ? `, new posts in ${leads.length} lead thread${leads.length === 1 ? "" : "s"}` : ""}, the latest first.`,
    ...(budgets.length ? ["", "**Budget**", ...budgets, ""] : []),
    ...(past ? ["- What they said of a budget and is not repeated here no longer holds."] : []),
    ...t.map(line),
    ...(l.length ? ["", "**Lead threads**", ...l.map(line)] : []),
    ...(follows.length ? ["", "**Followers**", ...follows] : []),
    // Only what is true: a digest lists at most MAX_THREADS of each kind and counts the rest, so a thread left out
    // here may be counted there too.
    ...(left ? [`- and ${left} more thread${left === 1 ? "" : "s"}, not listed here: each digest in \`mue thread ${leadThread}\` lists up to ${MAX_THREADS} tagged threads and ${MAX_THREADS} lead threads, and counts the rest`] : []),
    "",
    "Read one with `mue thread <id>`.",
  ].join("\n");
}

interface FeedProject {
  id: string;
  slug: string;
}

/**
 * One project's feed, in one transaction. Its cursor starts at the head the first time it is seen (nothing is
 * backfilled). When a digest is due, the events after the cursor up to the head (bounded by the live tail's
 * watermark, so a late commit is never skipped) are read; those on threads its lead may read now make the digest.
 * The cursor always moves to the head; `digest_at` only when a digest is posted, so a quiet project reports its next
 * event at once and never more than one digest per interval.
 *
 * The lead, its lead thread and that thread's channel are read here, after the feed's row lock and under a share lock
 * on the project row: a `project.yaml` write that changes the lead or moves the thread upserts that row, so it
 * either commits before this reads them or waits until the digest is in. A digest is never authorised for a lead the
 * project no longer has.
 */
async function feedOne(ctx: Ctx, p: FeedProject): Promise<boolean> {
  return tx(ctx.sql, async (t) => {
    // The shared config guard first, as a project write takes it: an activation that moves lead threads waits.
    const snap = await active(ctx, t, true);
    const [f] = await t<{ xid: string; event_id: string; digest_at: Date | null }[]>`
      select xid::text xid, event_id::text event_id, digest_at from lead_feeds where project_id = ${p.id} for update`;
    const [cur] = await t<{ lead_id: string | null; lead_thread_id: string | null; paused: boolean; feed_every: string | null }[]>`
      select lead_id, lead_thread_id, paused, feed_every from projects where id = ${p.id} for share`;
    if (!cur || cur.paused || !cur.lead_id || !cur.lead_thread_id) return false;
    // Ordered by the columns, not the text aliases: "990" sorts after "1004" as text.
    const [head] = await t<{ xid: string; id: string }[]>`
      select e.xid::text xid, e.id::text id from events e where e.xid < pg_snapshot_xmin(pg_current_snapshot()) order by e.xid desc, e.id desc limit 1`;
    const to = { xid: head?.xid ?? "0", id: head?.id ?? "0" };
    if (!f) {
      await t`insert into lead_feeds (project_id, xid, event_id) values (${p.id}, ${to.xid}::xid8, ${to.id}) on conflict do nothing`;
      return false;
    }
    // A value written before the floor, or synced unchecked, still waits at least that long.
    const every = Math.max(FEED_FLOOR_MS, feedInterval(cur.feed_every ?? FEED_EVERY) ?? parseDuration(FEED_EVERY)) / 1000;
    const [due] = await t<{ due: boolean }[]>`select (digest_at is null or digest_at <= now() - make_interval(secs => ${every})) due from lead_feeds where project_id = ${p.id}`;
    if (!due!.due) return false;
    const leadThread = cur.lead_thread_id;
    const wrote = t`exists (select 1 from messages m join claims c on c.id = m.claim_id where m.thread_id = th.id and c.kind = 'lead' and c.thread_id = ${leadThread})`;
    const events = await t<(FeedEvent & { channel_id: string; lead_owner: string | null; wrote: boolean })[]>`
      select e.kind, e.thread_id, e.from_state, e.to_state, e.exit, e.claim_id, e.payload, th.channel_id, th.lead_of is not null lead,
             (select c.owner_id from projects c where c.lead_thread_id = th.id) lead_owner, th.lead_of is not null and ${wrote} wrote
      from events e join threads th on th.id = e.thread_id
      where (e.xid, e.id) > (${f.xid}::xid8, ${f.event_id}::bigint) and (e.xid, e.id) <= (${to.xid}::xid8, ${to.id}::bigint)
        and th.id <> ${leadThread}
        and ((e.kind = any(${FEED_KINDS}) and exists (select 1 from thread_projects tp where tp.thread_id = th.id and tp.project_id = ${p.id}))
          -- A new post in a lead thread below this one: a child project's, or one this lead messaged from its own wakes.
          -- Not news when this lead thread's own wakes wrote it, or its lead wrote it outside any wake: by author
          -- alone, one agent leading both a parent and its child would never see the child's reports. A lead's post
          -- names its wake (Mue-Lead-Wake, recorded as claim_id), as a claim token's did.
          or (e.kind = 'message.posted' and th.lead_of is not null
              and exists (select 1 from messages m where m.id = e.payload->>'message_id' and m.kind = 'post'
                          and not (m.claim_id is null and m.author_id = ${cur.lead_id})
                          and not exists (select 1 from claims o where o.id = m.claim_id and o.kind = 'lead' and o.thread_id = ${leadThread}))
              and (exists (select 1 from projects c where c.repo = 'workspace' and c.lead_thread_id = th.id and ${p.slug} = any(c.parent_slugs) and not c.paused)
                or ${wrote}))
          -- An instance started or stopped following this project (ADR 0025), on that instance's lead thread.
          or (e.kind = any(${FOLLOW_KINDS}) and e.payload->>'department' = ${p.slug}))
      order by e.xid, e.id`;
    await t`update lead_feeds set xid = ${to.xid}::xid8, event_id = ${to.id}::bigint where project_id = ${p.id}`;
    // The lead thread's channel now, under the same locks: a move that commits later waits for this digest.
    const [lt] = await t<{ channel_id: string }[]>`select channel_id from threads where id = ${leadThread} for share`;
    // The lead acts with the rights its wake there acts with (`leadActor`): a thread its lead (the current one) may not
    // read so now is not in its feed.
    const lead = leadActor(snap, cur.lead_id, lt!.channel_id);
    const readable = events.filter((e) => {
      const ch = snap.channels.get(e.channel_id);
      return !!ch && can(snap, lead, "read", ch);
    });
    const seen = (ownAgentPerson(snap, cur.lead_id) === null ? readable : await ownFeed(t, snap, cur.lead_id, p.slug, readable))
      .map(({ channel_id: _, lead_owner: _o, wrote: _w, ...e }) => e);
    if (!seen.some((e) => item(e) !== null)) return false;
    await postDigest(t, leadThread, lt!.channel_id, seen, f.digest_at);
    await t`update lead_feeds set digest_at = now() where project_id = ${p.id}`;
    return true;
  });
}

async function postDigest(t: Tx, leadThread: string, channelId: string, events: FeedEvent[], since: Date | null): Promise<void> {
  const id = newId("ms");
  await t`insert into messages (id, thread_id, author_kind, author_id, trust, kind, body)
          values (${id}, ${leadThread}, 'system', null, 'trusted', 'digest', ${renderDigest(events, since)})`;
  await t`insert into lead_digests (message_id, events) values (${id}, ${t.json(events as never)})`;
  await emit(t, { kind: "message.posted", thread_id: leadThread, channel_id: channelId, payload: { message_id: id, digest: true } });
}

/** Whether a lead, its lead thread in `channelId`, may hear how the lead of another lead thread stands with its budget. */
export function hearsBudget(snap: Snapshot, leadId: string, channelId: string, of: { channel_id: string; owner_id: string | null }): boolean {
  const ch = snap.channels.get(of.channel_id);
  return !!ch && can(snap, leadActor(snap, leadId, channelId), "read", ch) && (ownAgentPerson(snap, leadId) === null || (of.owner_id !== null && directsLead(snap, of.owner_id, leadId)));
}

/**
 * Tell the lead of project `slug` how a lead stands with its budget (ADR 0028): itself, or one below it, or a work claim (`claim`)
 * on a thread of the project's. False when there is no such lead, or it may not hear it. A digest of its own,
 * now, whatever `feed_every` says, under the rules of a feed: only of a lead thread this lead may read, and to a person's own
 * agent only of a project whose owner directs it. The caller holds the shared configuration guard, and wakes the lead lane.
 */
export async function budgetNews(t: Tx, snap: Snapshot, slug: string, of: { thread_id: string; channel_id: string; owner_id: string | null; spent: number; max: number; unit: string; claim?: string }): Promise<boolean> {
  const [p] = await t<{ lead_id: string; lead_thread_id: string }[]>`
    select lead_id, lead_thread_id from projects where repo = 'workspace' and slug = ${slug} and not paused and lead_id is not null and lead_thread_id is not null for share`;
  if (!p) return false;
  const [lt] = await t<{ channel_id: string }[]>`select channel_id from threads where id = ${p.lead_thread_id} for no key update`; // as any post there: one after the other
  const own = p.lead_thread_id === of.thread_id;
  if (!own && !hearsBudget(snap, p.lead_id, lt!.channel_id, of)) return false;
  const event: FeedEvent = { kind: BUDGET, thread_id: of.thread_id, from_state: null, to_state: null, exit: null, claim_id: null, payload: { spent: of.spent, max: of.max, unit: of.unit, own, ...(of.claim ? { claim: of.claim } : {}) }, lead: true };
  await postDigest(t, p.lead_thread_id, lt!.channel_id, [event], null);
  return true;
}

/**
 * What of its feed a person's own agent (ADR 0027) is given, and woken by: a tagged thread whose tag is vouched
 * (`tagVouched`), the lead threads its wakes wrote to, and the projects below it or following it whose owner directs it,
 * whoever leads them. Anyone else could otherwise spend its person's subscription, and point it at their own text.
 */
async function ownFeed<E extends FeedEvent & { lead_owner: string | null; wrote: boolean }>(t: Tx, snap: Snapshot, leadId: string, slug: string, events: E[]): Promise<E[]> {
  const vouched = new Set<string>();
  for (const id of new Set(events.filter((e) => !e.lead).map((e) => e.thread_id))) {
    const tags = await threadTags(t, id);
    const tag = tags.projects.find((x) => x.slug === slug);
    if (tag && tagVouched(snap, tags, tag)) vouched.add(id);
  }
  return events.filter((e) => (e.lead ? (e.wrote && !FOLLOW_KINDS.includes(e.kind)) || (e.lead_owner !== null && directsLead(snap, e.lead_owner, leadId)) : vouched.has(e.thread_id)));
}

/** Every project with a lead and a lead thread, not retired, gets its feed looked at. Called from the ops tick. */
export async function leadFeeds(ctx: Ctx): Promise<void> {
  // A first look only: feedOne reads the lead and its thread again under its locks.
  const projects = await ctx.sql<FeedProject[]>`
    select id, slug from projects
    where repo = 'workspace' and not paused and lead_id is not null and lead_thread_id is not null order by slug`;
  let posted = false;
  for (const p of projects) {
    posted = (await feedOne(ctx, p).catch((e) => {
      console.error(`feed ${p.slug}:`, e instanceof Error ? e.message : e);
      return false;
    })) || posted;
  }
  // A digest is something new for its lead: wake the wrappers' lead lane polls.
  if (posted) ctx.wake("ready");
}
