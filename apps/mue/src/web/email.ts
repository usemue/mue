// Email on the web (ADR 0019): the pure parts of the thread page's timeline, drafts, composer, follow-ups and contact
// picker, the same words as `mue email`.

import { COMPANY, type Contact } from "../domain/rolodex.ts";
import { groupOf } from "../domain/doc-tags.ts";

/** A draft as the server sends it (DraftView in server/email.ts), dates as JSON strings. */
export interface Draft {
  id: string; thread_id: string; address: string; state: string; to: string[]; cc: string[]; bcc: string[]; subject: string; body: string; files: string[];
  drafted_untrusted: boolean; revision: number; drafted_by: string; requested_by: string | null; requested_of: string | null; approved_by: string | null; error: string | null;
  new_recipients: string[]; suppressed: { address: string; reason: string }[]; can_edit: boolean; can_send: boolean; can_discard: boolean;
  created_at: string; updated_at: string; sent_at: string | null;
  can_reject: boolean; discarded_by: string | null; external_message_id: string | null;
  follow_up: string | null; follow_up_reply_ends: boolean; follow_up_at: string | null; follow_up_by: string | null;
  follow_up_state: "pending" | "waiting" | "due" | "replied" | "cleared" | "chased" | null; follow_up_changed_at: string | null;
}

/** Whether a contact is suppressed: its reason to an admin, `true` to anyone else (the reasons are admin-only). */
export type SuppressedAs = string | boolean | null;
/** "suppressed", with the reason where the reader may see it. */
export const suppressedText = (s: SuppressedAs) => (typeof s === "string" ? `suppressed · ${s.replace(/_/g, " ")}` : "suppressed");

/** Typed addresses: split on commas, semicolons and whitespace, blanks and repeats dropped. */
export function parseAddresses(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))];
}

/** As the server compares them: the domain is case-insensitive, the local part is kept. */
const norm = (a: string) => {
  const at = a.lastIndexOf("@");
  return at < 0 ? a : `${a.slice(0, at)}@${a.slice(at + 1).toLowerCase()}`;
};

/** Recipients the thread never mailed with (sending them needs an explicit yes). */
export function newRecipients(typed: string[], correspondents: string[]): string[] {
  const known = new Set(correspondents.map(norm));
  return [...new Set(typed.map(norm))].filter((a) => !known.has(a));
}

/**
 * What Send names: the card's revision and, when the card showed new recipients, the yes to them (the confirmation
 * ticked it); and the follow-up chosen there. A draft changed since is refused (409 `draft_changed`, said as `CHANGED`);
 * nothing is read afresh at the click.
 */
export function sendBody(d: Pick<Draft, "revision" | "new_recipients">, followUp?: FollowUpChoice): SendBody {
  return {
    revision: d.revision, ...(d.new_recipients.length ? { allow_new_recipients: true as const } : {}),
    ...(followUp ? { follow_up: followUpSpecOf(followUp) ?? "none", follow_up_reply_ends: followUp.replyEnds } : {}),
  };
}
export interface SendBody { revision: number; allow_new_recipients?: true; follow_up?: string; follow_up_reply_ends?: boolean }
export const CHANGED = "It changed since you read it: read it again.";

/**
 * A card's Send (FL): `send` names the card's revision. A draft changed since (409 `draft_changed`) is `changed` once
 * `reread(id)` ran: the panel reads it again and says `CHANGED` itself, since the card remounts on the new draft and
 * the old card's own error would never show. Any other failure is thrown, for the card to show.
 */
export async function sendCard(
  d: Pick<Draft, "id" | "revision" | "new_recipients">, send: (id: string, body: SendBody) => Promise<unknown>, reread: (id: string) => Promise<void>, followUp?: FollowUpChoice,
): Promise<"sent" | "changed"> {
  try {
    await send(d.id, sendBody(d, followUp));
    return "sent";
  } catch (e) {
    if ((e as { problem?: { code?: unknown } } | null)?.problem?.code !== "draft_changed") throw e;
    await reread(d.id);
    return "changed";
  }
}

