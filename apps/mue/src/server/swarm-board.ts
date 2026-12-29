// Swarms (ADR 0017), the board: items on fixed statuses (N3), links and evidence, the L8 gate (counted by seat), ask to
// verify, dispute, and one-level forks to ordinary threads whose exit writes back one step short of confirmed. An item's
// history is its `swarm.item.*` thread events (N1), before and after in the payload.
import { admissionOf, type Actor } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { newId } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import {
  CONFIRMED, gateRefusal, isStatus, itemPaths, ONE_SHORT, prefillMapping, STATUSES, writeBacks,
  type BoardView, type ItemDetail, type ItemEventView, type ItemStatus, type ItemView, type WriteBack,
} from "../domain/swarm.ts";
import { active } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Tx } from "./db.ts";
import { mayPost } from "./experiments.ts";
import { isTerminal } from "./work.ts";
import { boardSeen, focusOf, slice } from "./swarm-relevant.ts";
import {
  bump, channelArg, engineText, limitArg, memberId, mustFitCap, mustLive, mustManage, mustMember, optText, readable, reads, seatAgent, seatLimit, swarmOf,
  text, wakeLead, whoIn, type SwarmRow, type Who,
} from "./swarm-core.ts";

interface ItemRow {
  id: string; swarm_thread: string; title: string; summary: string; status: ItemStatus; from_message: string | null; added_by_seat: string | null;
  verifier_seat: string | null; fork_thread: string | null; fork_mapping: Record<string, ItemStatus> | null; fork_done: boolean; version: number; updated_at: Date;
}

/** An item's change as a thread event (N1): `swarm.item.<kind>`, with the swarm's next sequence number, before and after. */
async function itemEvent(t: Tx, s: SwarmRow, itemId: string, kind: string, who: { actor: string | null; seat: string | null }, before: unknown, after: unknown): Promise<void> {
  await bump(t, s, `item.${kind}`, who.actor, { item: itemId, seat: who.seat, before, after });
}
const by = (w: Who) => ({ actor: w.actor.memberId, seat: w.seat?.id ?? null });

/** An item's swarm (locked first when writing), its row (locked) and the acting member's standing. */
async function itemCtx(t: Tx, ctx: Ctx, actor: Actor, itemId: string, write = true) {
  const snap = await active(ctx, t, true, admissionOf(actor));
  const [pre] = await t<{ swarm_thread: string }[]>`select swarm_thread from board_items where id = ${itemId}`;
  if (!pre) throw notFound("item");
  const s = await swarmOf(t, pre.swarm_thread, write);
  const w = write ? await whoIn(t, snap, s, actor) : await readable(t, snap, s, actor);
  if (write) {
    mustMember(w);
    mustLive(s);
  }
  const [item] = write ? await t<ItemRow[]>`select * from board_items where id = ${itemId} for no key update` : await t<ItemRow[]>`select * from board_items where id = ${itemId}`;
  return { snap, s, w, item: item! };
}

const statusArg = (v: unknown): ItemStatus => {
  if (!isStatus(v)) throw invalid("bad_field", `status is one of ${STATUSES.map((x) => x.key).join(", ")}`, { invalid: [{ path: "status", message: `got ${JSON.stringify(v)}` }] });
  return v;
};

