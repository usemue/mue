// Linking a chat account (ADR 0016): the chat tool shows its user, privately, a link here. Signed in, they see which
// outside account it is and confirm; this browser then signs in to the chat tool, and the link is made only if it is
// that account. Settings lists your links (LinkedAccounts); People shows everyone's to admins.
import { useSearchParams } from "@solidjs/router";
import { createResource, createSignal, For, Show } from "solid-js";
import { agoText, api, problemText } from "../api.ts";
import { loaded } from "../resource.ts";
import { me } from "../store.ts";

const RESULTS: Record<string, { ok: boolean; text: string }> = {
  linked: { ok: true, text: "Linked. What you write to Mue's leads in the chat now counts as yours. You can go back to the chat." },
  mismatch: { ok: false, text: "Not linked: the chat account you signed in with is not the one that asked. Ask from your own chat account, and sign in with it." },
  taken: { ok: false, text: "Not linked: that chat account is linked to another member. They unlink it first, from their settings." },
  expired: { ok: false, text: "Not linked: that took too long, or the link was already used. Ask again from the chat." },
  failed: { ok: false, text: "Not linked: signing in to the chat tool did not finish. Ask again from the chat." },
};

export function LinkPage() {
  const [sp] = useSearchParams();
  const code = () => (typeof sp["code"] === "string" ? sp["code"] : "");
  // Back from signing in to the chat tool: how it went.
  const result = () => (typeof sp["result"] === "string" ? sp["result"] : "");
  const [preview] = createResource(() => code() || null, (c) => api("links.preview", {}, undefined, { code: c }));
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const confirmLink = async () => {
    setBusy(true);
    setErr("");
    try {
      const r = await api("links.confirm", {}, { code: code() });
      location.assign(r.redirect);
    } catch (e) {
      setErr(problemText(e));
      setBusy(false);
    }
  };
  return (
    <div class="page link-page">
      <h1>Link a chat account</h1>
      <Show when={result()}>{(r) => (<>
        <p class={RESULTS[r()]?.ok ? "ok" : "error"} role="status">{(RESULTS[r()] ?? RESULTS["failed"]!).text}</p>
        {/* The address says how it went; the list, from Mue, is what is actually linked. */}
        <LinkedAccounts />
      </>)}</Show>
      <Show when={!result()}>
        <Show when={code()} fallback={<p class="muted">Open the link the chat tool gave you.</p>}>
          <Show when={!preview.error} fallback={<div class="error" role="alert">{problemText(preview.error)}</div>}>
            <Show when={loaded(preview)} fallback={<p class="muted small" role="status">Loading…</p>}>{(p) => (
              <Show when={!p().linked_to_other} fallback={<p class="error" role="alert">This {p().connector} account is linked to another member. They unlink it first, from their settings.</p>}>
                <p>
                  Link {p().connector} account <span class="strong">{p().name ?? p().user}</span> <span class="muted small">({p().user}, workspace {p().workspace})</span> to your account, <span class="strong">@{me()?.member.handle}</span>?
                </p>
                <p class="muted small">Next you sign in to {p().connector} in this browser: the link is made only if you sign in as that account. From then on, what it writes to Mue's leads counts as written by you.</p>
                <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
                <button class="btn primary" disabled={busy()} onClick={() => void confirmLink()}>{busy() ? "Signing in…" : `Link with ${p().connector}`}</button>
              </Show>
            )}</Show>
          </Show>
        </Show>
      </Show>
    </div>
  );
}

/** Your linked chat accounts, each with Unlink (mue links, mue unlink). */
export function LinkedAccounts() {
  const [links, { refetch }] = createResource(() => api<any[]>("links.list"));
  const [err, setErr] = createSignal("");
  const unlink = async (l: any) => {
    if (!confirm(`Unlink ${l.name ?? l.user} (${l.connector})? Its messages will then be read as context only.`)) return;
    setErr("");
    try {
      await api("links.remove", {}, { connector: l.connector, workspace: l.workspace, user: l.user });
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  return (
    <Show when={(loaded(links) ?? []).length > 0 || err()}>
      <h2 id="settings-links" class="section-heading settings-section" tabIndex={-1}>Linked chat accounts</h2>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <div class="list"><For each={loaded(links) ?? []}>{(l: any) => (
        <div class="row">
          <span class="row-title"><span class="strong">{l.name ?? l.user}</span><span class="muted small session-detail">{l.connector} · workspace {l.workspace} · linked {agoText(l.linked_at)}</span></span>
          <button class="btn ghost small" onClick={() => void unlink(l)}>Unlink</button>
        </div>
      )}</For></div>
    </Show>
  );
}

/** Everyone's linked chat accounts by member handle, for admins (mue links --all); empty for anyone else. */
export function useAllLinks() {
  const [all, { refetch }] = createResource(() => (me()?.can?.connectors ? true : null), () => api<any[]>("links.list", {}, undefined, { all: "true" }));
  const byMember = () => {
    const m = new Map<string, any[]>();
    for (const l of loaded(all) ?? []) m.set(l.member, [...(m.get(l.member) ?? []), l]);
    return m;
  };
  return { byMember, refetch };
}
