// Rolodex (ADR 0024): the contact book, one per installation, as a place to find people outside Mue. A contact names an
// address and who it is: it is never a member, never an author, and never makes an address known to a thread (the send
// gate's new-recipient check reads only the thread's own mail). Mail adds the addresses (email.ts); people write what
// they know about them. Every read goes through `book`, so what someone may not know is missing from lists, counts,
// searches, suggestions and refusals alike.
import { adminActor, can, ownSession, type Actor } from "../domain/access.ts";
import type { Channel, Snapshot } from "../domain/config.ts";
import { hiddenChar, normAddress } from "../domain/email.ts";
import { groupOf } from "../domain/doc-tags.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound } from "../domain/problem.ts";
import {
  COMPANY, filterTag, find, groupsWith, ignoredBy, inView, matchingTags, nameOf, NOTE_MAX, parseTag, reasonText, ROLE, SUMMARY_MAX, tagLabel, TIMELINE, togetherAtOnce, VIEWS, vocabulary, wordsOf,
  type Contact, type ContactNote, type ContactTag, type MailEvent, type TimelineEvent, type View,
} from "../domain/rolodex.ts";
import { active } from "./config.ts";
import { agentChanges } from "./contact-changes.ts";
import { library } from "./content.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { hasRoute } from "./email.ts";
import { emit } from "./events.ts";
import { proposalCards } from "./proposals.ts";

/** Who may read the book: a member (never an untrusted actor) who may reply on some channel with an email address, or an admin. */
export const mayRead = (snap: Snapshot, actor: Actor): boolean => !actor.untrusted && (adminActor(snap, actor) || [...snap.channels.values()].some((c) => hasRoute(snap, c) && can(snap, actor, "reply", c)));
export function readable(snap: Snapshot, actor: Actor): void {
  if (mayRead(snap, actor)) return;
  throw forbidden("Rolodex is for members who may reply on a channel with an email address, and for administrators");
}
/** Of those, who may write in it: a person in their own session. Agents read, propose (proposals.ts), and add what the configuration lets them (contact-changes.ts). */
export const mayWrite = (snap: Snapshot, actor: Actor) => ownSession(actor) && snap.members.get(actor.memberId)?.kind === "human";
export function writable(snap: Snapshot, actor: Actor): void {
  readable(snap, actor);
  if (!mayWrite(snap, actor)) throw forbidden("only a person does this in Rolodex: a run proposes a tag or a note from its thread (mue contacts propose), and a person decides; one whose agent the configuration names adds them (mue contacts tag, mue contacts note add)");
}

export const handleOf = (snap: Snapshot, id: string | null) => (id ? snap.members.get(id)?.handle ?? id : null);

interface Row {
  id: string; address: string; name: string; source: "hand" | "thread"; added_by: string | null; created_at: Date;
  summary: string; summary_by: string | null; summary_at: Date | null; ignored: boolean | null; ignored_by: string | null; ignored_at: Date | null;
  suppressed: string | null; last_at: Date | null; flagged: boolean | null; threads: number | null; due: boolean;
}
interface TagRow {
  id: string; contact_id: string; tag: string; source: string; added_by: string | null; proposed_by: string | null; added_at: Date; evidence: string | null; evidence_thread_id: string | null;
  undone_by: string | null; undone_at: Date | null; change_id: string | null;
}

export interface NoteRow {
  change_id: string | null; evidence: string | null; id: string; contact_id: string; body: string; source: string; added_by: string | null; proposed_by: string | null; added_at: Date; edited_at: Date | null; undone_by: string | null; undone_at: Date | null;
  thread_id: string | null; title: string | null; channel_id: string | null;
}

export const channelsOf = (snap: Snapshot, actor: Actor) => [...snap.channels.values()].filter((c) => can(snap, actor, "read", c)).map((c) => c.id);

/** Every address mailed or mailing, by thread: a row for each place a message has the address (To and Cc are two). A Bcc is only on the draft that was sent. */
export const mailed = (q: Sql | Tx) => q`(
  select from_addr address, thread_id, created_at at, not_participant flagged, message_id, true inbound from email_messages where direction = 'in'
  union all select a, thread_id, created_at, false, message_id, false from email_messages, unnest(to_addrs || cc_addrs) a where direction = 'out'
  union all select a, thread_id, sent_at, false, external_message_id, false from email_outbound, unnest(bcc_addrs) a where state = 'sent'
)`;

/** A tag's evidence and the thread it was read in, only for who may read that thread's channel, now. */
const evidenceOf = (q: Sql | Tx, channels: string[]) => q`case when e.channel_id = any(${channels}) then x.evidence end evidence, case when e.channel_id = any(${channels}) then e.id end evidence_thread_id`;