export async function addItem(ctx: Ctx, actor: Actor, threadId: string, body: Record<string, unknown>): Promise<ItemView> {
  const id = await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const s = await swarmOf(t, threadId, true);
    const w = await whoIn(t, snap, s, actor);
    mustMember(w);
    mustLive(s);
    await mustFitCap(t, s.thread_id, "items");
    const status = body["status"] === undefined ? "open" : statusArg(body["status"]);
    if (status === CONFIRMED) throw conflict("verification_gate", "an item is confirmed by a move with evidence, not when added");
    const from = optText(body["from_message"], "from_message");
    if (from) {
      const [m] = await t`select 1 from messages where id = ${from} and thread_id = ${s.thread_id}`;
      if (!m) throw invalid("bad_field", "from_message is a message in this huddle");
    }
    const title = text(body["title"], "title", 300);
    const id = newId("it");
    await t`insert into board_items (id, swarm_thread, title, summary, status, from_message, added_by_seat)
            values (${id}, ${s.thread_id}, ${title}, ${optText(body["summary"], "summary") ?? ""}, ${status}, ${from}, ${w.seat?.id ?? null})`;
    // The adder's own post is the item's evidence (L8: its author is barred from confirming it); anyone else's is a link.
    let evidence = false;
    if (from) {
      await t`insert into item_links (item_id, message_id, evidence, linked_by_seat) values (${id}, ${from}, false, ${w.seat?.id ?? null})`;
      const [l] = await linkRows(t, s.thread_id, [id]);
      evidence = !!w.seat && l!.author_seat === w.seat.id;
      if (evidence) await t`update item_links set evidence = true where item_id = ${id} and message_id = ${from}`;
    }
    await itemEvent(t, s, id, "added", by(w), null, { title, status, ...(evidence ? { evidence: from } : {}) });
    await wakeLead(t, s.thread_id, `new item ${id}`, { quoted: title, by: w.seat });
    return id;
  });
  ctx.wake("swarm");
  return (await item(ctx, actor, id)).item;
}

export async function editItem(ctx: Ctx, actor: Actor, itemId: string, body: Record<string, unknown>): Promise<ItemView> {
  await tx(ctx.sql, async (t) => {
    const { s, w, item } = await itemCtx(t, ctx, actor, itemId);
    if (Number(body["version"]) !== item.version) throw conflict("stale_item", `this item changed since version ${body["version"]} (now ${item.version}): read it again`);
    // A confirmed item's title and summary are what was verified: only the owner and the lead change them.
    if (!w.manage && item.status === CONFIRMED) throw forbidden("this item is confirmed: only the swarm's owner or lead edits it (dispute it if it is wrong)");
    const title = body["title"] === undefined ? item.title : text(body["title"], "title", 300);
    const summary = body["summary"] === undefined ? item.summary : optText(body["summary"], "summary") ?? "";
    await t`update board_items set title = ${title}, summary = ${summary}, version = version + 1, updated_at = now() where id = ${itemId}`;
    await itemEvent(t, s, itemId, "edited", by(w), { title: item.title, summary: item.summary }, { title, summary });
  });
  ctx.wake("swarm");
  return (await item(ctx, actor, itemId)).item;
}

interface LinkRow { item_id: string; message_id: string; evidence: boolean; body: string; thread_id: string; channel_id: string; author_seat: string | null }

/**
 * Items' links, each with the seat that wrote its message (L8), in one query: a post's own seat; else, for a message a
 * claim wrote, the seat whose thread that claim ran on; else the author's own person seat in this swarm. Where a message
 * was posted never decides it: a person replying in an agent's seat thread is that person, not the seat.
 */
async function linkRows(t: Tx, swarmThread: string, itemIds: string[], evidenceOnly = false): Promise<LinkRow[]> {
  return t<LinkRow[]>`
    select l.item_id, l.message_id, l.evidence, left(m.body, 500) body, m.thread_id, th.channel_id, coalesce(m.swarm_seat, st.seat_id, ps.id) author_seat
    from item_links l join messages m on m.id = l.message_id join threads th on th.id = m.thread_id
    left join claims c on c.id = m.claim_id left join swarm_threads st on st.thread_id = c.thread_id
    left join lateral (select p.id from swarm_seats p where p.swarm_thread = ${swarmThread} and p.member_id = m.author_id and p.thread_id is null
                       order by p.created_at limit 1) ps on true
    where l.item_id = any(${itemIds}) and (${!evidenceOnly} or l.evidence) order by l.at, l.message_id`;
}

