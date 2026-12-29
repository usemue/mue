// What agents write in Rolodex themselves, how that is undone, and What's new (ADR 0024). An agent the configuration names
// (`contacts: agents:`) adds a tag or a note from the thread it works on, with one line of why; it is on the person at once,
// marked as the agent's. A run that reads outside mail never does, whoever it is: it proposes (proposals.ts).
import { adminActor, admissionOf, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound } from "../domain/problem.ts";
import { SUMMARY_MAX, tagLabel, TOGETHER, type BookChange, type Contact, type ContactNote, type Decided } from "../domain/rolodex.ts";
import { active } from "./config.ts";
import { addNote, book, channelsOf, handleOf, line, mayWrite, noteBody, noteOf, noteReadable, one, readable, tagContact, tagOf, writable, type NoteRow } from "./contacts.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import * as proposals from "./proposals.ts";
import { scrubberForClaim } from "./secrets.ts";
import { sinceOf } from "./transcripts.ts";

// ---- an agent writes ------------------------------------------------------------------------------------------------

/** Put a tag on a person: by hand, or by a run, with its evidence. `change` undoes what a run wrote. */
export async function tag(ctx: Ctx, actor: Actor, ref: string, input: Record<string, unknown>): Promise<{ contact: Contact; tag: string; added: boolean; change?: string }> {
  if (typeof input["tag"] !== "string") throw invalid("missing_tag", "tag is group:value, like role:teacher", { missing: ["tag"] });
  if (!actor.claimId) {
    const odd = Object.keys(input).find((k) => k !== "tag");
    if (odd !== undefined) throw invalid("bad_tag", `a tag you add yourself takes no ${odd}: say why in a note`);
    return tagContact(ctx, actor, ref, input["tag"]);
  }
  return fromRun(ctx, actor, actor.claimId, ref, input, "tag", async (t, snap, c, w) => {
    const x = tagOf(snap, input["tag"] as string);
    if (c.tags.some((y) => y.tag === x.tag)) return { contact: c, tag: x.tag, added: false };
    await notUndone(t, snap, c, w.thread, x.tag, t`
      select undone_by "by", undone_at at from email_contact_tags where contact_id = ${c.id} and tag = ${x.tag} and evidence_thread_id = ${w.thread} and undone_at is not null
      union all select coalesce(undone_by, decided_by), coalesce(undone_at, decided_at) from email_contact_proposals where contact_id = ${c.id} and tag = ${x.tag} and thread_id = ${w.thread} and ${decided(t)}`);
    const change = await changeId(t, actor, c, w.thread);
    await proposals.write(t, c.id, x, { by: actor.memberId, proposed: null, source: "thread", thread: w.thread, typed: false, evidence: w.evidence, change });
    await w.wrote("tagged", change);
    return { contact: await one(t, snap, actor, c.id), tag: x.tag, added: true, change };
  });
}

/**
 * Write a note about a person: a person's, or a run's, which is always about its own thread. Its agent may work in a channel it
 * does not read: it is given its own note back, and of someone else's that says the same, only that it is there (no `note`).
 */
export async function note(ctx: Ctx, actor: Actor, ref: string, input: Record<string, unknown>): Promise<{ contact: Contact; note: ContactNote | null; added?: boolean; change?: string }> {
  if (!actor.claimId) return addNote(ctx, actor, ref, input);
  return fromRun(ctx, actor, actor.claimId, ref, input, "body", async (t, snap, c, w) => {
    const body = noteBody(w.scrub(input["body"]));
    // Read from the table, its own first: `c.notes` has only what its agent may read.
    const there = async () => (await t<NoteRow[]>`
      select n.*, nt.title, nt.channel_id from email_contact_notes n join threads nt on nt.id = n.thread_id
      where n.contact_id = ${c.id} and n.thread_id = ${w.thread} and n.body = ${body} and n.undone_at is null order by n.added_by is not distinct from ${actor.memberId} desc, n.added_at desc limit 1`)[0];
    const had = await there();
    if (had) return { contact: c, note: had.added_by === actor.memberId || channelsOf(snap, actor).includes(had.channel_id!) ? noteOf(snap, actor, had) : null, added: false };
    await notUndone(t, snap, c, w.thread, "this note", t`
      select undone_by "by", undone_at at from email_contact_notes where contact_id = ${c.id} and body = ${body} and thread_id = ${w.thread} and undone_at is not null
      union all select coalesce(undone_by, decided_by), coalesce(undone_at, decided_at) from email_contact_proposals where contact_id = ${c.id} and note = ${body} and thread_id = ${w.thread} and ${decided(t)}`);
    const change = await changeId(t, actor, c, w.thread);
    await t`insert into email_contact_notes (id, contact_id, body, source, added_by, thread_id, evidence, change_id) values (${newId("cn")}, ${c.id}, ${body}, 'thread', ${actor.memberId}, ${w.thread}, ${w.evidence}, ${change})`;
    await w.wrote("noted", change);
    return { contact: await one(t, snap, actor, c.id), note: noteOf(snap, actor, (await there())!), added: true, change };
  });
}

