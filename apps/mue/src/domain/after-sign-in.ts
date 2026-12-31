/**
 * Where a person who just signed in goes on to: the page whose link they opened signed out, for a preview (ADR 0022) or a
 * machine or terminal to approve (ADR 0027, ADR 0030, its code included), else the start. A path on this server, never an address from outside.
 */
export function afterSignIn(at: { pathname: string; search: string }): string {
  if (at.pathname.startsWith("/previews/")) return at.pathname;
  return at.pathname === "/agent/connect" || at.pathname === "/login/terminal" ? at.pathname + at.search : "/";
}

/** The sign-in page's link to a provider. After a try that was refused (`?sign_in=`), it asks which account: the provider may send the same one straight back. */
export const signInPath = (provider: string, at: { pathname: string; search: string }): string =>
  `/auth/${provider}/start?next=${encodeURIComponent(afterSignIn(at))}${new URLSearchParams(at.search).has("sign_in") ? "&choose=1" : ""}`;