export async function moveItem(ctx: Ctx, actor: Actor, itemId: string, body: Record<string, unknown>): Promise<ItemView> {
  await tx(ctx.sql, async (t) => {
    const { s, w, item } = await itemCtx(t, ctx, actor, itemId);
    const to = statusArg(body["status"]);
    if (to === item.status) return;
    // A confirmed item leaves `confirmed` only through Dispute, which records who and why.
    if (item.status === CONFIRMED) throw conflict("confirmed_item", `this item is confirmed: dispute it to move it (mue board dispute ${itemId} --reason "…")`);
    let verifier: string | null = null;
    if (to === CONFIRMED) {
      // L8: evidence first, and a verifier who is neither the adder nor any evidence author, counted by seat.
      const why = gateRefusal({ added_by: item.added_by_seat }, await linkRows(t, s.thread_id, [itemId], true), w.seat?.id ?? null);
      if (why) {
        const said = { no_evidence: "link evidence first, a post that is not yours (mue board link <item> <message> --evidence)", not_a_member: "you hold no seat here", verifier_is_adder: "the item's adder cannot confirm it: ask another seat to verify", verifier_is_evidence_author: "an evidence author cannot confirm it: ask another seat to verify" }[why]!;
        throw new Problem(409, "verification_gate", `Not confirmed: ${said}`, { reason: why });
      }
      // L8: a fork's worker is never the verifier of its item, mid-run either (before its exit is linked as evidence).
      const [forker] = await t`select 1 from swarm_threads where item_id = ${itemId} and kind = 'fork' and seat_id = ${w.seat!.id}`;
      if (forker) throw new Problem(409, "verification_gate", "Not confirmed: a fork's worker cannot confirm its item: ask another seat to verify", { reason: "verifier_is_fork_worker" });
      verifier = w.seat!.id;
    }
    await t`update board_items set status = ${to}, verifier_seat = ${verifier}, version = version + 1, updated_at = now() where id = ${itemId}`;
    await itemEvent(t, s, itemId, "moved", by(w), { status: item.status, verifier: item.verifier_seat }, { status: to, verifier });
    // Every move by another seat (a verifier's confirm or dead end, a worker's) wakes the lead: it reacts instead of polling.
    await wakeLead(t, s.thread_id, `item ${itemId} ${to === CONFIRMED ? "confirmed" : `moved to ${to}`} (was ${item.status})`,
      { quoted: item.title, by: w.seat });
  });
  ctx.wake("swarm");
  return (await item(ctx, actor, itemId)).item;
}

export async function linkItem(ctx: Ctx, actor: Actor, itemId: string, body: Record<string, unknown>): Promise<ItemView> {
  await tx(ctx.sql, async (t) => {
    const { s, w } = await itemCtx(t, ctx, actor, itemId);
    const mid = text(body["message"], "message");
    // A message of this huddle or of one of its engine threads (seats, forks).
    const [m] = await t`select 1 from messages m where m.id = ${mid} and (m.thread_id = ${s.thread_id}
                          or m.thread_id in (select thread_id from swarm_threads where swarm_thread = ${s.thread_id}))`;
    if (!m) throw invalid("bad_field", "message is one in this huddle or its seat or fork threads");
    const ev = body["evidence"] === true;
    // L8: evidence is demoted only by whoever linked it as evidence, or a manager.
    const [had] = await t<{ evidence: boolean; linked_by_seat: string | null }[]>`select evidence, linked_by_seat from item_links where item_id = ${itemId} and message_id = ${mid}`;
    if (had?.evidence && !ev && !w.manage && (!w.seat || had.linked_by_seat !== w.seat.id)) throw forbidden("only whoever linked it as evidence (or the swarm's owner or lead) demotes it");
    await t`insert into item_links (item_id, message_id, evidence, linked_by_seat) values (${itemId}, ${mid}, ${ev}, ${w.seat?.id ?? null})
            on conflict (item_id, message_id) do update set evidence = ${ev}`;
    await itemEvent(t, s, itemId, "linked", by(w), null, { message: mid, evidence: ev });
  });
  ctx.wake("swarm");
  return (await item(ctx, actor, itemId)).item;
}

export async function askVerify(ctx: Ctx, actor: Actor, itemId: string): Promise<ItemView> {
  await tx(ctx.sql, async (t) => {
    const { s, w, item } = await itemCtx(t, ctx, actor, itemId);
    await itemEvent(t, s, itemId, "ask_verify", by(w), null, null);
    await wakeLead(t, s.thread_id, `verification asked for item ${itemId}`, { quoted: item.title, by: w.seat });
  });
  ctx.wake("swarm");
  return (await item(ctx, actor, itemId)).item;
}

