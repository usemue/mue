// Rolodex proposals (ADR 0024): a tag or a note someone thinks belongs on a person, waiting for a person's yes. An agent's
// run proposes from what it read in its own thread's mail; a teammate may suggest too. Nothing here is on the person until
// someone accepts it, and what they accept is written as theirs. A run is never told anything about the book: whatever the
// book holds, it gets the same answer.
import { admissionOf, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound } from "../domain/problem.ts";
import { ignoredBy, tagLabel, type Contact, type Decided, type Proposal, type ProposalCard, type Taken } from "../domain/rolodex.ts";
import { active } from "./config.ts";
import { book, change, channelsOf, handleOf, mailed, mayRead, mayWrite, noteBody, one, putTag, tagOf, writable } from "./contacts.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { scrubberForClaim } from "./secrets.ts";
import { getThread } from "./work.ts";

const TAGS_AT_ONCE = 20;
/** What one thread's runs may propose in all, so a mail cannot flood Needs me through them. */
const PER_THREAD = 200;

interface Row {
  id: string; contact_id: string; thread_id: string | null; tag: string | null; spelling: string; note: string | null; source: string; proposed_by: string; proposed_at: Date;
  change_id: string | null; accepted: boolean | null; tag_id: string | null; note_id: string | null; undone_by: string | null; undone_at: Date | null;
}
interface Waiting extends Row { address: string; ignored: boolean | null; title: string | null; channel_id: string | null; on_id: string | null; on_by: string | null; on_at: Date | null }

const OPEN = (q: Sql | Tx) => q`(not p.moot and (p.change_id is null or p.undone_at is not null))`;
/** A proposal about a thread is for who can read that thread's channel, now; one about none, for all who use the book. */
const seenBy = (q: Sql | Tx, channels: string[]) => q`(p.thread_id is null or t.channel_id = any(${channels}))`;

// ---- proposing ------------------------------------------------------------------------------------------------------

interface Asked { tags: { tag: string; spelling: string }[]; note: string | null; thread: string | null }
function asked(snap: Snapshot, input: Record<string, unknown>): Asked {
  const odd = Object.keys(input).find((k) => !["tags", "note", "thread"].includes(k));
  if (odd !== undefined) throw invalid("bad_proposal", `this takes tags, note and thread, not '${odd}'`);
  const given = input["tags"] ?? [];
  if (!Array.isArray(given) || given.length > TAGS_AT_ONCE) throw invalid("bad_tag", `tags is a list of at most ${TAGS_AT_ONCE} group:value tags`);
  const tags = [...new Map(given.map((x) => { const t = tagOf(snap, x as string); return [t.tag, t] as const; })).values()];
  const note = input["note"] === undefined || input["note"] === null ? null : noteBody(input["note"]);
  if (!tags.length && note === null) throw invalid("nothing_to_propose", "propose a tag, a note, or both");
  // As with a note: without its thread a proposal is everyone's to read, so a link that got lost is refused.
  const thread = input["thread"] ?? null;
  if (thread !== null && (typeof thread !== "string" || !thread.trim())) throw invalid("bad_proposal", "thread is a thread's ID", { invalid: [{ path: "thread", message: "not a thread ID" }] });
  return { tags, note, thread };
}
async function insert(t: Tx, actor: Actor, contact: string, thread: string | null, x: { tag?: string; spelling?: string; note?: string }, moot = false): Promise<void> {
  await t`insert into email_contact_proposals (id, contact_id, thread_id, tag, spelling, note, source, proposed_by, claim_id, moot)
          values (${newId("cp")}, ${contact}, ${thread}, ${x.tag ?? null}, ${x.spelling ?? ""}, ${x.note ?? null}, ${actor.claimId ? "email" : "manual"}, ${actor.memberId}, ${actor.claimId ?? null}, ${moot})`;
}

export interface Proposed { address: string; tags: string[]; note: boolean; thread: string | null }