/** Whether a note `n`, linked to thread `nt` or to none, may be read: by all who use the book, or by who reads that thread's channel, now. */
export const noteReadable = (q: Sql | Tx, channels: string[]) => q`(n.thread_id is null or nt.channel_id = any(${channels}))`;
/** Not every member reads this channel. */
const closed = (ch: Channel) => !ch.grants.read.some((p) => p === "all" || p === "role:member");
export const noteOf = (snap: Snapshot, actor: Actor, n: NoteRow): ContactNote => {
  const ch = n.channel_id ? snap.channels.get(n.channel_id)! : null;
  return {
    id: n.id, agent: n.change_id !== null, evidence: n.evidence, body: n.body, source: n.source, by: handleOf(snap, n.added_by), proposed_by: handleOf(snap, n.proposed_by), mine: n.added_by === actor.memberId, at: n.added_at, edited_at: n.edited_at,
    thread: ch ? { id: n.thread_id!, title: n.title!, channel_path: ch.path, closed: closed(ch) } : null,
  };
};

/**
 * The contacts this actor may know about, or those of them with these addresses. Someone seen only in channels they cannot
 * read is not there (each thread's channel is read live); someone added by hand, or with a note they may read, always is.
 * A note from the old contact book (nobody is its author) makes nobody known: it is for whoever knows them without it.
 * Mail, follow-ups, notes and evidence count only from threads they may read; why an address is suppressed is an admin's to know.
 */
export async function book(q: Sql | Tx, snap: Snapshot, actor: Actor, addresses?: string[]): Promise<Contact[]> {
  const channels = channelsOf(snap, actor), admin = adminActor(snap, actor);
  const only = addresses ? q`and x.address = any(${addresses})` : q``;
  const rows = await q<Row[]>`
    with mail as (
      select x.address, max(x.at) last_at, bool_and(x.flagged) flagged, count(distinct x.thread_id)::int threads
      from ${mailed(q)} x join threads t on t.id = x.thread_id where t.channel_id = any(${channels}) ${only} group by x.address
    ), due as (
      select distinct x.address from email_outbound o join threads t on t.id = o.thread_id, unnest(o.to_addrs || o.cc_addrs || o.bcc_addrs) x(address)
      where o.follow_up_state = 'due' and t.channel_id = any(${channels}) ${only}
    )
    select x.id, x.address, x.name, x.source, x.added_by, x.created_at, x.summary, x.summary_by, x.summary_at, x.ignored, x.ignored_by, x.ignored_at,
           s.reason suppressed, m.last_at, m.flagged, m.threads, d.address is not null due
    from email_contacts x left join mail m on m.address = x.address left join due d on d.address = x.address
      left join email_suppressions s on s.address = x.address left join threads f on f.id = x.thread_id
    where (x.source = 'hand' or m.address is not null or f.channel_id = any(${channels})
      or exists (select 1 from email_contact_notes n left join threads nt on nt.id = n.thread_id where n.contact_id = x.id and n.added_by is not null and n.undone_at is null and ${noteReadable(q, channels)})) ${only}`;
  const notes = await q<NoteRow[]>`
    select n.*, nt.title, nt.channel_id from email_contact_notes n left join threads nt on nt.id = n.thread_id
    where n.undone_at is null and n.contact_id = any(${rows.map((r) => r.id)}) and ${noteReadable(q, channels)} order by n.added_at desc, n.id desc`;
  const tags = await q<TagRow[]>`
    select x.id, x.contact_id, x.tag, x.source, x.added_by, x.proposed_by, x.added_at, x.change_id, ${evidenceOf(q, channels)}
    from email_contact_tags x left join threads e on e.id = x.evidence_thread_id
    where x.undone_at is null and x.contact_id = any(${rows.map((r) => r.id)}) order by x.place, x.id`;
  // A company reads as it was last spelled, whoever it was spelled for: one company, one name.
  const spelled = new Map((await q<{ tag: string; spelling: string }[]>`
    select distinct on (tag) tag, spelling from email_contact_tags
    where undone_at is null and spelling <> '' and tag = any(${[...new Set(tags.map((t) => t.tag))]}) order by tag, spelled_at desc, added_at desc`).map((s) => [s.tag, s.spelling]));
  const byContact = new Map<string, TagRow[]>(), noted = new Map<string, NoteRow[]>();
  for (const t of tags) byContact.set(t.contact_id, [...(byContact.get(t.contact_id) ?? []), t]);
  for (const n of notes) noted.set(n.contact_id, [...(noted.get(n.contact_id) ?? []), n]);
  return rows.map((r) => {
    const own: ContactTag[] = (byContact.get(r.id) ?? []).map((t) => ({
      id: t.id, agent: t.change_id !== null, tag: t.tag, label: tagLabel(t.tag, snap.contacts.groups, spelled.get(t.tag)), source: t.source, by: handleOf(snap, t.added_by), proposed_by: handleOf(snap, t.proposed_by), at: t.added_at, evidence: t.evidence, thread: t.evidence_thread_id,
    }));
    const written = (noted.get(r.id) ?? []).map((n) => noteOf(snap, actor, n));
    const pattern = r.ignored === null ? ignoredBy(r.address, snap.contacts.ignore) : null;
    return {
      id: r.id, address: r.address, name: r.name, summary: r.summary ? { text: r.summary, by: handleOf(snap, r.summary_by), at: r.summary_at ?? r.created_at } : null, tags: own,
      source: r.source, added_by: handleOf(snap, r.added_by), created_at: r.created_at, person: own.length > 0 || !!r.summary || written.length > 0 || r.source === "hand",
      ignored: r.ignored ? { by: handleOf(snap, r.ignored_by), at: r.ignored_at! } : pattern !== null ? { pattern } : null, notes: written,
      suppressed: admin ? r.suppressed ?? false : r.suppressed !== null, flagged: !!r.flagged, last_mail_at: r.last_at, threads: r.threads ?? 0, follow_up_due: r.due,
    };
  });
}