export async function dispute(ctx: Ctx, actor: Actor, itemId: string, body: Record<string, unknown>): Promise<ItemView> {
  await tx(ctx.sql, async (t) => {
    const { s, w, item } = await itemCtx(t, ctx, actor, itemId);
    const reason = text(body["reason"], "reason");
    if (item.status !== CONFIRMED) throw conflict("not_confirmed", "only a confirmed item is disputed");
    await t`update board_items set status = 'open', verifier_seat = null, version = version + 1, updated_at = now() where id = ${itemId}`;
    // The evidence it was confirmed on is in question too: demoted to plain links (its history stays in the events), so
    // confirming it again needs evidence linked anew.
    await t`update item_links set evidence = false where item_id = ${itemId} and evidence`;
    await itemEvent(t, s, itemId, "disputed", by(w), { status: item.status, verifier: item.verifier_seat }, { status: "open", reason });
    await wakeLead(t, s.thread_id, `item ${itemId} disputed`, { quoted: reason.slice(0, 500), by: w.seat });
  });
  ctx.wake("swarm");
  return (await item(ctx, actor, itemId)).item;
}

// ---- forks (T3, N2) -----------------------------------------------------------------------------------

/**
 * Fork an item to an ordinary thread, one level: a seat (its limit, counted by `max_running`) whose thread runs in a
 * channel the forker may post in. Its root is its brief, the item quoted and a cold-start slice: the other items that
 * touch it (ADR 0017 addendum; N2 had it blind).
 */
export async function fork(ctx: Ctx, actor: Actor, itemId: string, body: Record<string, unknown>): Promise<{ thread_id: string; seat_id: string; mapping: Record<string, ItemStatus>; writes_back: WriteBack[]; state: "working" | "queued" }> {
  const out = await tx(ctx.sql, async (t) => {
    const { snap, s, w, item } = await itemCtx(t, ctx, actor, itemId);
    mustManage(w, "fork items");
    if (item.fork_thread) {
      // Named by its seat: the caller may not read the channel the fork runs in.
      const [old] = await t<{ seat_id: string; state: string }[]>`select st.seat_id, th.state from swarm_threads st join threads th on th.id = st.thread_id where st.thread_id = ${item.fork_thread}`;
      if (old && !isTerminal(old.state)) throw conflict("forked", `this item has a running fork (seat ${old.seat_id})`);
      // An ended fork whose write-back a hook left to the sweep writes back now, before a new fork takes its place.
      if (!item.fork_done) await writeBack(t, s, item.fork_thread, { by: w.seat });
    }
    await mustFitCap(t, s.thread_id, "forks");
    await mustFitCap(t, s.thread_id, "seats");
    const ch = channelArg(snap, text(body["channel"], "channel"), s.seat_channel);
    if (!mayPost(snap, actor, ch)) throw forbidden(`you may not post in #${ch.path}`);
    const agentRef = optText(body["agent"], "agent");
    const agentId = agentRef ? memberId(snap, agentRef) : null;
    const limit = seatLimit(w, s, agentId ?? actor.memberId, limitArg(body["limit"]));
    const raw = (body["mapping"] ?? null) as Record<string, unknown> | null;
    const exits = Object.keys(ch.process.exits ?? {});
    // R5: a mapping maps the fork channel's own exits; the refusal names the exits, not the key (member text).
    if (raw && Object.keys(raw).some((e) => !exits.includes(e))) {
      throw invalid("bad_field", `mapping keys are exits of #${ch.path}: ${exits.join(", ") || "(none)"}`, { invalid: [{ path: "mapping", message: "not an exit of the fork's channel" }] });
    }
    const mapping: Record<string, ItemStatus> = raw ? Object.fromEntries(Object.entries(raw).map(([e, st]) => [e, statusArg(st)])) : prefillMapping(exits);
    const brief = text(body["brief"], "brief");
    const rows = writeBacks(mapping);
    // Its cold-start slice: the other items that touch this one (its paths, its adder's target, or that name it), when
    // the fork's channel may carry them (`boardShared`).
    const [adder] = item.added_by_seat ? await t<{ target: string | null }[]>`select target from swarm_seats where id = ${item.added_by_seat}` : [];
    const prior = await slice(t, snap, s, ch.id, focusOf(null, null, [item.id], itemPaths({ ...item, adder_target: adder?.target ?? null })), item.id);
    const r = await seatAgent(t, snap, s, w, {
      ch, agentId, role: "worker", brief: { objective: brief }, limit, kind: "fork", itemId, sliced: true,
      // Titled by ID: a thread's title heads its run's prompt unquoted, and the item's title is member text (quoted in the body).
      title: `Fork: item ${item.id}`,
      body: () => engineText([
        `Forked from board item ${item.id} of the swarm on thread ${s.thread_id}.`, "", "## The item",
        { quoted: item.summary ? `${item.title}\n\n${item.summary}` : item.title }, "",
        "## Your brief", brief, "",
        `Your exit writes back to the item: ${rows.map((x) => `${x.exit} → ${x.status}${x.asks ? " (asks another seat to verify)" : ""}`).join(", ") || "(no status mapping: the item only records the result)"}. `
          + "Your exit message is linked as evidence; you never confirm the item yourself.",
        ...prior,
      ]),
    });
    await t`update board_items set fork_thread = ${r.thread.id}, fork_mapping = ${t.json(mapping as never)}, fork_done = false, version = version + 1, updated_at = now() where id = ${itemId}`;
    // No thread or channel in the event: the huddle's readers may not read the fork's channel.
    await itemEvent(t, s, itemId, "forked", by(w), null, { seat: r.seatId, limit, mapping, ...(r.queued ? { queued: true } : {}) });
    return { thread_id: r.thread.id, seat_id: r.seatId, mapping, writes_back: rows, state: r.queued ? "queued" as const : "working" as const };
  });
  ctx.wake("ready");
  return out;
}