/** Propose tags and a note for a person: a run about who mailed or was mailed on its own thread, a person about whom they know. */
export async function propose(ctx: Ctx, actor: Actor, ref: string, input: Record<string, unknown>): Promise<Proposed> {
  return actor.claimId ? proposeFromRun(ctx, actor, actor.claimId, ref, input) : suggest(ctx, actor, ref, input);
}

async function proposeFromRun(ctx: Ctx, actor: Actor, claimId: string, ref: string, raw: Record<string, unknown>): Promise<Proposed> {
  const scrub = await scrubberForClaim(ctx, claimId);
  for (const x of [ref, ...(Array.isArray(raw["tags"]) ? raw["tags"] : [])]) if (typeof x === "string" && scrub(x) !== x) throw invalid("bad_tag", "an address or a tag holds a secret this run was given");
  const input = typeof raw["note"] === "string" ? { ...raw, note: scrub(raw["note"]) } : raw;
  const address = ref.trim().toLowerCase();
  if (!address.includes("@")) throw invalid("bad_address", "a run names a person by the address on its thread");
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const x = asked(snap, input);
    if (!x.thread) throw invalid("missing_thread", "a run proposes from its own thread: --thread <id>", { missing: ["thread"] });
    const [th] = await t<{ claim_id: string | null; channel_id: string }[]>`select claim_id, channel_id from threads where id = ${x.thread}`;
    if (th?.claim_id !== claimId) throw forbidden("a run proposes only from the thread it is working on");
    if (!(await t`select 1 from ${mailed(t)} m where m.thread_id = ${x.thread} and m.address = ${address} limit 1`).length) throw forbidden(`${address} has not written or been written to on this thread: a run proposes only for people who have`);
    // From here on the answer is the same whatever the book holds.
    const answer: Proposed = { address, tags: x.tags.map((y) => y.tag), note: x.note !== null, thread: x.thread };
    const [c] = await t<{ id: string }[]>`select id from email_contacts where address = ${address} for update`;
    if (!c) return answer;
    const before = await t<{ tag: string | null; note: string | null }[]>`select tag, note from email_contact_proposals where contact_id = ${c.id} and thread_id = ${x.thread} and claim_id is not null`;
    const fresh = [...x.tags.filter((y) => !before.some((b) => b.tag === y.tag)), ...(x.note !== null && !before.some((b) => b.note === x.note) ? [{ note: x.note }] : [])];
    if (!fresh.length) return answer;
    const [had] = await t<{ n: number }[]>`select count(*)::int n from email_contact_proposals where thread_id = ${x.thread} and claim_id is not null`;
    if (had!.n + fresh.length > PER_THREAD) throw conflict("too_many_proposals", `this thread's runs have proposed ${had!.n} things: at most ${PER_THREAD}`);
    // On them already, or taken off after this thread put it on; a note, written from this thread, there or taken off: kept as asked, and never shown.
    const known = new Set((await t<{ tag: string }[]>`select tag from email_contact_tags where contact_id = ${c.id} and (undone_at is null or evidence_thread_id = ${x.thread})`).map((r) => r.tag));
    const noted = x.note !== null && (await t`select 1 from email_contact_notes where contact_id = ${c.id} and thread_id = ${x.thread} and body = ${x.note} limit 1`).length > 0;
    for (const y of fresh) await insert(t, actor, c.id, x.thread, y, "tag" in y ? known.has(y.tag) : noted);
    await emit(t, { kind: "email.contact_proposed", actor_id: actor.memberId, claim_id: claimId, payload: { contact_id: c.id, thread_id: x.thread } });
    return answer;
  });
}

