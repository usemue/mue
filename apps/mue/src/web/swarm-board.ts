import { limitOf, prefillMapping, STATUSES, type BoardStatus, type Brief, type ItemStatus, type ItemView, type PostView, type SeatOver, type SeatRole, type SeatView, type SpendByRole } from "../domain/swarm.ts";

// The huddle's view models (ADR 0017): board columns, limits, the fork's write-back mapping and the small form
// conversions. Pure, so they are tested without a browser.

/** Board items by status, in the board's fixed order; empty statuses keep their column. */
export function boardGroups<T extends Pick<ItemView, "status">>(items: T[]): { status: BoardStatus; items: T[] }[] {
  return STATUSES.map((status) => ({ status, items: items.filter((i) => i.status === status.key) }));
}

/** Weighted tokens, short: 950, 12.3k, 4.5M. */
export function tokens(n: number): string {
  if (n < 1000) return String(n);
  const [v, u] = n < 1e6 ? [n / 1e3, "k"] : [n / 1e6, "M"];
  return `${v >= 100 ? Math.round(v) : Number(v.toFixed(1))}${u}`;
}

/** Spent against a limit: "1.2k / 50k", or "1.2k · no limit". */
export const spendText = (b: { limit: number | null; spent: number }): string =>
  b.limit === null ? `${tokens(b.spent)} · no limit` : `${tokens(b.spent)} / ${tokens(b.limit)}`;

/** A limit typed in a form ("50k", "1,000", empty): null for none, a number, or "bad". */
export const limitField = (raw: string): number | null | "bad" => limitOf(raw.trim());

/** The fork's mapping rows: one per exit, prefilled with the status of the same name, else empty (no write-back). */
export function mappingRows(exits: string[]): { exit: string; status: ItemStatus | "" }[] {
  const pre = prefillMapping(exits);
  return exits.map((exit) => ({ exit, status: pre[exit] ?? "" }));
}

/** The mapping as the fork route takes it: rows with both an exit and a status. */
export function mappingBody(rows: { exit: string; status: ItemStatus | "" }[]): Record<string, ItemStatus> {
  return Object.fromEntries(rows.flatMap((r) => (r.exit.trim() && r.status ? [[r.exit.trim(), r.status]] : [])));
}

export const BRIEF_FIELDS = [
  ["target", "Target"],
  ["objective", "Objective"],
  ["deliverable", "Deliverable"],
  ["out_of_bounds", "Out of bounds"],
  ["done_when", "Done when"],
  ["keywords", "Keywords (comma-separated)"],
] as const;

/** A brief as the routes take it: the trimmed text fields that are set. */
export function briefBody(b: Brief): Brief {
  const out: Brief = {};
  for (const [k] of BRIEF_FIELDS) { const v = b[k]?.trim(); if (v) out[k] = v; }
  return out;
}

/** A seat by ID as "@handle" (with its role when it is not a worker), for cards, links and history. */
export function seatLabel(seats: Pick<SeatView, "id" | "member" | "role">[], id: string | null | undefined): string {
  if (!id) return "";
  const s = seats.find((x) => x.id === id);
  return s ? `@${s.member.handle}${s.role === "worker" ? "" : ` (${s.role})`}` : "a former seat";
}

/** The message IDs of the huddle's digest posts. */
export const digestIds = (posts: Pick<PostView, "id" | "digest">[]): Set<string> => new Set(posts.filter((p) => p.digest).map((p) => p.id));

/** Past this many seats the roster shows only the first ones until asked for all. */
export const ROSTER_FOLD = 6;
const SEAT_RANK: Partial<Record<SeatRole, number>> = { owner: 0, lead: 1 };

/** The roster as shown: the owner and lead, then people, then the rest, each in their listed order; folded to the
 *  first `ROSTER_FOLD` unless `all`. `hidden` counts the seats left out. */
export function rosterSeats<T extends Pick<SeatView, "role" | "member">>(seats: T[], all: boolean): { shown: T[]; hidden: number } {
  const rank = (s: T) => SEAT_RANK[s.role] ?? (s.member.kind === "human" ? 2 : 3);
  const ordered = [...seats].sort((a, b) => rank(a) - rank(b));
  const shown = all ? ordered : ordered.slice(0, ROSTER_FOLD);
  return { shown, hidden: ordered.length - shown.length };
}

/** A seat's state as the roster shows it: a paused seat says why; a seat over a limit is held, whatever its run is doing. */
export function seatState(s: Pick<SeatView, "state" | "paused" | "over">): string {
  const p = s.paused;
  if (s.state !== "paused" || !p) return s.over && s.state !== "released" ? "held · over budget" : s.state;
  return p.why === "budget" ? "paused · over budget" : p.why === "swarm" ? "paused · swarm paused" : p.by ? `paused by @${p.by}` : "paused";
}

/**
 * A held seat's remedy (L5): which limit holds it, and Adjust when the viewer may raise it, else whom to ask.
 * `seatPaused`: a person's pause of the seat holds it too, so a raise is followed by the seat's resume. `name`: a seat
 * by ID as the page names it. `shared`: a lead seat's limit held by the spend of the seats naming it, as the CLI's `heldBy`.
 */
export function overRemedy(o: SeatOver, seatPaused = false, seatId?: string, name: (id: string) => string = (id) => id): { node: string; shared: string | null; adjust: boolean; hint: string } {
  // A seat a lead made for its own member is held by that lead seat's limit (its `cap_seat`), shared with the seats naming it.
  const sh = o.shared;
  const released = sh?.released ? " (released)" : "";
  const node = o.seat === null ? "over the swarm's limit" : seatId && o.seat !== seatId ? `held by lead seat ${name(o.seat)}'s limit${released}` : `over its seat limit${released}`;
  const shared = sh ? `shared ${spendText(sh)} (${sh.seats.length} ${sh.seats.length === 1 ? "seat" : "seats"})` : null;
  if (o.remedy === "adjust") return { node, shared, adjust: true, hint: seatPaused ? "raise it, then resume the seat" : "raise it to resume" };
  return { node, shared, adjust: false, hint: `ask ${o.ask} to raise it` };
}

/** What may be done to an item in `status`: a confirmed item moves only by Dispute, and only a manager edits it. */
export function itemCan(status: ItemStatus, manage: boolean): { move: readonly BoardStatus[]; edit: boolean } {
  const confirmed = !!STATUSES.find((s) => s.key === status)?.confirming;
  return { move: confirmed ? [] : STATUSES, edit: !confirmed || manage };
}

/** The swarm's spend by what its seats do, on one line. */
export const spendLine = (s: SpendByRole): string =>
  `hunting ${tokens(s.hunting)} · verification ${tokens(s.verification)} · triage ${tokens(s.triage)} · forks ${tokens(s.forks)}`;

/** A queue or channel row whose engine thread works on a board item, titled with that item too (plain text). */
export function withItem<T extends { title: string; swarm_item?: { title: string } | null }>(t: T): T {
  return t.swarm_item ? { ...t, title: `${t.title} · item: ${t.swarm_item.title}` } : t;
}
