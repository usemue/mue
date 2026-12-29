// Swarms (ADR 0017 addendum), targeted board delivery: what of the board a seat is given without asking. A worker hunts
// blind first (nothing until its first `mue swarm wait` or board read); then, at each turn boundary (its thread claimed,
// before its prompt is built), the items others changed since its last turn that touch its target, keywords or own
// items. A late seat (`invite --context-slice`, a verifier by default, every fork) starts with the relevant items already
// there. Matching is deterministic (`relevant` in domain/swarm.ts); member text is quoted under the fence (`engineText`).
// Items are quoted only into a thread whose channel's readers may all read the board (`boardShared`).
import { can } from "../domain/access.ts";
import type { Snapshot } from "../domain/config.ts";
import { cut, DELTA_CAP, DELTA_SUMMARY_MAX, DELTA_TITLE_MAX, keywordsOf, relevant, SLICE_CAP, TARGET_PATHS_MAX, targetPaths, type Brief, type MatchItem, type SeatFocus } from "../domain/swarm.ts";
import type { Tx } from "./db.ts";
import { emit } from "./events.ts";
import { boardReader, engineText, swarmRow, type Part, type SeatRow, type SwarmRow } from "./swarm-core.ts";
import { insertMessage, type ThreadRow } from "./work.ts";

interface BoardRow extends MatchItem { status: string }

/** A swarm's board items as the matcher reads them, with the target of the seat that added each. */
const boardRows = (t: Tx, swarmThread: string, ids?: string[]) => t<BoardRow[]>`
  select i.id, i.title, i.summary, i.status, a.target adder_target from board_items i left join swarm_seats a on a.id = i.added_by_seat
  where i.swarm_thread = ${swarmThread} ${ids ? t`and i.id = any(${ids})` : t``} order by i.updated_at desc, i.id`;

/** The items that are a seat's own: it added, linked, wrote evidence on or verified them (a fork's item is its focus: `fork`). */
async function ownItems(t: Tx, swarmThread: string, seatId: string): Promise<Set<string>> {
  const rows = await t<{ id: string }[]>`
    select id from board_items where swarm_thread = ${swarmThread} and (added_by_seat = ${seatId} or verifier_seat = ${seatId})
    union select l.item_id from item_links l join board_items i on i.id = l.item_id
      left join messages m on m.id = l.message_id where i.swarm_thread = ${swarmThread} and (l.linked_by_seat = ${seatId} or m.swarm_seat = ${seatId})`;
  return new Set(rows.map((r) => r.id));
}

/**
 * Whether a seat's or fork's thread in channel `chId` may quote board items (a slice, a delta): it is in the huddle's
 * channel, or everyone who may read that channel may read the board too (as `readable` lets them: the huddle's channel,
 * or the swarm's owner or a member holding a seat). Otherwise the items stay on the board (`withheld`).
 */
export async function boardShared(t: Tx, snap: Snapshot, s: Pick<SwarmRow, "thread_id" | "channel_id" | "owner_id">, chId: string): Promise<boolean> {
  if (chId === s.channel_id) return true;
  const ch = snap.channels.get(chId);
  if (!ch || !snap.channels.has(s.channel_id)) return false;
  const seated = new Set((await t<{ member_id: string }[]>`select member_id from swarm_seats where swarm_thread = ${s.thread_id} and state <> 'released'`).map((r) => r.member_id));
  return [...snap.members.values()].every((m) => !can(snap, { memberId: m.id, sessionKind: "system" }, "read", ch) || boardReader(snap, s, seated, m.id));
}

/** In place of the items, when the thread's channel has readers who may not read the board: how many, and where they are. */
const withheld = (n: number, swarmThread: string): string =>
  `${n} relevant board item${n === 1 ? " is" : "s are"} not quoted here: this thread's channel has readers who may not read the huddle. Read them with \`mue board ${swarmThread}\`.`;

/**
 * A seat's focus from its brief: the paths in its target (or a fork's item's, `paths`), at most TARGET_PATHS_MAX (the
 * matcher's cost: see PATH_MAX in domain/swarm.ts), and its keywords, with the items given.
 */
export const focusOf = (brief: Brief | null, target: string | null, items: Iterable<string> = [], paths: string[] = []): SeatFocus =>
  ({ paths: [...new Set([...targetPaths(target ?? brief?.target), ...paths])].slice(0, TARGET_PATHS_MAX), keywords: keywordsOf(brief), items: new Set(items) });

/** One item as a delta or slice shows it: an engine line, then its title and summary quoted. */
const itemParts = (i: BoardRow, line: string): Part[] => [line, { quoted: i.summary ? `${cut(i.title, DELTA_TITLE_MAX)}\n${cut(i.summary, DELTA_SUMMARY_MAX)}` : cut(i.title, DELTA_TITLE_MAX) }];

/**
 * A cold-start slice: the relevant items already on the board (the most recently changed first, at most SLICE_CAP),
 * for the root of a seat's thread in channel `chId` (`boardShared`, else only a line saying they are withheld).
 * `except`: an item the root shows already (a fork's own). Empty when none is relevant.
 */