/** The names the book has for these addresses, as far as this actor may know the people. */
export const namesFor = async (q: Sql | Tx, snap: Snapshot, actor: Actor, addresses: string[]): Promise<Map<string, string>> =>
  new Map(addresses.length ? (await book(q, snap, actor, addresses)).filter((c) => c.name).map((c) => [c.address, c.name]) : []);

const FILTERS = ["all", "threads", "hand", "suppressed"];

/**
 * The book, narrowed: `view` (people, all, ignored; none of them: everyone, ignored too), `tags` (as the Docs library's
 * filters), `q` (every word somewhere in the name, address, summary, tags or notes), and the older `filter`. Whoever matches is
 * listed with why, most reasons first, then latest contact; never cut short.
 */
export async function listContacts(ctx: Ctx, actor: Actor, opts: { view?: string; tags?: string[]; q?: string; filter?: string } = {}) {
  const snap = await active(ctx);
  readable(snap, actor);
  const { groups } = snap.contacts;
  if (opts.view !== undefined && !(VIEWS as readonly string[]).includes(opts.view)) throw invalid("bad_view", `view is ${VIEWS.join(", ")}`);
  const filter = opts.filter ?? "all";
  if (!FILTERS.includes(filter)) throw invalid("bad_filter", "filter is all, threads, hand or suppressed");
  const q = (opts.q ?? "").trim();
  if (q.length > 200) throw invalid("bad_query", "a search is at most 200 characters");
  const tags = (opts.tags ?? []).map((t) => filterTag(t, groups) ?? (() => { throw invalid("bad_tag", `'${t}' is not a tag filter: write group:value, or group: for those with none (groups: ${groups.map((g) => g.group).join(", ")})`); })());
  const all = await book(ctx.sql, snap, actor);
  const base = (opts.view === undefined ? all : inView(all, opts.view as View))
    .filter((c) => filter === "all" || (filter === "threads" ? c.threads > 0 : filter === "hand" ? c.source === "hand" : !!c.suppressed));
  const { shown } = find(base, q, tags, groups), words = wordsOf(q);
  const edit = mayWrite(snap, actor);
  return { contacts: shown.map(({ c, why }) => ({ ...c, why: why.map((r) => reasonText(r, groups, words)) })), total: base.length, groups, can_edit: edit, can_delete: edit && adminActor(snap, actor) };
}

/** The one contact with this ID or address, or 404: someone hidden from this actor is not found either. */
export async function one(q: Sql | Tx, snap: Snapshot, actor: Actor, ref: string): Promise<Contact> {
  const address = ref.includes("@") ? ref.trim().toLowerCase() : (await q<{ address: string }[]>`select address from email_contacts where id = ${ref}`)[0]?.address;
  const [c] = address ? await book(q, snap, actor, [address]) : [];
  if (!c) throw notFound("contact");
  return c;
}

const latestFirst = (a: Contact, b: Contact) => +(b.last_mail_at ?? 0) - +(a.last_mail_at ?? 0) || nameOf(a).localeCompare(nameOf(b));