/**
 * A fork's exit writes back to its item: the mapped status and the exit message as evidence. It never confirms (L8: the
 * fork's worker wrote that evidence): a mapping onto `confirmed` stops one step short and asks the lead to verify. A
 * confirmed item keeps its status (it leaves it only through Dispute); the write-back then only links the evidence.
 * `refork`: a re-fork writes the old fork back first; its wake names who re-forked (never the lead itself) and asks no
 * verification, since a new fork of the item is starting.
 */
export async function writeBack(t: Tx, s: SwarmRow, forkThread: string, refork?: { by: Who["seat"] }): Promise<void> {
  const [item] = await t<ItemRow[]>`select * from board_items where fork_thread = ${forkThread} and not fork_done for no key update`;
  if (!item) return;
  const [st] = await t<{ seat_id: string }[]>`select seat_id from swarm_threads where thread_id = ${forkThread}`;
  const seatId = st?.seat_id ?? null;
  await t`update board_items set fork_done = true where id = ${item.id}`;
  // Only the fork run's own exit is its result (L8 evidence): a fork cancelled or failed without one links nothing, never
  // a post someone left in its thread.
  const [m] = await t<{ id: string }[]>`select m.id from messages m join claims c on c.id = m.claim_id
                                         where m.thread_id = ${forkThread} and m.kind = 'exit' and c.thread_id = ${forkThread} order by m.id desc limit 1`;
  if (m) await t`insert into item_links (item_id, message_id, evidence, linked_by_seat) values (${item.id}, ${m.id}, true, ${seatId}) on conflict (item_id, message_id) do update set evidence = true`;
  // The exit as committed (the caller's row may predate it).
  const [{ exit, state } = { exit: null, state: "" }] = await t<{ exit: string | null; state: string }[]>`select exit, state from threads where id = ${forkThread}`;
  const mapped = item.fork_mapping?.[exit ?? ""];
  const to = item.status === CONFIRMED || !mapped ? item.status : mapped === CONFIRMED ? ONE_SHORT : mapped;
  if (to !== item.status) await t`update board_items set status = ${to}, verifier_seat = null, version = version + 1, updated_at = now() where id = ${item.id}`;
  await itemEvent(t, s, item.id, "written_back", { actor: null, seat: seatId }, { status: item.status }, { status: to, exit, evidence: m?.id ?? null });
  const ask = mapped === CONFIRMED && item.status !== CONFIRMED;
  if (ask) await itemEvent(t, s, item.id, "ask_verify", { actor: null, seat: null }, null, { from: "write_back" });
  const ended = `fork seat ${seatId ?? "?"} of item ${item.id} ended (${exit ?? state})`;
  if (refork) await wakeLead(t, s.thread_id, `${ended}, written back before its re-fork`, { by: refork.by });
  else await wakeLead(t, s.thread_id, `${ended}${ask ? `: verification asked (another seat confirms it: mue board move ${item.id} confirmed)` : ""}`, { hook: true });
}