/** "adds 2 new recipients: a@x, b@y" (the server's own words). */
export const addsText = (fresh: string[]) => `adds ${fresh.length} new recipient${fresh.length === 1 ? "" : "s"}: ${fresh.join(", ")}`;

const STATES: Record<string, string> = {
  draft: "Draft", send_requested: "Asked to send", approved: "Sending", sending: "Sending", sent: "Sent", failed: "Failed", discarded: "Discarded",
};
export const stateLabel = (state: string) => STATES[state] ?? state;
/** A state chip's class, as threads' states use them. */
export const stateClass = (state: string) => (state === "failed" ? "st-failed" : state === "sent" ? "st-ready" : state === "discarded" ? "" : "st-waiting");

/** "Emailed to a@x · cc b@y · bcc c@z". */
export function emailedTo(r: { to: string[]; cc: string[]; bcc: string[] }): string {
  return ["Emailed to " + (r.to.join(", ") || "(nobody)"), ...(r.cc.length ? [`cc ${r.cc.join(", ")}`] : []), ...(r.bcc.length ? [`bcc ${r.bcc.join(", ")}`] : [])].join(" · ");
}

/**
 * The drafts to show: the thread view's, and a fresher `email.drafts.list` read after an action, each draft at its
 * latest update (a list read may land before or after the thread's own refetch). Oldest first, like the thread.
 */
export function latestDrafts(a: Draft[], b: Draft[]): Draft[] {
  const by = new Map<string, Draft>();
  // A follow-up's change (P2a) moves `follow_up_changed_at`, not `updated_at`: the later of the two dates a read.
  const at = (d: Draft) => (d.follow_up_changed_at && d.follow_up_changed_at > d.updated_at ? d.follow_up_changed_at : d.updated_at);
  for (const d of [...a, ...b]) {
    const seen = by.get(d.id);
    if (!seen || at(d) > at(seen) || (at(d) === at(seen) && d.revision > seen.revision)) by.set(d.id, d);
  }
  return [...by.values()].sort((x, y) => (x.created_at < y.created_at ? -1 : x.created_at > y.created_at ? 1 : x.id < y.id ? -1 : 1));
}

export interface DraftFields { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string; files: string[]; followUp: FollowUpChoice }

/**
 * A create's body (`email.drafts.create`): an empty To sends no `to`, so the server picks the last mail's sender; an
 * empty Subject sends none, so it picks the reply subject. Cc, Bcc, files and a follow-up only when there are some.
 */
export function createBody(f: DraftFields): Record<string, unknown> {
  const spec = followUpSpecOf(f.followUp);
  return {
    ...(f.to.length ? { to: f.to } : {}), ...(f.cc.length ? { cc: f.cc } : {}), ...(f.bcc.length ? { bcc: f.bcc } : {}),
    ...(f.subject.trim() ? { subject: f.subject.trim() } : {}), body: f.body, ...(f.files.length ? { files: f.files } : {}),
    ...(spec ? { follow_up: spec, follow_up_reply_ends: f.followUp.replyEnds } : {}),
  };
}

/** An edit's body (`email.drafts.edit`): every field as it now stands, at the revision it was read at. */
export function editBody(f: DraftFields, revision: number): Record<string, unknown> {
  return { to: f.to, cc: f.cc, bcc: f.bcc, subject: f.subject.trim(), body: f.body, files: f.files, follow_up: followUpSpecOf(f.followUp) ?? "none", follow_up_reply_ends: f.followUp.replyEnds, revision };
}

// ---- follow-ups (P2a) ----------------------------------------------------------------------------------------------

/** The composer's follow-up: none, 1 day, 3 days, 1 week or a date (09:00 that morning, here), and whether a reply ends it. */
export interface FollowUpChoice { mode: "none" | "1d" | "3d" | "1w" | "date"; date: string; replyEnds: boolean }
export const FOLLOW_UP_CHOICES = [["none", "None"], ["1d", "1 day"], ["3d", "3 days"], ["1w", "1 week"], ["date", "Pick a date"]] as const;
export const noFollowUp = (): FollowUpChoice => ({ mode: "none", date: "", replyEnds: true });