/** One person; the threads they mailed on that this actor may read, latest first; who else is at their company, and the documents about it. */
export async function getContact(ctx: Ctx, actor: Actor, ref: string) {
  const snap = await active(ctx);
  readable(snap, actor);
  const c = await one(ctx.sql, snap, actor, ref);
  const mail = await ctx.sql<{ id: string; title: string; state: string; channel_id: string; last_at: Date }[]>`
    select t.id, t.title, t.state, t.channel_id, max(m.at) last_at from ${mailed(ctx.sql)} m join threads t on t.id = m.thread_id
    where t.channel_id = any(${channelsOf(snap, actor)}) and m.address = ${c.address}
    group by t.id, t.title, t.state, t.channel_id order by last_at desc`;
  const edit = mayWrite(snap, actor), { groups } = snap.contacts;
  const company = c.tags.find((t) => groupOf(t.tag) === COMPANY)?.tag;
  const there = company ? await ctx.sql<{ address: string }[]>`
    select x.address from email_contacts x join email_contact_tags g on g.contact_id = x.id and g.undone_at is null where g.tag = ${company} and x.id <> ${c.id}` : [];
  const team = there.length ? (await book(ctx.sql, snap, actor, there.map((x) => x.address))).filter((x) => !x.ignored).sort(latestFirst) : [];
  // A document's tag is as someone typed it: `tags` are the ones that mean this company, to open them all in Docs.
  const documents = company ? (await library(ctx, actor, {})).documents.flatMap((d) => {
    const tags = d.tags.filter((t) => filterTag(t, groups) === company);
    return tags.length ? [{ path: d.path, title: d.title, updated_at: d.updated_at, author: d.author, tags }] : [];
  }) : [];
  return {
    team: team.map(({ id, address, name, summary, tags }) => ({ id, address, name, summary, tags })), documents,
    // What waits for a yes, for who may say it.
    proposals: (await proposalCards(ctx.sql, snap, actor, c.id))[0]?.proposals ?? [],
    contact: c, groups: snap.contacts.groups, can_edit: edit, can_delete: edit && adminActor(snap, actor),
    mail: mail.map((m) => ({ id: m.id, title: m.title, state: m.state, channel_path: snap.channels.get(m.channel_id)!.path, last_at: m.last_at })),
  };
}

/**
 * What happened with a person, latest first: a line for each thread they mailed on (never what a mail says), and what was
 * written about them; an agent's change to them, or one accepted from an agent, with what undoes it. Notes are not in it:
 * they have their own place. `kind`: only those.
 */
export async function contactTimeline(ctx: Ctx, actor: Actor, ref: string, kind?: string): Promise<{ events: TimelineEvent[] }> {
  const snap = await active(ctx);
  readable(snap, actor);
  if (kind !== undefined && !(TIMELINE as readonly string[]).includes(kind)) throw invalid("bad_kind", `kind is ${TIMELINE.join(" or ")}`);
  const c = await one(ctx.sql, snap, actor, ref);
  const mail = kind === "changes" ? [] : (await ctx.sql<{ id: string; title: string; state: string; channel_id: string; at: Date; mails: number; message: string | null; inbound: boolean; author_id: string | null; due: boolean | null; flagged: boolean }[]>`
    with m as (select * from ${mailed(ctx.sql)} m where m.address = ${c.address}),
      latest as (select distinct on (thread_id) thread_id, at, message_id, inbound from m order by thread_id, at desc, message_id desc)
    select t.id, t.title, t.state, t.channel_id, l.at, l.message_id message, l.inbound, s.author_id, f.due,
           (select count(distinct m.message_id)::int from m where m.thread_id = t.id) mails, (select bool_and(m.flagged) from m where m.thread_id = t.id) flagged
    from latest l join threads t on t.id = l.thread_id left join messages s on s.id = l.message_id
      left join lateral (select bool_or(o.follow_up_state = 'due') due from email_outbound o
        where o.thread_id = t.id and o.follow_up_state in ('due', 'waiting') and ${c.address} = any(o.to_addrs || o.cc_addrs || o.bcc_addrs)) f on true
    where t.channel_id = any(${channelsOf(snap, actor)})`).map((m): MailEvent => ({
    kind: "email", at: m.at, thread: { id: m.id, title: m.title, state: m.state, channel_path: snap.channels.get(m.channel_id)!.path }, mails: m.mails, message: m.message,
    from: m.inbound ? null : handleOf(snap, m.author_id), follow_up: m.due === null ? null : m.due ? "due" : "waiting", flagged: m.flagged,
  }));
  const agents = kind === "email" ? [] : (await agentChanges(ctx.sql, snap, actor, { contact: c.id })).filter((x) => x.tags.length).map(({ contact: _, ...x }) => ({ kind: "agent" as const, ...x }));
  // A tag of those is told there: also those a decision wrote before it was undone and redone, each of which put another in its place.
  const told = ctx.sql`x.change_id is not null or exists (select 1 from email_contact_proposals p where p.contact_id = x.contact_id and p.change_id = any(${agents.map((a) => a.id)}) and (p.tag_id = x.id or (x.proposed_by is not null and x.added_at >= p.decided_at and x.tag = (select tag from email_contact_tags where id = p.tag_id))))`;
  const changes = kind === "email" ? [] : togetherAtOnce([
    ...(await ctx.sql<{ tag: string; added_by: string | null; added_at: Date; undone_by: string | null; undone_at: Date | null }[]>`
      select tag, added_by, added_at, undone_by, undone_at from email_contact_tags x where contact_id = ${c.id} and not (${told}) order by place, id`)
      .flatMap((t) => [{ at: t.added_at, by: handleOf(snap, t.added_by), added: t.tag }, ...(t.undone_at ? [{ at: t.undone_at, by: handleOf(snap, t.undone_by), removed: t.tag }] : [])]),
    ...(await ctx.sql<{ summary: string; summary_by: string | null; summary_at: Date }[]>`select summary, summary_by, summary_at from email_contacts where id = ${c.id} and summary_at is not null`)
      .map((x) => ({ at: x.summary_at, by: handleOf(snap, x.summary_by), summary: x.summary ? "wrote" as const : "cleared" as const })),
    ...(c.source === "hand" && c.added_by ? [{ at: c.created_at as Date, by: c.added_by, person: true }] : []),
  ]);
  return { events: [...mail, ...changes, ...agents].sort((a, b) => +b.at - +a.at) };
}

