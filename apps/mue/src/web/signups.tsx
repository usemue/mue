// Requests to join (ADR 0030; mue signups): somebody of a company whose sign-in asks first (`domain_approve`). A card in Needs me
// and on People, for administrators: approve them in the teams ticked, or deny. People lists the denied ones too, to reopen.
import { createEffect, createResource, createSignal, For, on, Show } from "solid-js";
import { ago, agoText, api, changes, problemText, reconciled } from "./api.ts";
import { Icon } from "./icons.tsx";

export interface Signup {
  id: string; status: "pending" | "denied"; name: string; email: string; tenant: string; title: string; handle: string; teams: string[];
  attempts: number; created_at: string; decided_by: string | null; decided_at: string | null;
}
export interface TeamChoice { name: string; title: string }

export function SignupCard(props: { s: Signup; teams: TeamChoice[]; onDone: (notice: string) => unknown }) {
  const [picked, setPicked] = createSignal(new Set(props.s.teams));
  const [busy, setBusy] = createSignal<"" | "approve" | "deny">("");
  const [err, setErr] = createSignal("");
  const who = () => props.s.name || props.s.email;
  const toggle = (team: string, on: boolean) => setPicked((s) => { const n = new Set(s); if (on) n.add(team); else n.delete(team); return n; });
  const run = async (kind: "approve" | "deny", call: () => Promise<string>) => {
    if (busy()) return;
    setBusy(kind);
    setErr("");
    try {
      await props.onDone(await call());
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy("");
    }
  };
  const approve = () => run("approve", async () => {
    const r = await api("signups.approve", { id: props.s.id }, { teams: [...picked()] });
    return `${who()} joined as @${r.handle}. Tell them to sign in again.`;
  });
  const deny = () => run("deny", async () => {
    await api("signups.deny", { id: props.s.id });
    return `Denied ${who()}. You can reopen the request on People.`;
  });
  return (
    <div class="card signup-card" role="region" aria-label={`${who()} asks to join`} aria-busy={!!busy()}>
      <div class="card-head"><span class="ask-title">{who()}</span></div>
      <div class="ask-meta muted small">
        <span class="ask-kind"><Icon name="people" />Asks to join</span>
        <span>{props.s.tenant}</span>
        <time dateTime={props.s.created_at} title={new Date(props.s.created_at).toLocaleString()}>Asked {ago(props.s.created_at) === "now" ? "just now" : `${ago(props.s.created_at)} ago`}</time>
        <Show when={props.s.attempts > 1}><span>Tried {props.s.attempts} times</span></Show>
      </div>
      <p>Signs in with {props.s.title} as <span class="strong">{props.s.email}</span>. Joins as @{props.s.handle}, a member.</p>
      <Show when={props.teams.length}>
        <fieldset class="signup-teams" disabled={!!busy()}>
          <legend class="small muted">Teams</legend>
          <For each={props.teams}>{(t) => <label class="team-pick"><input type="checkbox" checked={picked().has(t.name)} onChange={(e) => toggle(t.name, e.currentTarget.checked)} /><span>{t.title}</span></label>}</For>
        </fieldset>
      </Show>
      <div class="options">
        <button class="btn primary" disabled={!!busy()} aria-label={`Approve ${who()}`} onClick={() => void approve()}>{busy() === "approve" ? "Approving…" : "Approve"}</button>
        <button class="btn danger" disabled={!!busy()} aria-label={`Deny ${who()}`} onClick={() => void deny()}>{busy() === "deny" ? "Denying…" : "Deny"}</button>
      </div>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
    </div>
  );
}

/** On People, for administrators: the open requests and the denied ones. Nothing when there are none. */
export function SignupRequests(props: { teams: TeamChoice[]; onJoined: () => unknown }) {
  let heading: HTMLHeadingElement | undefined;
  const [res, { refetch }] = createResource(() => api<Signup[]>("signups.list"));
  const list = reconciled(res);
  const [notice, setNotice] = createSignal("");
  const [err, setErr] = createSignal("");
  createEffect(on(changes, (c) => { if (c.n && (c.all || c.config || c.inbox)) void refetch(); }, { defer: true }));
  const of = (status: Signup["status"]) => (list() ?? []).filter((s) => s.status === status);
  const done = async (n: string) => {
    setNotice("");
    setErr("");
    await refetch();
    props.onJoined();
    setNotice(n);
    heading?.focus();
  };
  const reopen = async (s: Signup) => {
    try {
      const r = await api("signups.reopen", { id: s.id });
      await done(r.admission === "domain_auto" ? `${s.name || s.email} is no longer denied. They join at their next sign-in.` : `${s.name || s.email}'s request is open again.`);
    } catch (e) {
      setErr(problemText(e));
    }
  };
  return (
    <Show when={list()?.length || notice() || res.error}>
      <h2 ref={heading} id="settings-signups" class="section-heading settings-section" tabIndex={-1}>Requests to join</h2>
      <div class="muted small" role="status" aria-live="polite">{notice()}</div>
      <Show when={err() || res.error}><div class="error" role="alert">{err() || problemText(res.error)}</div></Show>
      <For each={of("pending")}>{(s) => <SignupCard s={s} teams={props.teams} onDone={done} />}</For>
      <Show when={of("denied").length}>
        <div class="list" aria-label="Denied requests"><For each={of("denied")}>{(s) => (
          <div class="row">
            <span class="chip st-failed">Denied</span>
            <span class="row-title"><span class="strong">{s.name || s.email}</span><span class="muted small session-detail">{s.email} · by @{s.decided_by} {agoText(s.decided_at!)}{s.attempts > 1 ? ` · tried ${s.attempts} times` : ""}</span></span>
            <button class="btn ghost small" aria-label={`Reopen ${s.name || s.email}'s request`} onClick={() => void reopen(s)}>Reopen</button>
          </div>
        )}</For></div>
      </Show>
    </Show>
  );
}