// ---- views --------------------------------------------------------------------------------------

function itemView(i: ItemRow, links: ItemView["links"], forkSeen: boolean): ItemView {
  return {
    id: i.id, title: i.title, summary: i.summary, status: i.status, version: i.version, from_message: i.from_message, added_by: i.added_by_seat, verifier: i.verifier_seat,
    fork: i.fork_thread ? { thread_id: forkSeen ? i.fork_thread : null, mapping: i.fork_mapping ?? {}, done: i.fork_done } : null,
    links, updated_at: i.updated_at.toISOString(),
  };
}

/** Items' links the viewer may read, and the forks it may read. */
async function linksOf(t: Tx, snap: Snapshot, actor: Actor, swarmThread: string, items: ItemRow[]): Promise<{ links: Map<string, ItemView["links"]>; forks: Set<string> }> {
  const rows = await linkRows(t, swarmThread, items.map((i) => i.id));
  const forks = await t<{ id: string; channel_id: string }[]>`select id, channel_id from threads where id = any(${items.flatMap((i) => (i.fork_thread ? [i.fork_thread] : []))})`;
  const out = new Map<string, ItemView["links"]>();
  for (const r of rows.filter((x) => reads(snap, actor, { id: x.thread_id, channel_id: x.channel_id }))) {
    out.set(r.item_id, [...(out.get(r.item_id) ?? []), { message_id: r.message_id, evidence: r.evidence, author_seat: r.author_seat, body: r.body, thread_id: r.thread_id }]);
  }
  return { links: out, forks: new Set(forks.filter((f) => reads(snap, actor, f)).map((f) => f.id)) };
}

export async function board(ctx: Ctx, actor: Actor, threadId: string): Promise<BoardView> {
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t);
    const s = await swarmOf(t, threadId);
    const w = await readable(t, snap, s, actor);
    // A seat's run reading the whole board: it has hunted blind, and has seen the board up to now (no delta repeats it).
    if (w.seat && actor.claimId) await boardSeen(t, w.seat, s.seq);
    const items = await t<ItemRow[]>`select * from board_items where swarm_thread = ${s.thread_id} order by created_at, id`;
    const { links, forks } = await linksOf(t, snap, actor, s.thread_id, items);
    return {
      swarm: { thread_id: s.thread_id, state: s.state, read_only: s.state === "stopped" || s.state === "ended" },
      statuses: [...STATUSES],
      items: items.map((i) => itemView(i, links.get(i.id) ?? [], forks.has(i.fork_thread ?? ""))),
    };
  });
}

export async function item(ctx: Ctx, actor: Actor, itemId: string): Promise<ItemDetail> {
  return tx(ctx.sql, async (t) => {
    const { snap, s, item: i } = await itemCtx(t, ctx, actor, itemId, false);
    const { links, forks } = await linksOf(t, snap, actor, s.thread_id, [i]);
    const events = await t<{ id: string; kind: string; actor_id: string | null; payload: { seat?: string | null; before?: unknown; after?: unknown } | null; created_at: Date }[]>`
      select id, kind, actor_id, payload, created_at from events where thread_id = ${s.thread_id} and kind like 'swarm.item.%' and payload->>'item' = ${itemId} order by id`;
    const history = events.map((e): ItemEventView => ({
      id: Number(e.id), kind: e.kind.slice("swarm.item.".length), actor: e.actor_id, seat_id: e.payload?.seat ?? null, before: e.payload?.before ?? null, after: e.payload?.after ?? null, at: e.created_at.toISOString(),
    }));
    return { item: itemView(i, links.get(i.id) ?? [], forks.has(i.fork_thread ?? "")), history, statuses: [...STATUSES] };
  });
}