// ---- writing --------------------------------------------------------------------------------------------------------

/** This text, refused when it holds something a reader would not see. */
function seen(problem: string, what: string, text: string): string {
  const c = hiddenChar(text);
  if (c !== null) throw invalid(problem, `${what} holds a control or hidden character (U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}) that a reader would not see`);
  return text;
}
/** A line of plain text a reader sees whole: nothing hidden, no line break, at most `max` characters. */
export function line(field: string, v: unknown, max: number): string {
  if (typeof v !== "string") throw invalid("bad_contact", `${field} is text`);
  const text = v.trim();
  if (text.length > max || /[\r\n\u2028\u2029]/.test(text)) throw invalid("bad_contact", `${field} is one line of at most ${max} characters${text.length > max ? ` (this is ${text.length})` : ""}`);
  return seen("bad_contact", field, text);
}
export function tagOf(snap: Snapshot, typed: string): { tag: string; spelling: string } {
  const r = parseTag(line("a tag", typed, 200), snap.contacts.groups);
  if ("problem" in r) throw invalid("bad_tag", r.problem);
  return r;
}

/** What add and edit take. `organisation` and `note` are the older names of `company` and `summary`. */
function fields(input: Record<string, unknown>, also: string[]): { name?: string; summary?: string; company?: string; role?: string } {
  const given = Object.keys(input).filter((k) => input[k] !== undefined && input[k] !== null && !also.includes(k));
  const odd = given.find((k) => !["name", "summary", "note", "company", "organisation", "role"].includes(k));
  if (odd) throw invalid("bad_contact", odd === "address" ? "a contact's address does not change: add the new one" : `a contact has no '${odd}'`);
  const get = (k: string, old: string, max: number) => { const v = input[k] ?? input[old]; return v === undefined || v === null ? {} : { [k]: line(k, v, max) }; };
  return { ...get("name", "name", 120), ...get("summary", "note", SUMMARY_MAX), ...get(COMPANY, "organisation", 120), ...get(ROLE, "role", 120) };
}

/** Put a tag on a person, unless it is there: then only its spelling can change, for everyone. `place`: where another tag stood. */
export async function putTag(t: Tx, actor: Actor, contact: string, x: { tag: string; spelling: string }, place: Date | null = null): Promise<boolean> {
  const [had] = await t`update email_contact_tags set spelling = coalesce(nullif(${x.spelling}, ''), spelling), spelled_at = case when ${x.spelling} = '' then spelled_at else clock_timestamp() end, place = coalesce(${place}, place)
                        where contact_id = ${contact} and tag = ${x.tag} and undone_at is null returning 1`;
  if (had) return false;
  // Put back without a spelling, it keeps the one it had.
  await t`insert into email_contact_tags (id, contact_id, tag, spelling, added_by, place)
          values (${newId("xt")}, ${contact}, ${x.tag},
                  coalesce(nullif(${x.spelling}, ''), (select spelling from email_contact_tags where contact_id = ${contact} and tag = ${x.tag} order by undone_at desc limit 1), ''),
                  ${actor.memberId}, coalesce(${place}, clock_timestamp()))`;
  return true;
}
/** Take a tag off: its row stays, saying who did and when. */
const takeOff = async (t: Tx, actor: Actor, contact: string, tag: string) => (await t`
  update email_contact_tags set undone_by = ${actor.memberId}, undone_at = now() where contact_id = ${contact} and tag = ${tag} and undone_at is null returning 1`).length > 0;

/** Company or role as the person's line has it: replaced where it stands, or taken off with "". */
async function setLine(t: Tx, snap: Snapshot, actor: Actor, contact: string, group: string, text: string): Promise<void> {
  const next = text ? tagOf(snap, `${group}:${text}`) : null;
  const [was] = await t<{ tag: string; place: Date }[]>`
    select tag, place from email_contact_tags where contact_id = ${contact} and undone_at is null and starts_with(tag, ${`${group}:`}) order by place, id limit 1`;
  if (was && was.tag !== next?.tag) await takeOff(t, actor, contact, was.tag);
  if (next) await putTag(t, actor, contact, next, was?.place ?? null);
}