/** A `YYYY-MM-DD` as 09:00 local that day, or null. */
const nineOn = (date: string): Date | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 9, 0, 0) : null;
};
/** A local `YYYY-MM-DD`. */
export const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** What the server takes (`1d`, `3d`, `1w`, a moment), or null for none (or a date not picked yet). */
export function followUpSpecOf(c: FollowUpChoice): string | null {
  if (c.mode === "none") return null;
  if (c.mode === "date") return nineOn(c.date)?.toISOString() ?? null;
  return c.mode;
}

/** When it would be due if sent at `from`. */
export function followUpDue(c: FollowUpChoice, from = Date.now()): Date | null {
  if (c.mode === "none") return null;
  if (c.mode === "date") return nineOn(c.date);
  return new Date(from + { "1d": 1, "3d": 3, "1w": 7 }[c.mode] * 86_400_000);
}

/** A draft's stored follow-up (`email_outbound.follow_up`) as the picker shows it. */
export function choiceOf(spec: string | null, replyEnds: boolean): FollowUpChoice {
  if (spec === "1d" || spec === "3d" || spec === "1w") return { mode: spec, date: "", replyEnds };
  const at = spec && !/^\d+[hdw]$/.test(spec) ? new Date(spec) : null;
  return at && !Number.isNaN(at.getTime()) ? { mode: "date", date: isoDay(at), replyEnds } : { ...noFollowUp(), replyEnds };
}

const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Fri 18 Dec". */
export const dayText = (d: Date | string) => {
  const x = new Date(d);
  return `${WD[x.getDay()]} ${x.getDate()} ${MON[x.getMonth()]}`;
};
/** "Fri 18 Dec, 9:00 a.m.". */
export const whenText = (d: Date | string) => `${dayText(d)}, ${new Date(d).toLocaleTimeString("en-CA", { hour: "numeric", minute: "2-digit" })}`;

/** What the picker says the follow-up will do. */
export function followUpNote(c: FollowUpChoice, from = Date.now()): string {
  if (c.mode === "none") return "No follow-up: once sent, the thread stays where it is.";
  const at = followUpDue(c, from);
  if (!at) return "Pick the date the answer is due.";
  return `Once sent, the thread waits until ${whenText(at)}: it leaves Needs me and the queue until then. ${c.replyEnds ? "A reply ends the wait" : "A reply wakes the thread, but the date stays"}; no reply by then, and it comes back to your Needs me.`;
}

// ---- the timeline (P2a) --------------------------------------------------------------------------------------------

/** One row of the thread's timeline: a message, a draft card (or a discarded line), or a sent mail's follow-up row. */
export type TimelineItem<M> = { kind: "message"; m: M } | { kind: "draft"; d: Draft } | { kind: "follow_up"; d: Draft };

/**
 * The thread's messages and email woven in time order: an unsent draft where it was started (one older than the window
 * shown, at its top while open), a sent mail as its `external` message at its send time (never its draft card), and a
 * follow-up row right after the sent mail that set it. `older`: the window does not start at the thread's first message.
 */
export function weave<M extends { id: string; created_at: string }>(messages: M[], drafts: Draft[], older: boolean): TimelineItem<M>[] {
  const first = messages[0] ? Date.parse(messages[0].created_at) : -Infinity;
  const at = new Map(messages.map((m, i) => [m.id, i]));
  const rows: { item: TimelineItem<M>; t: number; rank: number }[] = messages.map((m, i) => ({ item: { kind: "message", m }, t: Date.parse(m.created_at), rank: i * 2 }));
  for (const d of drafts) {
    const t = Date.parse(d.created_at);
    if (d.state !== "sent") {
      const open = d.state !== "discarded";
      if (older && t < first && !open) continue;
      rows.push({ item: { kind: "draft", d }, t: older && t < first ? first : t, rank: -1 });
    } else if (d.follow_up_state && d.follow_up_state !== "pending") {
      const i = d.external_message_id ? at.get(d.external_message_id) : undefined;
      if (i !== undefined) rows.push({ item: { kind: "follow_up", d }, t: Date.parse(messages[i]!.created_at), rank: i * 2 + 1 });
      else if (!older || Date.parse(d.sent_at ?? d.updated_at) >= first) rows.push({ item: { kind: "follow_up", d }, t: Date.parse(d.sent_at ?? d.updated_at), rank: Infinity });
    }
  }
  return rows.sort((a, b) => a.t - b.t || a.rank - b.rank).map((r) => r.item);
}