interface Writing { thread: string; evidence: string; scrub: (v: unknown) => unknown; wrote: (kind: string, change: string) => Promise<void> }

/**
 * One thing a run writes itself: its claim still holds its thread, that thread has no outside mail, and the configuration
 * names its agent, all read in this transaction. Anyone else's run is told to propose. Then the person, whom the agent must
 * know, is locked, and `fn` writes.
 */
async function fromRun<T>(ctx: Ctx, actor: Actor, claimId: string, ref: string, input: Record<string, unknown>, what: "tag" | "body", fn: (t: Tx, snap: Snapshot, c: Contact, w: Writing) => Promise<T>): Promise<T> {
  const scrubText = await scrubberForClaim(ctx, claimId), scrub = (v: unknown) => (typeof v === "string" ? scrubText(v) : v);
  const odd = Object.keys(input).find((k) => ![what, "evidence", "thread"].includes(k));
  if (odd !== undefined) throw invalid("bad_contact", `this takes ${what}, evidence and thread, not '${odd}'`);
  if (what === "tag" && scrub(input["tag"]) !== input["tag"]) throw invalid("bad_tag", "the tag holds a secret this run was given");
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor)), me = handleOf(snap, actor.memberId)!;
    const [th] = await t<{ id: string; trust: string }[]>`select t.id, t.trust from claims c join threads t on t.id = c.thread_id and t.claim_id = c.id where c.id = ${claimId}`;
    if (!th) throw forbidden("a run writes only while it works on its thread");
    const instead = `propose it, and a person decides: mue contacts propose <address> --thread ${th.id}`;
    if (actor.untrusted || th.trust !== "trusted") throw forbidden(`a run that reads outside mail does not write in Rolodex: ${instead}`);
    if (!snap.contacts.agents.includes(me)) throw forbidden(`@${me} is not one of the agents that write in Rolodex themselves (contacts: agents: in taxonomy/tags.yaml): ${instead}`);
    readable(snap, actor);
    if (input["thread"] !== undefined && input["thread"] !== th.id) throw forbidden(`a run writes only from the thread it works on (${th.id})`);
    const evidence = line("evidence", scrub(input["evidence"] ?? ""), SUMMARY_MAX);
    if (!evidence) throw invalid("missing_evidence", "say in one line what you read that shows this: --evidence \"…\"", { missing: ["evidence"] });
    await t`select 1 from email_contacts where id = ${ref} or address = ${ref.trim().toLowerCase()} for update`;
    const c = await one(t, snap, actor, ref);
    if (c.ignored) throw conflict("contact_ignored", `${c.address} is ignored: leave them out`);
    return fn(t, snap, c, { thread: th.id, evidence, scrub, wrote: (kind, change) => emit(t, { kind: `email.contact_${kind}`, actor_id: actor.memberId, claim_id: claimId, payload: { contact_id: c.id, thread_id: th.id, change_id: change } }) });
  });
}

/** A proposal someone decided. One whose dismissal was undone waits again: nobody has. */
const decided = (t: Tx) => t`change_id is not null and (accepted or undone_at is null)`;