/** One change to one person: allowed, found, locked, then written with its event (`fn` calls `none` when nothing changed). `also`: more for the event to say. */
export async function change<T>(ctx: Ctx, actor: Actor, ref: string, kind: string, fn: (t: Tx, snap: Snapshot, c: Contact, none: () => void) => Promise<T>, also: { change_id?: string } = {}): Promise<T> {
  const snap = await active(ctx);
  writable(snap, actor);
  return tx(ctx.sql, async (t) => {
    await t`select 1 from email_contacts where id = ${ref} or address = ${ref.trim().toLowerCase()} for update`;
    const c = await one(t, snap, actor, ref);
    let changed = true;
    const r = await fn(t, snap, c, () => { changed = false; });
    if (changed) await emit(t, { kind: `email.contact_${kind}`, actor_id: actor.memberId, payload: { contact_id: c.id, ...also } });
    return r;
  });
}

/** Add a person by hand, with their company, role, tags and summary. Mails nobody, and makes nobody known to a thread. */
export async function addContactByHand(ctx: Ctx, actor: Actor, input: Record<string, unknown>): Promise<Contact> {
  const snap = await active(ctx);
  writable(snap, actor);
  const address = normAddress(typeof input["address"] === "string" ? input["address"] : "");
  if (!address) throw invalid("bad_address", "not an email address", { invalid: [{ path: "address", message: "not an address" }] });
  const f = fields(input, ["address", "tags"]);
  if (!f.name) throw invalid("missing_name", "a contact needs a name", { missing: ["name"] });
  const given = input["tags"] ?? [];
  if (!Array.isArray(given) || given.length > 50) throw invalid("bad_tag", "tags is a list of at most 50 group:value tags");
  const tags = [...(f.company ? [`${COMPANY}:${f.company}`] : []), ...(f.role ? [`${ROLE}:${f.role}`] : []), ...given].map((x) => tagOf(snap, x as string));
  return tx(ctx.sql, async (t) => {
    const id = newId("ec"), by = f.summary ? actor.memberId : null;
    const r = await t`insert into email_contacts (id, address, name, source, added_by, summary, summary_by, summary_at)
                      values (${id}, ${address}, ${f.name!}, 'hand', ${actor.memberId}, ${f.summary ?? ""}, ${by}, ${by ? new Date() : null}) on conflict (address) do nothing returning 1`;
    if (!r.length) {
      // That the address is there is all that is said of someone this member may not know about.
      const [c] = await book(t, snap, actor, [address]);
      throw conflict("contact_exists", `${address} is already in Rolodex`, c ? { contact: { id: c.id, name: c.name } } : {});
    }
    for (const x of tags) await putTag(t, actor, id, x);
    await emit(t, { kind: "email.contact_added", actor_id: actor.memberId, payload: { contact_id: id } });
    return one(t, snap, actor, id);
  });
}

/** Change a person's name, summary, company or role (the address stays: threads mailed it). */
export async function editContact(ctx: Ctx, actor: Actor, ref: string, input: Record<string, unknown>): Promise<Contact> {
  const f = fields(input, []);
  if (!Object.keys(f).length) throw invalid("nothing_to_change", "give a name, summary, company or role to change");
  if (f.name === "") throw invalid("missing_name", "a contact needs a name", { missing: ["name"] });
  return change(ctx, actor, ref, "edited", async (t, snap, c) => {
    if (f.name !== undefined) await t`update email_contacts set name = ${f.name}, updated_at = now() where id = ${c.id}`;
    if (f.summary !== undefined && f.summary !== (c.summary?.text ?? "")) {
      await t`update email_contacts set summary = ${f.summary}, summary_by = ${actor.memberId}, summary_at = now(), updated_at = now() where id = ${c.id}`;
    }
    if (f.company !== undefined) await setLine(t, snap, actor, c.id, COMPANY, f.company);
    if (f.role !== undefined) await setLine(t, snap, actor, c.id, ROLE, f.role);
    return one(t, snap, actor, c.id);
  });
}

/** Add a tag (`company:Acme Corp` is kept as `company:acme-corp`, with that spelling). */
export const tagContact = (ctx: Ctx, actor: Actor, ref: string, typed: string): Promise<{ contact: Contact; tag: string; added: boolean }> =>
  change(ctx, actor, ref, "tagged", async (t, snap, c, none) => {
    const x = tagOf(snap, typed);
    const added = await putTag(t, actor, c.id, x);
    if (!added && !x.spelling) none();
    return { contact: await one(t, snap, actor, c.id), tag: x.tag, added };
  });

/** Take a tag off. Its history stays (`tagHistory`). */
export const untagContact = (ctx: Ctx, actor: Actor, ref: string, typed: string): Promise<{ contact: Contact; tag: string }> =>
  change(ctx, actor, ref, "untagged", async (t, snap, c) => {
    const tag = filterTag(typed, snap.contacts.groups) ?? typed;
    if (!(await takeOff(t, actor, c.id, tag))) throw notFound(`tag ${tag} on this contact`);
    return { contact: await one(t, snap, actor, c.id), tag };
  });