/**
 * Email only: mail, drafts and mail events (inbound and sent mail, the thread's email events); every member and agent
 * post is hidden, and counted.
 */
export function emailOnly<M extends { id: string; kind: string; via?: string | null }>(items: TimelineItem<M>[], inbound: Record<string, unknown>): { items: TimelineItem<M>[]; hidden: number } {
  const kept = items.filter((x) => x.kind !== "message" || x.m.kind === "external" || !!inbound[x.m.id] || (x.m.kind === "event" && x.m.via === "email"));
  return { items: kept, hidden: items.length - kept.length };
}

/** "Follow-up Fri 18 Dec" or "Follow-up due" for a thread's head and its sent card; null with none open. */
export function followUpChip(d: Pick<Draft, "follow_up_state" | "follow_up_at">): { text: string; cls: string } | null {
  if (d.follow_up_state === "waiting" && d.follow_up_at) return { text: `Follow-up ${dayText(d.follow_up_at)}`, cls: "st-waiting" };
  if (d.follow_up_state === "due") return { text: "Follow-up due", cls: "st-failed" };
  return null;
}

// ---- the recipient picker (P2a) ------------------------------------------------------------------------------------

/** An address as the server keeps it (normAddress lowercases it whole). */
export const normAddr = (a: string) => a.trim().toLowerCase();
/** A typed full address (the server still checks it). */
export const isAddress = (s: string) => /^[^\s@,;<>"()]+@[^\s@,;<>"()]+\.[^\s@,;<>"()]+$/.test(s.trim());

export interface PickOption { address: string; name: string; company: string; suppressed: SuppressedAs; flagged: boolean; fresh: boolean; typed: boolean }

/**
 * The picker's options for a field: this thread's correspondents first, then the contact book, then the typed full
 * address; `query` filters by name, address or company, and anything already picked (in To, Cc or Bcc) is left out, as is
 * anyone ignored in Rolodex, unless they are on the thread or typed in full.
 * `fresh`: the thread never mailed it, so sending needs the yes; `suppressed` ones are listed but cannot be picked.
 */
export function pickOptions(query: string, taken: string[], correspondents: string[], book: Contact[]): { here: PickOption[]; book: PickOption[]; typed: PickOption[] } {
  const q = query.trim().toLowerCase();
  const done = new Set(taken.map(normAddr));
  const known = new Set(correspondents.map(normAddr));
  const byAddr = new Map(book.map((c) => [normAddr(c.address), c]));
  const opt = (address: string, typed = false): PickOption => {
    const c = byAddr.get(normAddr(address));
    return { address, name: c?.name || address, company: c?.tags.find((t) => groupOf(t.tag) === COMPANY)?.label ?? "", suppressed: c?.suppressed ?? null, flagged: !!c?.flagged, fresh: !known.has(normAddr(address)), typed };
  };
  const match = (o: PickOption) => !q || [o.name, o.address, o.company].some((x) => x.toLowerCase().includes(q));
  const here = [...known].filter((a) => !done.has(a)).map((a) => opt(a)).filter(match);
  const fromBook = book.filter((c) => !c.ignored && !known.has(normAddr(c.address)) && !done.has(normAddr(c.address))).map((c) => opt(c.address)).filter(match);
  const raw = query.trim();
  const typed = isAddress(raw) && !done.has(normAddr(raw)) && !known.has(normAddr(raw)) && (!byAddr.has(normAddr(raw)) || byAddr.get(normAddr(raw))!.ignored) ? [opt(raw, true)] : [];
  return { here, book: fromBook, typed };
}