/** An undo sticks: what someone took off, turned down or undid is not written again from the same thread. `said`: each time, by whom. */
async function notUndone(t: Tx, snap: Snapshot, c: Contact, thread: string, what: string, said: ReturnType<Tx>): Promise<void> {
  const [no] = await t<{ by: string | null }[]>`select "by" from (${said}) x order by at desc limit 1`;
  if (no) throw conflict("undone_before", `@${handleOf(snap, no.by)} decided against ${what} on ${c.name || c.address}, read from ${thread}: it is not added again from the same thread. Leave it`);
}

/** What one run writes about one person within ten minutes is one change, unless some of it was undone since. */
async function changeId(t: Tx, actor: Actor, c: Contact, thread: string): Promise<string> {
  const [now] = await t<{ change_id: string }[]>`
    select change_id from (
      select change_id, added_at, undone_at from email_contact_tags where contact_id = ${c.id} and added_by = ${actor.memberId} and evidence_thread_id = ${thread}
      union all select change_id, added_at, undone_at from email_contact_notes where contact_id = ${c.id} and added_by = ${actor.memberId} and thread_id = ${thread}
    ) x where change_id is not null group by change_id
    having bool_and(undone_at is null) and min(added_at) > now() - ${TOGETHER} * interval '1 millisecond' order by min(added_at) desc limit 1`;
  return now?.change_id ?? newId("cx");
}

// ---- undo and redo --------------------------------------------------------------------------------------------------

export type Undone = Decided & { undone: boolean; agent: string | null };

/**
 * Undo by ID: a change (`cx_…`) an agent wrote, or one tag or note of it (`xt_…`, `cn_…`), taken off the person; or a
 * person's decision on proposals (`proposals.undo`). Anyone who may write in the book and knows the person, whoever wrote it.
 */
export const undo = (ctx: Ctx, actor: Actor, id: string) => again(ctx, actor, id, false);
/** What was undone, back as the agent wrote it. A change: what its last undo took off, so a tag taken off by hand before that stays off. */
export const redo = (ctx: Ctx, actor: Actor, id: string) => again(ctx, actor, id, true);

async function again(ctx: Ctx, actor: Actor, id: string, back: boolean): Promise<Undone> {
  const snap = await active(ctx);
  writable(snap, actor);
  const [of] = await ctx.sql<{ contact_id: string }[]>`
    select contact_id from email_contact_tags where change_id is not null and ${id} in (id, change_id) union select contact_id from email_contact_notes where change_id is not null and ${id} in (id, change_id)`;
  if (!of) return { ...(await (back ? proposals.redo : proposals.undo)(ctx, actor, id)), agent: null };
  return tx(ctx.sql, async (t) => {
    const [who] = await t<{ id: string; address: string; name: string }[]>`select id, address, name from email_contacts where id = ${of.contact_id} for update`;
    const items = await t<{ id: string; tag: string | null; by: string; undone_by: string | null; undone_at: Date | null; last: boolean | null }[]>`
      select x.*, undone_at = max(undone_at) over () last from (
      select id, tag, added_by "by", undone_by, undone_at from email_contact_tags where change_id is not null and ${id} in (id, change_id)
      union all select n.id, null, n.added_by, n.undone_by, n.undone_at from email_contact_notes n join threads nt on nt.id = n.thread_id
        where n.change_id is not null and ${id} in (n.id, n.change_id) and ${noteReadable(t, channelsOf(snap, actor))}) x`;
    const c = who && (await book(t, snap, actor, [who.address]))[0];
    // Someone a note alone made known is still known to who undid it, so they can take that back.
    if (!who || !items.length || (!c && !items.some((x) => !x.tag && x.undone_by === actor.memberId))) throw notFound("change");
    // With some of it on them, the last undo was of a part, by its own ID or by hand, or was redone already.
    const live = items.filter((x) => !x.undone_at), todo = !back ? live : live.length ? [] : items.filter((x) => x.last);
    if (!todo.length) throw conflict(back ? "not_undone" : "already_undone", back ? (live.length < items.length ? "only a part of this is off: redo that part by its own ID (mue contacts why)" : "this was not undone") : `@${handleOf(snap, items[0]!.undone_by)} undid this already`);
    const r: Undone = { change: id, accepted: true, contact: who, added: [], notes: 0, already: [], left: 0, undone: !back, agent: handleOf(snap, items[0]!.by) };
    const by = back ? null : actor.memberId, at = back ? null : t`now()`;
    for (const x of todo) {
      if (!x.tag) {
        await t`update email_contact_notes set undone_by = ${by}, undone_at = ${at} where id = ${x.id}`;
        r.notes++;
        continue;
      }
      // Added by hand since: theirs stays. Read from the table, as this actor may not see the person now.
      if (back && (await t`select 1 from email_contact_tags where contact_id = ${who.id} and tag = ${x.tag} and undone_at is null`).length) {
        r.already.push({ tag: x.tag, label: tagLabel(x.tag, snap.contacts.groups), by: null });
        continue;
      }
      await t`update email_contact_tags set undone_by = ${by}, undone_at = ${at} where id = ${x.id}`;
      r.added.push({ tag: x.tag, label: tagLabel(x.tag, snap.contacts.groups) });
    }
    const shown = back ? (await book(t, snap, actor, [who.address]))[0] : c;
    if (shown) {
      r.added = proposals.asShown(r.added, shown);
      r.already = r.already.map((x) => { const had = shown.tags.find((y) => y.tag === x.tag); return had ? { tag: had.tag, label: had.label, by: had.by } : x; });
    }
    if (r.added.length || r.notes) await emit(t, { kind: back ? "email.contact_redone" : "email.contact_undone", actor_id: actor.memberId, payload: { contact_id: who.id, change_id: id } });
    return r;
  });
}