/** Leave someone out of People, All addresses and the recipient picker, or (`false`) take them back, whatever the patterns say. */
export const ignoreContact = (ctx: Ctx, actor: Actor, ref: string, ignored: boolean): Promise<Contact> =>
  change(ctx, actor, ref, ignored ? "ignored" : "unignored", async (t, snap, c) => {
    await t`update email_contacts set ignored = ${ignored}, ignored_by = ${actor.memberId}, ignored_at = now(), updated_at = now() where id = ${c.id}`;
    return one(t, snap, actor, c.id);
  });

// ---- notes ----------------------------------------------------------------------------------------------------------

export function noteBody(v: unknown): string {
  const text = typeof v === "string" ? v.replace(/\r\n?/g, "\n").trim() : "";
  if (!text) throw invalid("missing_body", "a note needs some text", { missing: ["body"] });
  if (text.length > NOTE_MAX) throw invalid("bad_note", `a note is at most ${NOTE_MAX} characters (this is ${text.length})`);
  return seen("bad_note", "the note", text);
}
/** No thread means everyone reads the note, so a link that got lost (a wrong key, an empty or odd value) is refused, never taken as none. */
function noteFields(input: Record<string, unknown>, takes: string[]): { body: string; thread: string | null } {
  const odd = Object.keys(input).find((k) => !takes.includes(k));
  if (odd !== undefined) throw invalid("bad_note", `this takes ${takes.join(" and ")}, not '${odd}'`);
  const thread = input["thread"] ?? null;
  if (thread !== null && (typeof thread !== "string" || !thread.trim())) throw invalid("bad_note", "thread is a thread's ID; leave it out for a note everyone who may use Rolodex reads", { invalid: [{ path: "thread", message: "not a thread ID" }] });
  return { body: noteBody(input["body"]), thread };
}

/** Write a note about a person, in Markdown, linked to a thread this member may read, or to none. */
export const addNote = (ctx: Ctx, actor: Actor, ref: string, input: Record<string, unknown>): Promise<{ contact: Contact; note: ContactNote }> =>
  change(ctx, actor, ref, "noted", async (t, snap, c) => {
    const { body, thread } = noteFields(input, ["body", "thread"]), id = newId("cn");
    if (thread && !(await t`select 1 from threads where id = ${thread} and channel_id = any(${channelsOf(snap, actor)})`).length) throw notFound("thread");
    await t`insert into email_contact_notes (id, contact_id, body, added_by, thread_id) values (${id}, ${c.id}, ${body}, ${actor.memberId}, ${thread})`;
    const contact = await one(t, snap, actor, c.id);
    return { contact, note: contact.notes.find((n) => n.id === id)! };
  });

/** The note with this ID, if this actor may read it (one from the old contact book: if they know the person); a deleted one only for who deleted it and for administrators. */
async function noteRow(q: Sql | Tx, snap: Snapshot, actor: Actor, id: string, lock = false): Promise<NoteRow> {
  const [n] = await q<(NoteRow & { address: string })[]>`
    select n.*, nt.title, nt.channel_id, c.address from email_contact_notes n join email_contacts c on c.id = n.contact_id left join threads nt on nt.id = n.thread_id
    where n.id = ${id} and ${noteReadable(q, channelsOf(snap, actor))} and (n.undone_at is null or n.undone_by = ${actor.memberId} or ${adminActor(snap, actor)}) ${lock ? q`for update of n` : q``}`;
  if (!n || (n.added_by === null && !(await book(q, snap, actor, [n.address])).length)) throw notFound("note");
  return n;
}
/** One change to one note (`fn` says whether it changed anything). The contact is null when the note was all that made them known here. */
async function changeNote(ctx: Ctx, actor: Actor, id: string, kind: string, fn: (t: Tx, snap: Snapshot, n: NoteRow) => Promise<boolean>): Promise<{ contact: Contact | null; note: ContactNote }> {
  const snap = await active(ctx);
  writable(snap, actor);
  return tx(ctx.sql, async (t) => {
    const n = await noteRow(t, snap, actor, id, true);
    if (await fn(t, snap, n)) await emit(t, { kind: `email.contact_note_${kind}`, actor_id: actor.memberId, payload: { contact_id: n.contact_id } });
    const [c] = await t<{ address: string }[]>`select address from email_contacts where id = ${n.contact_id}`;
    return { contact: (await book(t, snap, actor, [c!.address]))[0] ?? null, note: noteOf(snap, actor, await noteRow(t, snap, actor, id)) };
  });
}

/** Change a note's text: its author only. */
export const editNote = (ctx: Ctx, actor: Actor, id: string, input: Record<string, unknown>) => changeNote(ctx, actor, id, "edited", async (t, _, n) => {
  if (n.undone_at) throw notFound("note");
  if (n.added_by !== actor.memberId) throw forbidden("only its author edits a note");
  const { body } = noteFields(input, ["body"]);
  return (await t`update email_contact_notes set body = ${body}, edited_at = now() where id = ${id} and body <> ${body} returning 1`).length > 0;
});

