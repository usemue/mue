/** The states a thread rests in once its work is over. */
export const DONE_STATES = ["settled", "failed", "cancelled", "migrated"];

/**
 * Did your action end the thread? `from` is its state before the action; `res` is the action's own
 * response, whose `state` is the outcome. Never a later read: an end someone else made meanwhile does not count.
 * `ends` marks an action that can end a thread (cancel, fail, the settle exit). Each refuses a thread that has
 * already ended, so its terminal response is its own doing. Every other action (reply, priority, answering an
 * ask, …) reports the thread's current state without changing it to an end, so its response never counts.
 */
export const endedNow = (from: string, res: unknown, ends: boolean): boolean => {
  const to = (res as { state?: unknown } | null | undefined)?.state;
  return ends && typeof to === "string" && DONE_STATES.includes(to) && !DONE_STATES.includes(from);
};

/**
 * May a response to your action still move the page? Only while the page that started it is alive (`disposed` is
 * set on cleanup) and still shows the thread it started on: the router reuses the page for `/t/a` → `/t/b`, and a
 * response that lands after you left must not override where you went.
 */
export const stillShowing = (startedOn: string, now: string, disposed: boolean): boolean => !disposed && startedOn === now;