// ---- what was changed -----------------------------------------------------------------------------------------------

interface ItemRow {
  change: string; agent: boolean; contact_id: string; by: string; at: Date; proposed_by: string | null;
  id: string; tag: string | null; spelling: string; body: string | null; evidence: string | null; thread_id: string | null; title: string | null; channel_id: string | null;
  undone_by: string | null; undone_at: Date | null; decision_undone: boolean; seen: boolean;
}

/**
 * What agents wrote about people, and what people accepted from them, one entry for each change, latest first: about one
 * person, or all since a time. Only people this actor knows, and notes they may read; evidence and its thread only for who
 * reads that thread now. An undone note's text is for who undid it and for administrators.
 */
export async function agentChanges(q: Sql | Tx, snap: Snapshot, actor: Actor, only: { contact: string } | { since: Date }): Promise<(BookChange & { contact: Pick<Contact, "id" | "address" | "name"> })[]> {
  const channels = channelsOf(snap, actor), admin = adminActor(snap, actor), edit = mayWrite(snap, actor);
  // A change is as old as the first of it, so one that began before `since` is read whole, and left out below.
  const from = "since" in only ? new Date(+only.since - TOGETHER) : null;
  const where = (contact: ReturnType<Sql>, at: ReturnType<Sql>) => ("contact" in only ? q`${contact} = ${only.contact}` : q`${at} >= ${from}`);
  const rows = await q<ItemRow[]>`
    with decided as (
      select p.* from email_contact_proposals p where p.accepted and ${where(q`p.contact_id`, q`p.decided_at`)}
        and exists (select 1 from email_contact_proposals a where a.change_id = p.change_id and a.accepted and a.source = 'email')
    ), item as (
      select change_id change, true agent, contact_id, added_by "by", added_at at, null proposed_by, id, tag, spelling, null body, evidence, evidence_thread_id thread_id, undone_by, undone_at, false decision_undone, place
        from email_contact_tags x where change_id is not null and ${where(q`x.contact_id`, q`x.added_at`)}
      union all select change_id, true, contact_id, added_by, added_at, null, id, null, '', body, evidence, thread_id, undone_by, undone_at, false, added_at
        from email_contact_notes n where change_id is not null and ${where(q`n.contact_id`, q`n.added_at`)}
      union all select p.change_id, false, p.contact_id, p.decided_by, p.decided_at, p.proposed_by, x.id, x.tag, x.spelling, null, x.evidence, p.thread_id, x.undone_by, x.undone_at, p.undone_at is not null, x.place
        from decided p join email_contact_tags x on x.id = p.tag_id
      union all select p.change_id, false, p.contact_id, p.decided_by, p.decided_at, p.proposed_by, n.id, null, '', n.body, null, p.thread_id, n.undone_by, n.undone_at, p.undone_at is not null, n.added_at
        from decided p join email_contact_notes n on n.id = p.note_id
    )
    select i.*, t.title, t.channel_id, (i.thread_id is null or t.channel_id = any(${channels})) seen from item i left join threads t on t.id = i.thread_id
    where i.tag is not null or i.thread_id is null or t.channel_id = any(${channels}) order by i.place, i.id`;
  const who = new Map((await q<{ id: string; address: string; name: string }[]>`select id, address, name from email_contacts where id = any(${[...new Set(rows.map((r) => r.contact_id))]})`).map((c) => [c.id, c]));
  const known = new Map((await book(q, snap, actor, [...who.values()].map((c) => c.address))).map((c) => [c.id, c]));
  const changes = new Map<string, ItemRow[]>();
  for (const r of rows) changes.set(r.change, [...(changes.get(r.change) ?? []), r]);
  return [...changes].flatMap(([id, items]) => {
    const first = items[0]!, at = new Date(Math.min(...items.map((x) => +x.at))), c = known.get(first.contact_id);
    if ("since" in only && at < only.since) return [];
    if (!c && !items.some((x) => !x.tag && x.undone_by === actor.memberId)) return [];
    const off = (x: ItemRow) => (x.undone_at ? { by: handleOf(snap, x.undone_by), at: x.undone_at } : null);
    const live = items.some((x) => !x.undone_at), seen = items.some((x) => x.seen);
    const change: BookChange = {
      id, at, by: handleOf(snap, first.by), agent: first.agent, proposed_by: [...new Set(items.flatMap((x) => handleOf(snap, x.proposed_by) ?? []))],
      tags: items.filter((x) => x.tag).map((x) => ({ id: x.id, tag: x.tag!, label: c?.tags.find((y) => y.tag === x.tag)?.label ?? tagLabel(x.tag!, snap.contacts.groups, x.spelling), undone: off(x) })),
      notes: items.filter((x) => !x.tag).map((x) => ({ id: x.id, body: !x.undone_at || x.undone_by === actor.memberId || admin ? x.body : null, undone: off(x) })),
      from: [...new Map(items.filter((x) => x.thread_id && x.seen).map((x) => [`${x.thread_id} ${x.evidence ?? ""}`, { evidence: x.evidence, id: x.thread_id!, title: x.title!, channel_path: snap.channels.get(x.channel_id!)!.path }])).values()],
      undone: live ? null : off(items.reduce((a, b) => (+b.undone_at! > +a.undone_at! ? b : a))),
      // A decision is undone and redone by who reads what it was about; one whose tags were taken off by hand, by nobody.
      can: !edit ? null : first.agent ? (live ? "undo" : "redo") : !seen ? null : items.some((x) => x.decision_undone) ? "redo" : live ? "undo" : null,
    };
    return [{ ...change, contact: who.get(first.contact_id)! }];
  }).sort((a, b) => +b.at - +a.at || (a.id < b.id ? 1 : -1));
}

/** What's new: every change by an agent, or accepted from one, since then (14 days), and how many people have more waiting for a yes. */
export async function whatsNew(ctx: Ctx, actor: Actor, opts: { by?: string; since?: string; source?: string }) {
  const snap = await active(ctx);
  readable(snap, actor);
  if (opts.by !== undefined && opts.by !== "agents") throw invalid("bad_by", "by is agents: what agents wrote, and what people accepted from them");
  if (opts.source !== undefined && opts.source !== "email" && opts.source !== "thread") throw invalid("bad_source", "source is email (accepted from what an agent read in outside mail) or thread (written by an agent itself)");
  const since = sinceOf(opts.since, 14), changes = (await agentChanges(ctx.sql, snap, actor, { since })).filter((c) => !opts.source || c.agent === (opts.source === "thread"));
  const waiting = (await proposals.proposalCards(ctx.sql, snap, actor)).filter((c) => c.proposals.some((p) => p.agent && !p.on)).length;
  return { since, changes, waiting, groups: snap.contacts.groups };
}