const suggest = (ctx: Ctx, actor: Actor, ref: string, input: Record<string, unknown>): Promise<Proposed> =>
  change(ctx, actor, ref, "proposed", async (t, snap, c) => {
    const x = asked(snap, input);
    if (x.thread && !(await t`select 1 from threads where id = ${x.thread} and channel_id = any(${channelsOf(snap, actor)})`).length) throw notFound("thread");
    if (c.ignored) throw conflict("contact_ignored", `${c.address} is ignored, so nobody would see this: take them back first`);
    const waiting = (await proposalCards(t, snap, actor, c.id))[0]?.proposals ?? [];
    const label = (tag: string) => tagLabel(tag, snap.contacts.groups);
    for (const y of x.tags) {
      if (c.tags.some((h) => h.tag === y.tag)) throw conflict("already_there", `${label(y.tag)} (${y.tag}) is already on them`);
      if (waiting.some((w) => w.tag === y.tag)) throw conflict("already_proposed", `${label(y.tag)} (${y.tag}) is already proposed: accept it, or leave it to someone else`);
    }
    if (x.note !== null && waiting.some((w) => w.note === x.note)) throw conflict("already_proposed", "this note is already proposed");
    for (const y of [...x.tags, ...(x.note !== null ? [{ note: x.note }] : [])]) await insert(t, actor, c.id, x.thread, y);
    return { address: c.address, tags: x.tags.map((y) => y.tag), note: x.note !== null, thread: x.thread };
  });

// ---- what waits -----------------------------------------------------------------------------------------------------

/**
 * The open proposals this actor may decide, by person, or none for who may not write in the book (an agent is never sent
 * what a stranger's mail says of someone). Out: people ignored or whom they do not know, and a person whose every
 * proposal is on them already. A run's proposal is about someone who mailed on its thread, so who reads the thread knows them.
 */
async function waiting(q: Sql | Tx, snap: Snapshot, actor: Actor, contact?: string): Promise<Map<string, Waiting[]>> {
  const out = new Map<string, Waiting[]>();
  if (!mayRead(snap, actor) || !mayWrite(snap, actor)) return out;
  const rows = await q<Waiting[]>`
    select p.*, c.address, c.ignored, t.title, t.channel_id, h.id on_id, h.added_by on_by, h.added_at on_at
    from email_contact_proposals p join email_contacts c on c.id = p.contact_id left join threads t on t.id = p.thread_id
      left join email_contact_tags h on h.contact_id = p.contact_id and h.tag = p.tag and h.undone_at is null
    where ${OPEN(q)} and ${seenBy(q, channelsOf(snap, actor))} and c.ignored is not true ${contact ? q`and p.contact_id = ${contact}` : q``}
    order by p.proposed_at, p.id`;
  for (const r of rows) if (r.ignored === false || ignoredBy(r.address, snap.contacts.ignore) === null) out.set(r.contact_id, [...(out.get(r.contact_id) ?? []), r]);
  for (const [id, list] of out) if (list.every((r) => r.on_id)) out.delete(id);
  const unsure = [...out.values()].filter((list) => list.every((r) => r.source === "manual")).map((list) => list[0]!.address);
  if (unsure.length) {
    const known = new Set((await book(q, snap, actor, unsure)).map((c) => c.address));
    for (const [id, list] of out) if (unsure.includes(list[0]!.address) && !known.has(list[0]!.address)) out.delete(id);
  }
  return out;
}

/** How many people wait for a yes or a no from this actor. */
export const proposalCount = async (q: Sql | Tx, snap: Snapshot, actor: Actor): Promise<number> => (await waiting(q, snap, actor)).size;

