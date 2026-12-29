// The conversation's message window (the latest 200 from the server) as a page shows it. Pure, so it is tested
// without a browser.

export interface WindowRow { id: string }

/** The messages on a thread's latest page (`threads.get`). */
const WINDOW = 200;

/** The parts of a `threads.get` answer its refetch works on. */
export interface ThreadAnswer {
  thread: { id: string };
  messages: WindowRow[];
  message_range: { start: number; end: number; total: number } | null;
  older: string | null;
  partial?: boolean;
  /** The marker the next refetch sends as `since`; null on an earlier page. */
  sync?: string | null;
}

/**
 * A `partial` answer (`since`: only the messages written or edited since) merged into the answer held for the same
 * thread: the same window a full read gives. Null when the merged rows do not add up to the server's count: something
 * was missed, so read the thread in full.
 */
export function mergeAnswer<T extends ThreadAnswer>(held: T, next: T): T | null {
  const rows = new Map(held.messages.map((m) => [m.id, m]));
  for (const m of next.messages) rows.set(m.id, m);
  // An edit to a message older than the held window sorts before it and drops out here; one that is new fills it.
  const messages = [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).slice(-WINDOW);
  const total = next.message_range?.total ?? 0;
  if (messages.length !== Math.min(WINDOW, total)) return null;
  return { ...next, partial: false, messages, older: total > WINDOW ? messages[0]!.id : null };
}

/**
 * The rows to show: the latest window, preceded (in id order) by the row of every open edit in this thread whose
 * message has dropped out of it. A pinned row is the object captured when its edit opened, so a keyed <For> keeps
 * its editor mounted; `pinned` counts them, for the "Editing an earlier message" note.
 */
export function visibleMessages<T extends WindowRow>(window: { thread: string; messages: T[] }, openEdits: { thread: string; row: T }[]): { rows: T[]; pinned: number } {
  const shown = new Set(window.messages.map((m) => m.id));
  const seen = new Set<string>();
  const pinned = openEdits
    .filter((e) => e.thread === window.thread && !shown.has(e.row.id) && !seen.has(e.row.id) && seen.add(e.row.id))
    .map((e) => e.row)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { rows: [...pinned, ...window.messages], pinned: pinned.length };
}

/**
 * Whether the conversation scrolls to its newest message: always on opening or switching a thread and after your
 * own Send; otherwise only when the newest message changed and the reader was at the bottom (as recorded at the last
 * scroll, before new rows grew the list). Keyed on the newest id, never the count: a full window keeps its count.
 */
export function followNewest(prev: { thread: string; newest: string | undefined } | undefined, next: { thread: string; newest: string | undefined }, o: { atBottom: boolean; sent: boolean }): boolean {
  if (!prev || prev.thread !== next.thread || o.sent) return true;
  return next.newest !== prev.newest && o.atBottom;
}

/** The first message after the read cursor as it was on arrival that someone else wrote: where "New" goes, or null. */
export function firstUnread(messages: { id: string; author: { handle: string } }[], cursor: string | null | undefined, me: string | undefined): string | null {
  if (!cursor) return null;
  return messages.find((m) => m.id > cursor && m.author.handle !== me)?.id ?? null;
}
