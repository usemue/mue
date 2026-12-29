// A project's ownership and lifecycle (ADR 0009, "Ownership and lifecycle are server-held"): Transfer owner and
// Conclude, opened from the project's Options for whoever may (`can.transfer`, `can.conclude` from projects.get), and a
// kind's Instances and Update instances (`can.kind_apply`). Each has its CLI verb: `mue project-transfer`, `mue project-conclude`, `mue project-new --kind`,
// `mue kind-apply`.
import { A } from "@solidjs/router";
import { createResource, createSignal, For, Show } from "solid-js";
import { agoText, api } from "../api.ts";
import { projectHref } from "../project-board.ts";
import { kept } from "../resource.ts";
import { projectProblem, type LeadOptionsData } from "./project-edit.tsx";

const who = (m: { handle: string; name: string; kind: string }) => `${m.kind === "agent" ? "Agent" : "Person"} · @${m.handle}${m.name && m.name !== m.handle ? ` (${m.name})` : ""}`;

/** Hand the project to another owner: those `lead-options` names for it are exactly whom the server accepts. */
export function TransferPanel(props: { slug: string; owner: string | null; onDone: (message: string) => void; onClose: () => void }) {
  const [opts] = createResource(() => props.slug, (s) => api<LeadOptionsData>("leads.options", {}, undefined, { project: s }));
  const [to, setTo] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const targets = () => (opts()?.owners ?? []).filter((o) => o.handle !== props.owner);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (saving() || !to()) return;
    setSaving(true);
    setError("");
    try {
      const r = await api("projects.transfer", { slug: props.slug }, { to: to() });
      props.onDone(`@${r.owner} owns this project now.`);
    } catch (err) {
      setError(projectProblem(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form id="project-transfer" class="card wake-panel" aria-label="Transfer owner" onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape" && !saving()) { e.preventDefault(); props.onClose(); } }}>
      <p class="small">Owner: <span class="strong">{props.owner ? `@${props.owner}` : "none"}</span>. The owner is answered when the lead asks, and may conclude the project.</p>
      <label>New owner<select id="project-transfer-to" required disabled={saving() || !opts()} value={to()} onChange={(e) => setTo(e.currentTarget.value)}>
        <option value="">{opts() ? (targets().length ? "Choose who owns it" : "Nobody you may hand it to") : opts.error ? "Couldn’t load owners" : "Loading owners…"}</option>
        <For each={targets()}>{(o) => <option value={o.handle} selected={to() === o.handle}>{who(o)}</option>}</For>
      </select></label>
      <p class="muted small">You may hand it to yourself or someone above you in People; administrators to any member who can read it.</p>
      <Show when={error()}><div class="error" role="alert">{error()}</div></Show>
      <div class="options">
        <button class="btn primary small" disabled={saving() || !to()}>{saving() ? "Transferring…" : "Transfer"}</button>
        <button type="button" class="btn ghost small" disabled={saving()} onClick={props.onClose}>Close</button>
      </div>
      <p class="muted small">From the CLI: <code>mue project-transfer {props.slug} --to &lt;handle&gt;</code></p>
    </form>
  );
}

/**
 * Conclude the project, with an optional summary posted in its lead thread. `summary`: whether the viewer may post
 * there (the server refuses a summary from someone who may not, and concludes without one).
 */
export function ConcludePanel(props: { slug: string; lead: string | null; summary: boolean; onDone: (message: string) => void; onClose: () => void }) {
  const [text, setText] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const submit = async (e: Event) => {
    e.preventDefault();
    if (saving()) return;
    setSaving(true);
    setError("");
    try {
      await api("projects.conclude", { slug: props.slug }, text().trim() ? { summary: text().trim() } : {});
      props.onDone("Project concluded. It is kept: its conversation and threads stay readable.");
    } catch (err) {
      setError(projectProblem(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form id="project-conclude" class="card wake-panel" aria-label="Conclude project" onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape" && !saving()) { e.preventDefault(); props.onClose(); } }}>
      <p class="small">Concluding keeps the project: its conversation and its threads stay readable. {props.lead ? `@${props.lead} wakes no more, ` : ""}it leaves the project list, and it takes no new threads. Its owner or an administrator can reopen it.</p>
      <Show when={props.summary} fallback={<p class="muted small">You may not post where its lead talks, so it is concluded without a summary.</p>}>
        <label>Summary <span class="muted small">optional, posted in the conversation</span><textarea id="project-conclude-summary" rows={3} value={text()} onInput={(e) => setText(e.currentTarget.value)} /></label>
      </Show>
      <Show when={error()}><div class="error" role="alert">{error()}</div></Show>
      <div class="options">
        <button class="btn primary small" disabled={saving()}>{saving() ? "Concluding…" : "Conclude"}</button>
        <button type="button" class="btn ghost small" disabled={saving()} onClick={props.onClose}>Close</button>
      </div>
      <p class="muted small">From the CLI: <code>mue project-conclude {props.slug} --summary "…"</code></p>
    </form>
  );
}

export interface InstanceRow { slug: string; title: string; owner: string | null; concluded_at: string | null; active_at: string | null }

/** A kind's instances: open ones first, each with its owner and last activity; Start one for whoever may. */
export function InstancesPanel(props: { slug: string; instances: InstanceRow[]; counts: { open: number; concluded: number }; settings: Record<string, unknown> | null; canStart: boolean; restricted: boolean; onStart: () => void }) {
  return (
    <section id="project-instances" class="card wake-panel" aria-labelledby="project-instances-heading">
      <header class="chat-threads-head">
        <h3 id="project-instances-heading" class="section-heading">Instances · {props.counts.open} open, {props.counts.concluded} concluded</h3>
        <Show when={props.canStart}><button type="button" class="btn primary small" onClick={props.onStart}>Start one</button></Show>
      </header>
      <Show when={props.settings}>{(s) => (
        <p class="small" id="project-instance-settings">Instances take their own {Object.keys(s()).map((k) => (FIELD_NAMES[k] ?? k).toLowerCase()).join(", ")} (<code>instances:</code> in this kind's file); the rest is this kind's.</p>
      )}</Show>
      <Show when={props.instances.length} fallback={<p class="muted small">No instances yet. {props.canStart ? "Start one: paste a request, and this kind's lead takes it from there." : props.restricted ? "This kind is hidden from some people, so it starts one only under a short name whose path is no wider than its own, or once an administrator widens who may read it." : "Whoever may post where its instances talk can start one."}</p>}>
        <div class="list">
          <For each={props.instances}>{(i) => (
            <A class="row" href={projectHref({}, { p: i.slug })}>
              <span class={`chip ${i.concluded_at ? "st-settled" : "st-claimed"}`}>{i.concluded_at ? "Concluded" : "Open"}</span>
              <span class="row-title">{i.title}</span>
              <span class="muted small">{i.owner ? `@${i.owner}` : "no owner"}{i.active_at ? ` · active ${agoText(i.active_at)}` : ""}</span>
            </A>
          )}</For>
        </div>
      </Show>
      <p class="muted small">From the CLI: <code>mue project {props.slug}</code>, <code>mue project-new {props.restricted ? "<slug> " : ""}--kind {props.slug} --goal @request.md</code></p>
    </section>
  );
}

const FIELD_NAMES: Record<string, string> = {
  lead_channel: "Lead channel", lead: "Lead", lead_template: "Lead template", lead_prompt: "Instructions", lead_run: "Run", lead_model: "Model", lead_effort: "Effort", feed_every: "Feed interval",
};
/** What the panel offers: the run, the model and the effort are one choice, which the server applies whole. */
const CHOICES: [key: string, name: string][] = Object.entries({ ...FIELD_NAMES, lead_run: "Run, model and effort" }).filter(([k]) => k !== "lead_model" && k !== "lead_effort");
const fieldText = (v: unknown): string => v === null ? "none" : typeof v === "object" ? Object.values(v).join(" · ") : String(v).trim();
interface ApplyRow { slug: string; title: string; owner: string | null; outcome: "change" | "same" | "blocked" | "applied" | "failed"; changes: { field: string; from: unknown; to: unknown }[]; moves: { from: string; to: string } | null; note: string | null }
interface ApplyAnswer { plan: string; applied: boolean; instances: ApplyRow[] }
const OUTCOME: Record<ApplyRow["outcome"], { text: string; chip: string }> = {
  change: { text: "Will change", chip: "st-claimed" }, same: { text: "No change", chip: "st-settled" }, blocked: { text: "Skipped", chip: "st-failed" }, applied: { text: "Changed", chip: "st-claimed" }, failed: { text: "Not changed", chip: "st-failed" },
};

/**
 * Give a kind's live instances its settings again (ADR 0009, I-5), for installation admins: choose what, preview it, then
 * apply exactly that preview (its `plan`). Any other choice drops the preview.
 */
export function KindApplyPanel(props: { slug: string; instances: InstanceRow[]; onApplied: () => void; onClose: () => void }) {
  const [fields, setFields] = createSignal<string[]>([]);
  const [instance, setInstance] = createSignal("");
  const [answer, setAnswer] = createSignal<ApplyAnswer | null>(null);
  const [busy, setBusy] = createSignal<"" | "preview" | "apply">("");
  const [error, setError] = createSignal("");
  const open = () => props.instances.filter((i) => !i.concluded_at);
  const count = (o: ApplyRow["outcome"]) => answer()?.instances.filter((i) => i.outcome === o).length ?? 0;
  const choose = (set: () => void) => { set(); setAnswer(null); setError(""); };
  const send = async (plan?: string) => {
    if (busy() || !fields().length) return;
    setBusy(plan ? "apply" : "preview");
    setError("");
    try {
      setAnswer(await api<ApplyAnswer>("projects.kind_apply", { slug: props.slug }, { fields: fields(), ...(instance() ? { instance: instance() } : {}), ...(plan ? { plan } : {}) }));
    } catch (e) {
      setAnswer(null);
      setError(projectProblem(e));
    } finally {
      setBusy("");
      if (plan) props.onApplied();
    }
  };
  return (
    <form id="project-kind-apply" class="card wake-panel" aria-label="Update instances" onSubmit={(e) => { e.preventDefault(); void send(); }} onKeyDown={(e) => { if (e.key === "Escape" && !busy()) { e.preventDefault(); props.onClose(); } }}>
      <p class="small">Open instances keep the settings they started with. This gives them this kind's settings as they are now. Concluded ones stay as they are.</p>
      <fieldset disabled={!!busy()}>
        <legend class="small strong">What to update</legend>
        <For each={CHOICES}>{([k, name]) => (
          <label class="check"><input type="checkbox" name={k} checked={fields().includes(k)} onChange={(e) => { const on = e.currentTarget.checked; choose(() => setFields(on ? [...fields(), k] : fields().filter((x) => x !== k))); }} /> {name}</label>
        )}</For>
      </fieldset>
      <label>Which<select id="project-kind-apply-instance" disabled={!!busy()} value={instance()} onChange={(e) => { const v = e.currentTarget.value; choose(() => setInstance(v)); }}>
        <option value="">Every open instance</option>
        <For each={open()}>{(i) => <option value={i.slug} selected={instance() === i.slug}>{i.title} · {i.slug}</option>}</For>
      </select></label>
      <Show when={error()}><div class="error" role="alert">{error()}</div></Show>
      <Show when={answer()}>{(r) => (
        <div role="status" class="kind-apply-rows">
          <p class="small strong">{!r().instances.length ? "No open instances." : r().applied ? `${count("applied")} changed, ${count("failed")} not changed, ${count("blocked")} skipped.` : count("change") ? `${count("change")} will change, ${count("blocked")} skipped. Nothing is changed yet.` : count("blocked") ? `Nothing will change, ${count("blocked")} skipped.` : "Nothing to change."}</p>
          <ul>
            <For each={r().instances}>{(i) => (
              <li>
                <span class={`chip ${OUTCOME[i.outcome].chip}`}>{OUTCOME[i.outcome].text}</span> <span class="strong">{i.title}</span> <span class="muted small">{i.owner ? `@${i.owner}` : ""}</span>
                <For each={i.changes}>{(c) => <div class="small kind-apply-change"><span class="muted">{FIELD_NAMES[c.field] ?? c.field}:</span> {fieldText(c.from)} <span aria-label="becomes">→</span> {fieldText(c.to)}</div>}</For>
                <Show when={i.moves}>{(m) => <div class="small">{r().applied && i.outcome === "applied" ? "Its conversation moved" : "Its conversation moves"} from #{m().from} to #{m().to}.</div>}</Show>
                <Show when={i.note}><div class="small muted">{i.note}</div></Show>
              </li>
            )}</For>
          </ul>
        </div>
      )}</Show>
      <div class="options">
        <button class={`btn small ${count("change") && !answer()?.applied ? "" : "primary"}`} disabled={!!busy() || !fields().length}>{busy() === "preview" ? "Checking…" : "Preview"}</button>
        <Show when={!answer()?.applied && count("change")}><button type="button" class="btn primary small" disabled={!!busy()} onClick={() => void send(answer()!.plan)}>{busy() === "apply" ? "Updating…" : `Update ${count("change")} instance${count("change") === 1 ? "" : "s"}`}</button></Show>
        <button type="button" class="btn ghost small" disabled={!!busy()} onClick={props.onClose}>Close</button>
      </div>
      <p class="muted small">From the CLI: <code>mue kind-apply {props.slug} --fields {fields().join(",") || "lead_channel"}{instance() ? ` --instance ${instance()}` : ""}</code></p>
    </form>
  );
}

/** The answer of `GET /v1/projects/:slug/follows` (ADR 0025). */
interface FollowsData { slug: string; kind_of: string | null; follows: string[]; offered: string[]; can: { follow: boolean; unfollow: boolean } }

/**
 * An instance's departments (ADR 0025): those it follows and those its kind offers, followed or unfollowed here by
 * whoever may (`can`: its owner or an admin, who may edit it). Each department followed is a parent, whose lead hears it.
 */
export function FollowsPanel(props: { slug: string; onDone: (message: string) => void }) {
  const [res, { refetch }] = createResource(() => props.slug, (s) => api<FollowsData>("projects.follows", { slug: s }));
  const data = kept(res, () => props.slug);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const change = async (department: string, on: boolean) => {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await api(on ? "projects.follow" : "projects.unfollow", { slug: props.slug, department });
      await refetch();
      props.onDone(on ? `Following ${department}.` : `No longer following ${department}.`);
    } catch (e) {
      setError(projectProblem(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Show when={data.error() || data()?.offered.length || data()?.follows.length}>
      <section id="project-follows" class="card wake-panel" aria-labelledby="project-follows-heading">
        <header class="chat-threads-head"><h3 id="project-follows-heading" class="section-heading">Departments</h3></header>
        <Show when={error()}><p class="error small" role="alert">{error()}</p></Show>
        <Show when={data.error()}><p class="error small" role="alert">Couldn’t load the departments. {projectProblem(data.error())} <button type="button" class="btn small" onClick={() => void refetch()}>Retry</button></p></Show>
        <div class="list">
          <For each={[...new Set([...(data()?.offered ?? []), ...(data()?.follows ?? [])])]}>{(d) => {
            const on = () => !!data()?.follows.includes(d);
            return (
              <div class="row">
                <A class="row-title" href={projectHref({}, { p: d })}>{d}</A>
                <span class="muted small">{on() ? "Following" : "Not followed"}</span>
                <Show when={on() ? data()?.can.unfollow : data()?.can.follow}><button type="button" class="btn small" disabled={busy()} onClick={() => void change(d, !on())}>{on() ? "Unfollow" : "Follow"}</button></Show>
              </div>
            );
          }}</For>
        </div>
        <p class="muted small">A department followed is a parent: its lead hears this project's lead. From the CLI: <code>mue follows {props.slug}</code>, <code>mue follow {props.slug} &lt;department&gt;</code></p>
      </section>
    </Show>
  );
}