/** A card for each person something is proposed for, latest proposal first; `contact`: only theirs. */
export async function proposalCards(q: Sql | Tx, snap: Snapshot, actor: Actor, contact?: string): Promise<ProposalCard[]> {
  const found = await waiting(q, snap, actor, contact);
  if (!found.size) return [];
  const rows = [...found.values()].flat(), { groups } = snap.contacts;
  const people = new Map((await book(q, snap, actor, [...new Set(rows.map((r) => r.address))])).map((c) => [c.id, c]));
  const flagged = new Set((await q<{ id: string }[]>`
    select p.id from email_contact_proposals p join email_contacts c on c.id = p.contact_id join ${mailed(q)} m on m.thread_id = p.thread_id and m.address = c.address
    where p.id = any(${rows.map((r) => r.id)}) group by p.id having bool_and(m.flagged)`).map((r) => r.id));
  const shown = (r: Waiting): Proposal => ({
    id: r.id, tag: r.tag, label: r.tag && tagLabel(r.tag, groups, people.get(r.contact_id)?.tags.find((t) => t.tag === r.tag)?.label ?? r.spelling), note: r.note,
    by: handleOf(snap, r.proposed_by), at: r.proposed_at, agent: r.source === "email",
    thread: r.thread_id ? { id: r.thread_id, title: r.title!, channel_path: snap.channels.get(r.channel_id!)!.path, flagged: flagged.has(r.id) } : null,
    on: r.on_id ? { by: handleOf(snap, r.on_by), at: r.on_at! } : null,
    undone: r.undone_at ? { change: r.change_id!, accepted: r.accepted!, by: handleOf(snap, r.undone_by), at: r.undone_at } : null,
  });
  return [...found].flatMap(([id, list]) => {
    const c = people.get(id);
    return c ? [{ contact: { id, address: c.address, name: c.name, summary: c.summary, person: c.person, tags: c.tags }, proposals: list.map(shown), last: +list.at(-1)!.proposed_at }] : [];
  }).sort((a, b) => b.last - a.last).map(({ contact, proposals }) => ({ contact, proposals }));
}

// ---- deciding -------------------------------------------------------------------------------------------------------

const ids = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw invalid("bad_decision", `${what} is a list of proposals' IDs`);
  return v as string[];
};

/**
 * Accept what is ticked and leave out the rest named: one decision, for everyone. Only named proposals are decided, so one
 * that came while the card was read still waits. A tag the person has stays as it is, whoever added it.
 */
export async function accept(ctx: Ctx, actor: Actor, ref: string, input: Record<string, unknown>): Promise<Decided> {
  const take = input["accept"];
  if (!Array.isArray(take) || !take.length) throw invalid("nothing_to_accept", "accept names the proposals to write; to write none of them, dismiss them");
  const taken: Taken[] = take.map((x) => {
    const { id, value } = (typeof x === "string" ? { id: x } : x ?? {}) as { id?: unknown; value?: unknown };
    if (typeof id !== "string" || (value !== undefined && typeof value !== "string")) throw invalid("bad_decision", "accept is a list of {id, value}: value is the tag or note as changed");
    return { id, ...(value !== undefined ? { value: value as string } : {}) };
  });
  return decide(ctx, actor, ref, taken, ids(input["leave"], "leave"));
}
/** Dismiss: write nothing, and keep them from coming back from the same thread: a tag, or a note with the same text. */
export async function dismiss(ctx: Ctx, actor: Actor, ref: string, input: Record<string, unknown>): Promise<Decided> {
  const leave = ids(input["ids"], "ids");
  if (!leave.length) throw invalid("nothing_to_dismiss", "ids names the proposals to dismiss", { missing: ["ids"] });
  return decide(ctx, actor, ref, [], leave);
}

