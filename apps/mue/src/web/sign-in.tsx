// Signing in with a provider (ADR 0030): its button on the sign-in page, the accounts you linked (Settings), and signing a
// terminal in (`mue login`). The trip to the provider and back is the server's (`/auth/<provider>/start`), so these are links.
import { useSearchParams } from "@solidjs/router";
import { createResource, createSignal, For, Show } from "solid-js";
import { signInPath } from "../domain/after-sign-in.ts";
import { agoText, api, problemText } from "./api.ts";
import { PasskeySignIn } from "./passkeys.tsx";
import { loaded } from "./resource.ts";
import { me } from "./store.ts";

/** What went well, though a request to join (`domain_approve`) signs nobody in yet. */
const GOOD: Record<string, string> = {
  linked: "Linked. You can sign in with that account from now on.",
  requested: "Your request to join was sent. Once an administrator approves it, sign in here again.",
};
/** What the address says of a trip that came back (`Refusal`, server/sso.ts): the words are this page's own. */
const OUTCOMES: Record<string, string> = {
  cancelled: "You did not finish signing in. Try again when you are ready.",
  expired: "That sign-in took too long, or was already used. Try again.",
  failed: "The sign-in did not work. Try again; if it keeps failing, tell your workspace administrator.",
  off: "This workspace does not use that sign-in.",
  rate_limited: "Too many sign-ins from here. Wait a minute and try again.",
  sign_in_first: "Sign in to Mue first, then link the account from Settings.",
  not_invited: "No member here uses that account. Ask your workspace administrator to add its address to your member file, or for a sign-in link.",
  address_used: "That address already linked another account. Ask your workspace administrator for a new sign-in link.",
  needs_address: "You already have a linked account. Ask your workspace administrator to add this one's address to your member file first.",
  linked_elsewhere: "That account belongs to another member of this workspace.",
  link_invalid: "This sign-in link was used or has expired. Ask your workspace administrator for a new one.",
  denied: "Your request to join was denied. Ask your workspace administrator.",
  requests_full: "Too many people are asking to join. Ask your workspace administrator to answer them, then try again.",
  busy: "A lot is changing here right now. Try again in a moment.",
  suspended: "That member is suspended. Ask your workspace administrator.",
};
function Outcome() {
  const [sp] = useSearchParams();
  const what = () => (typeof sp["sign_in"] === "string" ? sp["sign_in"] : "");
  return (
    <Show when={what()}>
      <Show when={GOOD[what()]} fallback={<p class="error" role="alert">{OUTCOMES[what()] ?? OUTCOMES["failed"]}</p>}><p class="ok" role="status">{GOOD[what()]}</p></Show>
    </Show>
  );
}

/** The sign-in page's buttons, one for each provider and then a passkey, and why the last trip did not sign anyone in. */
export function SignIn() {
  const [providers] = createResource(() => api<{ id: string; title: string }[]>("auth.providers"));
  return (
    <>
      <Outcome />
      <For each={loaded(providers) ?? []}>{(p) => <a class="btn primary" href={signInPath(p.id, location)} rel="external">Sign in with {p.title}</a>}</For>
      <PasskeySignIn second={(loaded(providers) ?? []).length > 0} />
    </>
  );
}

export interface SignInAccount { id: string; provider: string; title: string; email: string | null; tenant: string | null; linked_via: string; linked_at: string; last_sign_in_at: string | null }
export const accountUse = (a: SignInAccount) => `${a.title} · linked ${agoText(a.linked_at)} · ${a.last_sign_in_at ? `used ${agoText(a.last_sign_in_at)}` : "not used yet"}`;

