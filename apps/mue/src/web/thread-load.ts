// Reading a thread for a page: whole at first, then only what changed since the answer the page holds.
import { api } from "./api.ts";
import { mergeAnswer } from "./message-window.ts";

/**
 * `held` is the page's last answer (any thread's). `whole` reads the thread in full: after a reconnect, or when a hidden
 * tab is shown again. So does a merge that does not add up, and a server that knows no `since` (it answers in full).
 */
export async function loadThread(id: string, held: any, opts: { before?: string | undefined; whole?: boolean } = {}): Promise<any> {
  const since = !opts.before && !opts.whole && held?.thread.id === id ? held.sync as string | null | undefined : undefined;
  const next = await api("threads.get", { id }, undefined, { before: opts.before, since: since ?? undefined });
  return next.partial ? mergeAnswer(held, next) ?? api("threads.get", { id }) : next;
}

/** What a page passes to its thread resource's `refetch` to read it in full. */
export const WHOLE = "whole";