async function decide(ctx: Ctx, actor: Actor, ref: string, taken: Taken[], leave: string[]): Promise<Decided> {
  const named = [...taken.map((x) => x.id), ...leave];
  if (new Set(named).size !== named.length) throw invalid("bad_decision", "a proposal is named once");
  const id = newId("cx");
  return change(ctx, actor, ref, taken.length ? "accepted" : "dismissed", async (t, snap, c) => {
    const rows = await t<(Row & { open: boolean; decided_by: string | null })[]>`
      select p.*, ${OPEN(t)} open from email_contact_proposals p left join threads t on t.id = p.thread_id
      where p.id = any(${named}) and p.contact_id = ${c.id} and not p.moot and ${seenBy(t, channelsOf(snap, actor))}`;
    if (rows.length !== named.length) throw notFound("proposal");
    const gone = rows.find((r) => !r.open);
    if (gone) throw conflict("proposal_decided", `@${handleOf(snap, gone.decided_by)} ${gone.accepted ? "accepted" : "left out"} one of these already: read them again`);
    const r: Decided = { change: id, accepted: taken.length > 0, contact: { id: c.id, address: c.address, name: c.name }, added: [], notes: 0, already: [], left: leave.length };
    for (const x of taken) {
      const p = rows.find((y) => y.id === x.id)!;
      let tagId: string | null = null, noteId: string | null = null;
      // Their own suggestion is theirs, as if written by hand.
      const proposed = p.proposed_by === actor.memberId ? null : p.proposed_by;
      if (p.note !== null) {
        const body = x.value === undefined ? p.note : noteBody(x.value);
        noteId = newId("cn");
        await t`insert into email_contact_notes (id, contact_id, body, source, added_by, proposed_by, thread_id) values (${noteId}, ${c.id}, ${body}, ${p.source}, ${actor.memberId}, ${proposed}, ${p.thread_id})`;
        r.notes++;
      } else {
        const given = x.value === undefined ? null : tagOf(snap, x.value);
        // The proposed tag typed without a spelling is the proposal as it was.
        const changed = given?.tag === p.tag && !given?.spelling ? null : given, tag = changed ?? { tag: p.tag!, spelling: p.spelling };
        tagId = await write(t, c.id, tag, { by: actor.memberId, proposed, source: p.source, thread: p.thread_id, typed: !!changed });
        if (tagId) r.added.push({ tag: tag.tag, label: "" });
        else if (!r.added.some((y) => y.tag === tag.tag)) {
          const had = c.tags.find((y) => y.tag === tag.tag)!;
          if (!r.already.some((y) => y.tag === had.tag)) r.already.push({ tag: had.tag, label: had.label, by: had.by });
        } else if (changed) await putTag(t, actor, c.id, changed); // written a moment ago for another of them: this spelling is typed
      }
      await t`update email_contact_proposals set change_id = ${id}, decided_by = ${actor.memberId}, decided_at = now(), accepted = true, tag_id = ${tagId}, note_id = ${noteId}, undone_by = null, undone_at = null where id = ${p.id}`;
    }
    if (leave.length) await t`update email_contact_proposals set change_id = ${id}, decided_by = ${actor.memberId}, decided_at = now(), accepted = false, tag_id = null, note_id = null, undone_by = null, undone_at = null where id = any(${leave})`;
    if (r.added.length) r.added = asShown(r.added, await one(t, snap, actor, c.id));
    return r;
  }, { change_id: id });
}

/** These tags with the names the person's page gives them. */
export const asShown = (tags: Decided["added"], c: Contact): Decided["added"] => tags.map((x) => ({ tag: x.tag, label: c.tags.find((t) => t.tag === x.tag)?.label ?? x.label }));

/** Put a tag an agent read on a person: its row, or null when they have it. Its spelling never renames a value others carry; one the accepter typed does, as by hand. */
export async function write(t: Tx, contact: string, x: { tag: string; spelling: string }, o: { by: string; proposed: string | null; source: string; thread: string | null; typed: boolean; evidence?: string; change?: string }): Promise<string | null> {
  const id = newId("xt");
  const [r] = await t`
    insert into email_contact_tags (id, contact_id, tag, spelling, source, added_by, proposed_by, evidence_thread_id, evidence, change_id)
    values (${id}, ${contact}, ${x.tag}, case when ${o.typed} or not exists (select 1 from email_contact_tags where tag = ${x.tag} and undone_at is null) then ${x.spelling} else '' end, ${o.source}, ${o.by}, ${o.proposed}, ${o.thread}, ${o.evidence ?? null}, ${o.change ?? null})
    on conflict (contact_id, tag) where undone_at is null do nothing returning 1`;
  return r ? id : null;
}