/** Your linked sign-in accounts, each with Unlink, and a link to add one. Nothing when this workspace has no provider and you have none. */
export function SignInAccounts() {
  const [accounts, { refetch }] = createResource(() => api<SignInAccount[]>("identities.list"));
  const [providers] = createResource(() => api<{ id: string; title: string }[]>("auth.providers"));
  const [err, setErr] = createSignal("");
  const unlink = async (a: SignInAccount) => {
    if (!confirm(`Unlink ${a.email ?? a.title}? The browsers and terminals signed in with it are signed out, this one too if it is one of them.`)) return;
    setErr("");
    try {
      await api("identities.unlink", { id: a.id });
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  return (
    <Show when={(loaded(accounts) ?? []).length > 0 || (loaded(providers) ?? []).length > 0 || accounts.error}>
      <h2 id="settings-sign-in" class="section-heading settings-section" tabIndex={-1}>Your sign-in accounts</h2>
      <p class="muted small">Accounts that sign you in to Mue. An administrator adds an address to your member file before you can link it.</p>
      <Outcome />
      <Show when={err() || accounts.error}><div class="error" role="alert">{err() || problemText(accounts.error)}</div></Show>
      <div class="list"><For each={loaded(accounts) ?? []}>{(a) => (
        <div class="row">
          <span class="row-title"><span class="strong">{a.email ?? "(no address)"}</span><span class="muted small session-detail">{accountUse(a)}</span></span>
          <button class="btn ghost small" aria-label={`Unlink ${a.email ?? a.title}`} onClick={() => void unlink(a)}>Unlink</button>
        </div>
      )}</For></div>
      <div class="actions"><For each={loaded(providers) ?? []}>{(p) => <a class="btn" href={`/auth/${p.id}/start?link=1`} rel="external">Link a {p.title} account</a>}</For></div>
    </Show>
  );
}

/** What a terminal says it is called, for a person to read: short, and without control or invisible characters. */
const saidName = (v: unknown) => (typeof v === "string" ? [...v.replace(/\p{C}/gu, "").trim()].slice(0, 60).join("") : "") || "(no name)";

/**
 * `mue login` opens this, on that computer or any other: signed in, the person confirms and gets the code to give the terminal.
 * The link has a `port` only where the command opened this browser itself: the code then goes back to it on this computer.
 */
export function TerminalSignIn() {
  const [sp] = useSearchParams();
  const challenge = () => (typeof sp["challenge"] === "string" ? sp["challenge"] : "");
  const port = () => { const n = Number(sp["port"]); return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null; };
  const [sessions] = createResource(() => api<any[]>("sessions.list"));
  const ends = () => (loaded(sessions) ?? []).find((s) => s.current)?.reauth_at as string | undefined;
  const [code, setCode] = createSignal<{ code: string; expires_in: string } | null>(null);
  const [declined, setDeclined] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const approve = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await api("auth.code", {}, { challenge: challenge() });
      if (port()) location.assign(`http://127.0.0.1:${port()}/?code=${encodeURIComponent(r.code)}`);
      else setCode(r);
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="page agent-page">
      <Show when={challenge()} fallback={<><h1>Sign in a terminal</h1><p class="muted">Run <code>mue login --server {location.origin}</code> in the terminal and open the link it prints.</p></>}>
        <Show when={!declined()} fallback={<><h1>Not signed in</h1><p role="status">That terminal has no access to your account.</p></>}>
          <Show when={code()} fallback={<>
            <h1>Sign in this terminal?</h1>
            <p>It will act as <span class="strong">@{me()?.member.handle}</span>, with everything you can do in Mue.</p>
            <dl class="agent-machine">
              <dt>Terminal</dt><dd>{saidName(sp["name"])} <span class="muted small">as it calls itself</span></dd>
              <Show when={ends()}>{(at) => <><dt>Signed in until</dt><dd>{new Date(at()).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} <span class="muted small">when this sign-in of yours ends</span></dd></>}</Show>
            </dl>
            <p class="muted small">Go on only if you, or an agent you work with, just ran <code>mue login</code>.</p>
            <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
            <button class="btn primary" disabled={busy()} onClick={() => void approve()}>{busy() ? "Signing in…" : port() ? "Sign in the terminal" : "Get the code"}</button>{" "}
            <button class="btn ghost" disabled={busy()} onClick={() => setDeclined(true)}>Not mine</button>
          </>}>{(c) => (<>
            <h1>Your code</h1>
            <p role="status"><span class="agent-check">{c().code}</span></p>
            <p>Type it in the terminal, or give it to the agent that sent you the link. It works once, for {c().expires_in}.</p>
            <p class="muted small">Give it to nobody else: whoever sent you that link signs in as you with it.</p>
          </>)}</Show>
        </Show>
      </Show>
    </div>
  );
}