export async function slice(t: Tx, snap: Snapshot, s: Pick<SwarmRow, "thread_id" | "channel_id" | "owner_id">, chId: string, focus: SeatFocus, except?: string): Promise<Part[]> {
  const swarmThread = s.thread_id;
  const all = (await boardRows(t, swarmThread)).filter((i) => i.id !== except && relevant(focus, i));
  if (!all.length) return [];
  if (!(await boardShared(t, snap, s, chId))) return ["", "## Relevant prior board items", withheld(all.length, swarmThread)];
  const shown = all.slice(0, SLICE_CAP);
  return [
    "", "## Relevant prior board items",
    `Items already on the board that touch your target${all.length > shown.length ? ` (${shown.length} of ${all.length}; the whole board: \`mue board ${swarmThread}\`)` : ""}:`,
    ...shown.flatMap((i) => itemParts(i, `- item ${i.id} (${i.status})`)),
  ];
}

/** What an item event did, for a delta's line (the engine's keys only); the owner's seat is named as the owner, as a lead's wake does. */
function what(kind: string, p: { seat?: string | null; before?: { status?: string } | null; after?: { status?: string; evidence?: boolean } | null }, ownerSeat: string | null): string {
  const k = kind.slice("swarm.item.".length);
  const did = k === "moved" ? `moved ${p.before?.status ?? "?"} → ${p.after?.status ?? "?"}`
    : k === "linked" ? (p.after?.evidence ? "evidence linked" : "post linked")
    : k === "ask_verify" ? "verification asked" : k === "written_back" ? `fork wrote back (${p.after?.status ?? "?"})` : k;
  return !p.seat ? did : p.seat === ownerSeat ? `${did} by the owner` : `${did} by seat ${p.seat}`;
}

/**
 * At a seat's turn boundary (its thread claimed, before its prompt is built): the relevant board changes by others since
 * its last turn, posted into its thread as one engine message, and `last_seen_seq` moved to the swarm's seq. A worker
 * that has not hunted blind yet gets nothing; a lead gets nothing (every move wakes it already); a fork runs once.
 * Never mid-turn: the post is made in the claim's own transaction, so a heartbeat never hands it over as a follow-up.
 * A seat thread in a channel whose readers may not all read the board (`boardShared`) is told how many, not which.
 */
export async function deliverDelta(t: Tx, snap: Snapshot, th: ThreadRow, seat: SeatRow): Promise<void> {
  if (seat.role !== "verifier" && !(seat.role === "worker" && seat.blind_done)) return;
  const [s] = await t<{ seq: string }[]>`select seq from swarms where thread_id = ${seat.swarm_thread}`;
  if (!s || Number(s.seq) <= Number(seat.last_seen_seq)) return;
  await t`update swarm_seats set last_seen_seq = greatest(last_seen_seq, ${s.seq}::bigint) where id = ${seat.id}`;
  const events = await t<{ kind: string; payload: { item?: string; seat?: string | null; before?: { status?: string } | null; after?: { status?: string; evidence?: boolean } | null } }[]>`
    select kind, payload from events where thread_id = ${seat.swarm_thread} and kind like 'swarm.item.%'
      and (payload->>'seq')::bigint > ${seat.last_seen_seq}::bigint and (payload->>'seq')::bigint <= ${s.seq}::bigint order by id`;
  // Each item's changes by others, in order; the item's last change orders the items (most recent first).
  const [owner] = await t<{ id: string }[]>`select id from swarm_seats where swarm_thread = ${seat.swarm_thread} and role = 'owner' limit 1`;
  const changes = new Map<string, string[]>();
  for (const e of events) {
    if (!e.payload.item || e.payload.seat === seat.id) continue;
    const list = changes.get(e.payload.item) ?? [];
    changes.delete(e.payload.item);
    changes.set(e.payload.item, [...list, what(e.kind, e.payload, owner?.id ?? null)]);
  }
  if (!changes.size) return;
  const focus = focusOf(seat.brief, seat.target, await ownItems(t, seat.swarm_thread, seat.id));
  const rows = new Map((await boardRows(t, seat.swarm_thread, [...changes.keys()])).map((i) => [i.id, i]));
  const hits = [...changes.keys()].reverse().flatMap((id) => (rows.has(id) && relevant(focus, rows.get(id)!) ? [rows.get(id)!] : []));
  if (!hits.length) return;
  const sw = (await swarmRow(t, seat.swarm_thread, false))!;
  const shown = hits.slice(0, DELTA_CAP);
  const body = !(await boardShared(t, snap, sw, th.channel_id)) ? engineText(["## Relevant board updates since your last turn", withheld(hits.length, seat.swarm_thread)]) : engineText([
    "## Relevant board updates since your last turn",
    `Items others changed that touch your target, keywords or items${hits.length > shown.length ? ` (${shown.length} of ${hits.length}; the whole board: \`mue board ${seat.swarm_thread}\`)` : ""}:`,
    ...shown.flatMap((i) => itemParts(i, `- item ${i.id}, now ${i.status}: ${changes.get(i.id)!.join("; ")}`)),
  ]);
  await insertMessage(t, th, { kind: "system", id: null, via: "swarm" }, body, "post", "trusted");
  await emit(t, { kind: "message.posted", thread_id: th.id, channel_id: th.channel_id, actor_id: null, payload: {} });
}

/** A seat's own read of the whole board (`mue board` through its claim): it has hunted blind, and has seen up to `seq`. */
export async function boardSeen(t: Tx, seat: Pick<SeatRow, "id" | "role">, seq: string): Promise<void> {
  if (seat.role !== "worker" && seat.role !== "verifier") return;
  await t`update swarm_seats set blind_done = true, last_seen_seq = greatest(last_seen_seq, ${seq}::bigint) where id = ${seat.id}`;
}