/** What a decision wrote, taken off again; its proposals wait once more. Anyone who may write in the book and read what they were about. */
export const undo = (ctx: Ctx, actor: Actor, id: string) => again(ctx, actor, id, false);
/** The same decision, after an undo: what it wrote, back as it was. */
export const redo = (ctx: Ctx, actor: Actor, id: string) => again(ctx, actor, id, true);

async function again(ctx: Ctx, actor: Actor, id: string, back: boolean): Promise<Decided & { undone: boolean }> {
  const snap = await active(ctx);
  writable(snap, actor);
  return tx(ctx.sql, async (t) => {
    await t`select 1 from email_contacts where id in (select contact_id from email_contact_proposals where change_id = ${id}) for update`;
    const rows = await t<(Row & { address: string })[]>`
      select p.*, c.address from email_contact_proposals p join email_contacts c on c.id = p.contact_id left join threads t on t.id = p.thread_id
      where p.change_id = ${id} and ${seenBy(t, channelsOf(snap, actor))} order by p.proposed_at, p.id`;
    const c = rows[0] && (await book(t, snap, actor, [rows[0].address]))[0];
    if (!c) throw notFound("change (or it was decided again since)");
    const todo = rows.filter((r) => (r.undone_at !== null) === back);
    if (!todo.length) throw conflict(back ? "not_undone" : "already_undone", back ? "this was not undone" : `@${handleOf(snap, rows[0]!.undone_by)} undid this already`);
    const r: Decided & { undone: boolean } = { change: id, accepted: todo.some((x) => x.accepted!), contact: { id: c.id, address: c.address, name: c.name }, added: [], notes: 0, already: [], left: todo.filter((x) => !x.accepted).length, undone: !back };
    for (const p of todo) {
      // As the database has it: a JavaScript date is less exact.
      const when = t`(select undone_at from email_contact_proposals where id = ${p.id})`;
      let tagId = p.tag_id;
      if (p.tag_id) {
        const [w] = await t<{ tag: string }[]>`select tag from email_contact_tags where id = ${p.tag_id}`;
        if (back) {
          // Only what the undo took off: a tag taken off by hand before it stays off. Its spelling is as old as it was, so one given since stands.
          const [off] = await t<{ id: string }[]>`
            insert into email_contact_tags (id, contact_id, tag, spelling, source, added_by, proposed_by, place, spelled_at, evidence_thread_id)
            select ${newId("xt")}, contact_id, tag, spelling, source, ${actor.memberId}, proposed_by, place, spelled_at, evidence_thread_id from email_contact_tags where id = ${p.tag_id} and undone_at = ${when}
            on conflict (contact_id, tag) where undone_at is null do nothing returning id`;
          tagId = off?.id ?? tagId;
          if (off) r.added.push({ tag: w!.tag, label: "" });
        } else if ((await t`update email_contact_tags set undone_by = ${actor.memberId}, undone_at = now() where id = ${p.tag_id} and undone_at is null returning 1`).length) {
          r.added.push({ tag: w!.tag, label: "" });
        }
      }
      if (p.note_id) {
        r.notes += (back
          ? await t`update email_contact_notes set undone_by = null, undone_at = null where id = ${p.note_id} and undone_at = ${when} returning 1`
          : await t`update email_contact_notes set undone_by = ${actor.memberId}, undone_at = now() where id = ${p.note_id} and undone_at is null returning 1`).length;
      }
      await t`update email_contact_proposals set undone_by = ${back ? null : actor.memberId}, undone_at = ${back ? null : t`now()`}, tag_id = ${tagId} where id = ${p.id}`;
    }
    // Taken off, they are named as they were.
    if (r.added.length) r.added = asShown(r.added, back ? await one(t, snap, actor, c.id) : c);
    await emit(t, { kind: back ? "email.contact_redone" : "email.contact_undone", actor_id: actor.memberId, payload: { contact_id: c.id, change_id: id } });
    return r;
  });
}
