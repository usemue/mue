// What the member has not heard yet on one Mue server: their open asks and their projects' lead posts, against the relay's
// cursor for that server.
import type { Ask, Me, Message, Mue, Project } from "./mue.ts";
import { cursorOf, type State } from "./state.ts";

/** A Mue server by name, with the hub's client for it. */
export interface Source { name: string; mue: Mue }

/** One piece of news; `server` names where it lives, and `key` is unique across servers. */
export type Item =
  | { kind: "decision" | "fyi"; server: string; key: string; ask: Ask }
  | { kind: "lead_post"; server: string; key: string; project: Project; thread: string; message: string; from: string; body: string; at: string };

/** Projects whose lead conversation is the member's to hear: their own, with a lead that is not themselves. */
export const leadProjects = (projects: Project[], me: Me) =>
  projects.filter((p) => p.lead_thread && p.owner_id === me.id && p.lead !== me.handle);

/**
 * A lead thread's messages back to the cursor: the latest page, then older pages until the cursor's message is in
 * the window or the thread's start is (a busy lead can post more than a page between two calls). With no cursor,
 * the latest page only. Read without marking the thread read for the member.
 */
async function messagesAfter(mue: Mue, thread: string, after: string | undefined): Promise<Message[]> {
  let page = await mue.page(thread);
  const messages = [...page.messages];
  while (after !== undefined && page.older && (messages[0]?.id ?? "") > after) {
    page = await mue.page(thread, page.older);
    messages.unshift(...page.messages);
  }
  return messages;
}

/**
 * Every open ask addressed to them and every lead post newer than the cursor, decisions first, then lead posts
 * oldest first per project, then FYIs. Asks already read aloud are left out of `unread` but stay in `open` (still
 * decidable). It may set the cursor of a lead thread it meets for the first time: the caller saves the state.
 */
export async function news(src: Source, me: Me, state: State): Promise<{ unread: Item[]; open: Ask[] }> {
  const { name: server, mue } = src;
  const [needs, projects] = await Promise.all([mue.needsMe(), mue.projects()]);
  const cursor = cursorOf(state, server);
  const heard = new Set(cursor.asks);
  const seen = new Set<string>();
  const asks = (list: Ask[], kind: "decision" | "fyi") => list.flatMap((ask): Item[] => {
    if (seen.has(ask.id)) return [];
    seen.add(ask.id);
    return heard.has(ask.id) ? [] : [{ kind, server, key: `${server}/ask:${ask.id}`, ask }];
  });
  const decisions = asks([...needs.decide, ...needs.review], "decision");
  const fyi = asks(needs.fyi, "fyi");
  const posts: Item[] = [];
  for (const p of leadProjects(projects, me)) {
    const after = cursor.threads[p.lead_thread!];
    const messages = await messagesAfter(mue, p.lead_thread!, after);
    // A lead thread the relay has never read starts at its newest post: the news is what comes after.
    if (after === undefined) {
      cursor.threads[p.lead_thread!] = messages[messages.length - 1]?.id ?? "";
      continue;
    }
    for (const m of messages) {
      if (m.kind !== "post" || m.author_id === me.id || m.id <= after) continue;
      posts.push({ kind: "lead_post", server, key: `${server}/msg:${p.lead_thread}:${m.id}`, project: p, thread: p.lead_thread!, message: m.id, from: m.author?.handle ?? "the lead", body: m.body, at: m.created_at });
    }
  }
  const open = [...needs.decide, ...needs.review].filter((q, i, all) => all.findIndex((x) => x.id === q.id) === i);
  return { unread: [...decisions, ...posts, ...fyi], open };
}

/** News worth a phone call: a decision or a lead post (an FYI waits for the next call). */
export const callWorthy = (items: Item[]) => items.filter((i) => i.kind !== "fyi");

/** Move each item's own server cursor past items that were read aloud, and only those. */
export function markHeard(state: State, items: Item[]): void {
  for (const i of items) {
    const cursor = cursorOf(state, i.server);
    if (i.kind === "lead_post") {
      const prev = cursor.threads[i.thread] ?? "";
      if (i.message > prev) cursor.threads[i.thread] = i.message;
    } else if (!cursor.asks.includes(i.ask.id)) {
      cursor.asks.push(i.ask.id);
    }
    // Keep the asks list bounded: the newest 500 is far more than a walk's worth.
    if (cursor.asks.length > 500) cursor.asks.splice(0, cursor.asks.length - 500);
  }
}
