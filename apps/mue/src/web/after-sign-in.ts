/**
 * Where a person who just signed in goes on to: the page whose link they opened signed out, for a preview (ADR 0022) or a
 * machine to approve (ADR 0027, its code included), else the start. A path on this server, never an address from outside.
 */
export function afterSignIn(at: { pathname: string; search: string }): string {
  if (at.pathname.startsWith("/previews/")) return at.pathname;
  return at.pathname === "/agent/connect" ? at.pathname + at.search : "/";
}
