// The channel page's list: the first `pages` pages of channels.threads, each continuing from the last one's `next`, in
// the server's order (the channel's ops.order). A live refresh reads the same number of pages again, so loaded rows
// stay loaded. Pure over its page reader, so it is tested without a server.

export interface Page<T> { threads: T[]; next: string | null }

export async function loadPages<P extends Page<unknown>>(read: (before: string | undefined) => Promise<P>, pages: number): Promise<P> {
  let page = await read(undefined);
  const threads = [...page.threads];
  for (let i = 1; i < pages && page.next; i++) {
    page = await read(page.next);
    threads.push(...page.threads);
  }
  return { ...page, threads };
}