/** Delete a note: its author, or an administrator. Its text is kept, so they can put it back (`restoreNote`). */
export const removeNote = (ctx: Ctx, actor: Actor, id: string) => changeNote(ctx, actor, id, "removed", async (t, snap, n) => {
  if (n.undone_at) throw notFound("note");
  if (n.added_by !== actor.memberId && !adminActor(snap, actor)) throw forbidden(n.change_id ? `an agent's note is undone, by anyone who may use Rolodex: mue contacts undo ${id}` : "only its author or an administrator deletes a note");
  await t`update email_contact_notes set undone_by = ${actor.memberId}, undone_at = now() where id = ${id}`;
  return true;
});
/** Put a deleted note back as it was: whoever deleted it, or an administrator. */
export const restoreNote = (ctx: Ctx, actor: Actor, id: string) => changeNote(ctx, actor, id, "restored", async (t) =>
  (await t`update email_contact_notes set undone_by = null, undone_at = null where id = ${id} and undone_at is not null returning 1`).length > 0);

/** Where a note came from: who wrote it, about whom, when, from what, and who deleted it. */
export async function noteSource(ctx: Ctx, actor: Actor, id: string) {
  const snap = await active(ctx);
  readable(snap, actor);
  const n = await noteRow(ctx.sql, snap, actor, id);
  const [c] = await ctx.sql<{ id: string; address: string; name: string }[]>`select id, address, name from email_contacts where id = ${n.contact_id}`;
  return { ...noteOf(snap, actor, n), contact: c!, undone_by: handleOf(snap, n.undone_by), undone_at: n.undone_at };
}

/** Delete a person and everything written about them (admins). Their mail stays on its threads, and a later mail adds the address back. */
export const removeContact = (ctx: Ctx, actor: Actor, ref: string): Promise<{ removed: boolean }> =>
  change(ctx, actor, ref, "removed", async (t, snap, c) => {
    if (!adminActor(snap, actor)) throw forbidden("only an administrator deletes a person: ignore them to leave them out");
    await t`delete from email_contacts where id = ${c.id}`;
    return { removed: true };
  });

// ---- tags: suggestions and history ----------------------------------------------------------------------------------

/** The tags in use that a half-typed one could mean (none typed: all), with how many people and documents carry each. */
export async function suggestTags(ctx: Ctx, actor: Actor, typed = "") {
  const snap = await active(ctx);
  readable(snap, actor);
  const { groups } = snap.contacts, people = await book(ctx.sql, snap, actor);
  // Documents have groups of their own (`maturity:draft`): theirs are suggested only in a group that is about people here.
  const about = groupsWith(groups, people.flatMap((c) => (c.ignored ? [] : c.tags.map((t) => t.tag))));
  const docs = (await library(ctx, actor, {})).documents.flatMap((d) => [...new Set(d.tags.flatMap((t) => filterTag(t) ?? []))])
    .filter((t) => !t.endsWith(":") && about.some((g) => g.group === groupOf(t)));
  return { tags: matchingTags(vocabulary(people, groups, docs), typed, groups), groups };
}

/** Where a person's tag came from: each time it was put on, by whom, from what, and who took it off. Latest first. */
export async function tagHistory(ctx: Ctx, actor: Actor, ref: string, typed: string) {
  const snap = await active(ctx);
  readable(snap, actor);
  const c = await one(ctx.sql, snap, actor, ref);
  const tag = filterTag(typed, snap.contacts.groups) ?? typed;
  const rows = await ctx.sql<(TagRow & { title: string | null })[]>`
    select x.id, x.contact_id, x.tag, x.source, x.added_by, x.proposed_by, x.added_at, x.undone_by, x.undone_at, x.change_id, ${evidenceOf(ctx.sql, channelsOf(snap, actor))}, e.title
    from email_contact_tags x left join threads e on e.id = x.evidence_thread_id
    where x.contact_id = ${c.id} and x.tag = ${tag} order by x.added_at desc, x.id desc`;
  if (!rows.length) throw notFound(`tag ${tag} on this contact`);
  return {
    tag, label: c.tags.find((t) => t.tag === tag)?.label ?? tagLabel(tag, snap.contacts.groups), on: rows.some((r) => !r.undone_at),
    history: rows.map((r) => ({
      id: r.id, agent: r.change_id !== null, source: r.source, by: handleOf(snap, r.added_by), proposed_by: handleOf(snap, r.proposed_by), at: r.added_at, evidence: r.evidence, thread: r.evidence_thread_id, title: r.evidence_thread_id && r.title, undone_by: handleOf(snap, r.undone_by), undone_at: r.undone_at,
    })),
  };
}
