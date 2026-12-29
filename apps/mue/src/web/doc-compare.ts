/**
 * Compare revisions on the Docs page (docs.diff). From/To take any revision the server accepts, typed or picked from the
 * file's known revisions, so a comparison is never limited to the History list's window.
 */

/** A typed revision as docs.diff takes it: a bare number becomes `r<n>`; anything else goes as typed, and the server
 * answers bad_rev or not-found for what it cannot resolve. */
export function revInput(text: string): string {
  const t = text.trim();
  return /^\d+$/.test(t) ? `r${t}` : t;
}

/** The workspace revision just before `rev` (revisions number the workspace's commits in order), or null for the first. */
export function revBefore(rev: number): number | null {
  return rev > 1 ? rev - 1 : null;
}

/** Default From/To for a file whose changing revisions, newest first, are `revs`: the latest change. */
export function defaultPicks(revs: number[]): { from: string; to: string } | null {
  const to = revs[0];
  if (!to) return null;
  const from = revs[1] ?? revBefore(to);
  return from ? { from: `r${from}`, to: `r${to}` } : null;
}
