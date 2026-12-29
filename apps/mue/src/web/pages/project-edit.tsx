import { createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { api, ApiError, problemText } from "../api.ts";
import { RUN_KEY } from "../../domain/run-key.ts";
import { isDirty, projectChanges, projectEditKey, type ProjectEditDraft, type ProjectFields } from "../edit-drafts.ts";
import { leadChoices, projectFields, severalParents } from "../project-board.ts";
import { kept } from "../resource.ts";
import { drafts } from "../unsaved.ts";
import { closeDisclosure } from "./common.tsx";

/** A problem as the project forms and the own agent's pages show it: the server's wording for people when it has one, never a file name or a command. */
export function projectProblem(e: unknown): string {
  return e instanceof ApiError && typeof e.problem["ui"] === "string" ? e.problem["ui"] : problemText(e);
}

/** The answer of `GET /v1/lead-options`. */
export interface LeadOptionsData {
  edit: boolean;
  leads: { path: string; resolves: boolean; allowed: boolean } | null;
  channels: { path: string; title: string; restricted: boolean }[];
  owners: { handle: string; name: string; kind: string }[];
  owner: string | null;
  channel: { path: string; default: boolean; restricted: boolean } | null;
  problem: { code: string; ui: string } | null;
  members: { handle: string; name: string; kind: string; suspended: boolean }[];
  excluded: { handle: string; name: string; kind: string; code: string; reason: string }[];
  /** An existing project's agent lead that a save by this viewer would withhold project.yaml from, by channel. */
  withheld?: { channel: string | null; own_agent_of?: string } | null;
}

const who = (m: { handle: string; name: string; kind: string }) => `${m.kind === "agent" ? "Agent" : "Person"} · @${m.handle}${m.name && m.name !== m.handle ? ` (${m.name})` : ""}`;

/**
 * The lead channel and lead pickers, shared by New project and Edit project. Both lists come from `lead-options`,
 * which asks the server's own rule: the channels where you may create a lead, and the members you may make the lead in
 * the chosen one. For anyone left out it says why, by role. `current` keeps the project's own values selectable.
 * `channelNeeded`: whether this save would make a lead in the installation's leads channel (default: always), so a
 * viewer who may not do that must choose another channel; an edit that leaves the lead as it is need not.
 */
export function LeadPickers(props: {
  id: string; options: LeadOptionsData | undefined; error: unknown; disabled: boolean; channel: string; lead: string;
  allowNoLead?: boolean; current?: { channel: string; lead: string }; channelNeeded?: boolean; onChannel: (v: string) => void; onLead: (v: string) => void;
}) {
  const o = () => props.options;
  // The installation's leads channel is the empty choice, offered only where the viewer may make a lead there.
  const def = () => (o()?.leads?.allowed ? o()!.leads : null);
  const required = () => !def() && (props.channelNeeded ?? true);
  // A project that follows the installation's leads channel keeps it as its current value, even where the viewer may
  // not make a new lead there.
  const followed = () => (!def() && props.current && !props.current.channel && o()?.leads ? o()!.leads : null);
  const channels = () => (o()?.channels ?? []).filter((c) => c.path !== o()?.leads?.path);
  const leads = () => leadChoices(o()?.members ?? []);
  const left = (h: string) => o()?.excluded.find((m) => m.handle === h);
  const chosenLeft = () => (props.lead ? left(props.lead) : undefined);
  const keepChannel = () => props.current?.channel && props.current.channel === props.channel && !channels().some((c) => c.path === props.channel) ? props.channel : "";
  const keepLead = () => props.current?.lead && !leads().some((m) => m.handle === props.current!.lead) ? props.current.lead : "";
  return (
    <>
      <label>Lead channel{required() ? " (required)" : ""}<select id={`${props.id}-lead_channel`} required={required()} disabled={props.disabled || !o()} aria-describedby={`${props.id}-lead-channel-help`} value={props.channel} onChange={(e) => props.onChannel(e.currentTarget.value)}>
        <option value="">{o() ? (def() ? `#${def()!.path} (the installation's leads channel)` : followed() ? `#${followed()!.path} (the installation's leads channel, current)` : "Choose where the lead talks") : props.error ? "Couldn’t load channels" : "Loading channels…"}</option>
        <Show when={keepChannel()}><option value={keepChannel()} selected>#{keepChannel()} (current)</option></Show>
        <For each={channels()}>{(c) => <option value={c.path} selected={props.channel === c.path}>#{c.path}{c.title && c.title !== c.path ? ` · ${c.title}` : ""}{c.restricted ? " · restricted" : ""}</option>}</For>
      </select></label>
      <p id={`${props.id}-lead-channel-help`} class="muted small">Whoever may read this channel reads the lead's conversation, and whoever may post in it talks to the lead. Channels where you may create a lead.</p>
      <label>Lead{props.allowNoLead ? "" : " (required)"}<select id={`${props.id}-lead`} required={!props.allowNoLead} disabled={props.disabled || !o()} aria-describedby={`${props.id}-lead-help`} value={props.lead} onChange={(e) => props.onLead(e.currentTarget.value)}>
        <option value="">{!o() ? (props.error ? "Couldn’t load who may lead" : "Loading who may lead…") : props.allowNoLead ? "No lead" : "Choose who leads it"}</option>
        <Show when={keepLead()}><option value={keepLead()} selected={props.lead === keepLead()}>@{keepLead()} (current)</option></Show>
        <For each={leads()}>{(m) => <option value={m.handle} selected={props.lead === m.handle}>{who(m)}</option>}</For>
      </select></label>
      <div id={`${props.id}-lead-help`}>
        {/* With no lead and no channel chosen, a project that may have no lead has nothing to refuse. */}
        <Show when={props.lead || props.channel || !props.allowNoLead ? o()?.problem : null}>{(p) => <p class="error small" role="alert">{p().ui}</p>}</Show>
        <Show when={chosenLeft()}>{(m) => <p class="error small" role="alert">{m().reason}</p>}</Show>
        <Show when={o() && !o()!.problem}>
          <Show when={o()!.excluded.length} fallback={<p class="muted small">Agents you manage and people who may post in this channel can lead.</p>}>
            <details class="muted small lead-left-out"><summary>Not offered here ({o()!.excluded.length})</summary>
              <ul><For each={o()!.excluded}>{(m) => <li><span class="strong">@{m.handle}</span>: {m.reason}</li>}</For></ul>
            </details>
          </Show>
        </Show>
      </div>
    </>
  );
}

const ADVANCED = new Set(["lead_prompt", "lead_model", "lead_effort", "lead_run", "lead_workspace", "feed_every"]);

/**
 * Edit project: a form over project.yaml's keys, not the raw file. Its draft lives in the store under
 * `project:<slug>` with the revision it was read at; a save sends only the changed fields (`PATCH /v1/projects/:slug`)
 * based on that revision, so a file changed since is refused (409) and shown, never merged. The page mounts it exactly
 * while the URL says `?edit=project`, opening it at `field` when given.
 */
export function ProjectEditForm(props: { slug: string; title: string; field: string | undefined; projects: { slug: string; title: string }[]; owner: string | null; kindOf: string | null; instance: boolean; onCancel: () => void; onSaved: () => void }) {
  let form: HTMLFormElement | undefined;
  let error: HTMLDivElement | undefined;
  let active = true;
  onCleanup(() => { active = false; });
  const key = () => projectEditKey(props.slug);
  const entry = () => drafts.get<ProjectEditDraft>(key());
  const v = (): ProjectFields | undefined => entry()?.value.fields;
  const set = (patch: Partial<ProjectFields>) => drafts.update<ProjectEditDraft>(key(), { fields: { ...entry()!.value.fields, ...patch } });
  const saving = () => !!entry()?.saving;
  const [source, { refetch: reload }] = createResource(() => props.slug, (slug) => api("docs.read", {}, undefined, { path: `projects/${slug}/project.yaml` }));
  // Seeded from the file only when no draft exists, so a remount keeps the edit and its base revision.
  createEffect(on(() => source.state === "ready" ? source.latest : undefined, (d) => {
    if (!d || !active || drafts.get(key())) return;
    const base = projectFields(d.text);
    drafts.open<ProjectEditDraft>(key(), { kind: "edit-project", slug: props.slug, rev: d.rev, base, fields: { ...base } });
  }));
  const optionsKey = () => (v() ? JSON.stringify({ project: props.slug, lead_channel: v()!.lead_channel }) : null);
  const [optionsRes] = createResource(optionsKey, (k) => api<LeadOptionsData>("leads.options", {}, undefined, JSON.parse(k)));
  const options = kept(optionsRes, optionsKey);
  const [templatesRes] = createResource(() => api("leads.templates"));
  const templates = kept(templatesRes);
  // Open at `field` once, when the form is there (a kept draft included) and the field is enabled: the pickers wait
  // for lead-options and the template list, so focus waits for them too.
  let focusField = props.field;
  createEffect(() => {
    if (!focusField || !entry()) return;
    void options();
    void templates();
    const field = focusField;
    requestAnimationFrame(() => {
      if (!active || focusField !== field) return;
      if (ADVANCED.has(field)) (form?.querySelector("details.project-advanced") as HTMLDetailsElement | null)?.setAttribute("open", "");
      const el = form?.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`#project-edit-${CSS.escape(field)}`);
      if (!el || el.disabled) return;
      focusField = undefined;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "nearest" });
    });
  });
  const cancel = () => {
    const e = entry();
    if (saving() || (e && isDirty(e.value) && !confirm("Discard your unsaved project changes?"))) return;
    drafts.discard(key());
    props.onCancel();
  };
  // A save refused because the file changed since it was read (409 stale_base): offer the latest version.
  const [stale, setStale] = createSignal(false);
  const reloadLatest = async () => {
    if (saving() || (entry() && isDirty(entry()!.value) && !confirm("Load the latest version? Your unsaved changes here are lost."))) return;
    drafts.discard(key());
    setStale(false);
    await reload();
  };
  const save = async (e: Event) => {
    e.preventDefault();
    const d = entry();
    if (!d || d.saving) return;
    const bad = form?.querySelector<HTMLInputElement | HTMLTextAreaElement>(":invalid");
    if (bad) return bad.reportValidity();
    const changes = projectChanges(d.value);
    if (!Object.keys(changes).length) { drafts.discard(key()); return props.onCancel(); }
    const ticket = drafts.beginSave(key());
    if (!ticket) return;
    setStale(false);
    try {
      await api("projects.edit", { slug: props.slug }, { ...changes, base_rev: `r${d.value.rev}` });
      if (drafts.finishSave(ticket)) props.onSaved();
    } catch (err) {
      if (drafts.finishSave(ticket, projectProblem(err)) && active) {
        setStale(err instanceof ApiError && err.problem["code"] === "stale_base");
        requestAnimationFrame(() => error?.focus());
      }
    }
  };
  const base = () => entry()?.value.base;
  // Whether this save makes a lead in the installation's leads channel, as the server checks it: a lead, no declared
  // lead channel, and the lead or lead channel changed. A goal-only edit never needs a channel chosen.
  const channelNeeded = () => {
    const f = v(), b = base();
    if (!f || !b || !f.lead.trim() || f.lead_channel.trim()) return false;
    return (["lead", "lead_channel"] as const).some((k) => f[k].trim() !== b[k].trim());
  };
  // An instance (ADR 0009) keeps what it took from its kind: those fields are shown, never changed.
  const locked = () => props.instance;
  const templateList = () => templates()?.templates ?? [];
  const keepTemplate = () => (base()?.lead_template && !templateList().some((t: any) => t.name === base()!.lead_template) ? base()!.lead_template : "");
  // The empty choice is always offered, so an explicit template (even a missing one) can be cleared back to the default.
  const defaultLabel = () => {
    const d = templateList().find((t: any) => t.name === "default");
    return d ? `${d.title} (the default)` : templates() ? "Default (missing)" : "Default";
  };
  const parents = () => props.projects.filter((p) => p.slug !== props.slug);
  const keepParent = () => (base()?.parent && !parents().some((p) => p.slug === base()!.parent) ? base()!.parent : "");
  return (
    <form id="project-edit" ref={form} class="card project-create" noValidate aria-label={`Edit project: ${props.title}`} aria-busy={saving() || !entry()} onSubmit={save}
      onKeyDown={(e) => { if (e.key === "Escape" && !saving()) { e.preventDefault(); if (!closeDisclosure(e.target, form)) cancel(); } }}>
      <h2 class="section-heading">Edit project</h2>
      <p class="muted small">{locked() ? "Change what the project is for. Its lead and run settings are its kind's." : "Change what the project is for, who leads it, and where its lead talks."}</p>
      <Show when={entry()} fallback={<p class="muted" role="status">{source.error ? projectProblem(source.error) : "Opening project…"}</p>}>
        <fieldset class="workflow-fields" disabled={saving()}>
          <label>Project name (required)<input id="project-edit-title" required value={v()!.title} onInput={(e) => set({ title: e.currentTarget.value })} /></label>
          <label>Goal (required)<textarea id="project-edit-goal" required rows={5} value={v()!.goal} onInput={(e) => set({ goal: e.currentTarget.value })} /></label>
          <p class="muted small" id="project-edit-owner">Owner: {props.owner ? `@${props.owner}` : "none"}. The owner is changed with Transfer owner, in the project's Options.</p>
          <Show when={locked()}><p class="small project-warn" role="note">Started from {props.kindOf ? `the kind ${props.kindOf}` : "a kind"}: its lead, template, lead channel, parent and lead settings are the kind's and cannot change here. To change them, conclude it and start a new one.</p></Show>
          <fieldset class="workflow-fields" disabled={locked()}>
          <label>Lead template<select id="project-edit-lead_template" disabled={!templates()} value={v()!.lead_template} onChange={(e) => set({ lead_template: e.currentTarget.value })}>
            <option value="" selected={!v()!.lead_template}>{defaultLabel()}</option>
            <Show when={keepTemplate()}><option value={keepTemplate()} selected={v()!.lead_template === keepTemplate()}>{keepTemplate()} (missing: choose another)</option></Show>
            <For each={templateList()}>{(t: any) => <option value={t.name} selected={v()!.lead_template === t.name}>{t.title}</option>}</For>
          </select></label>
          <LeadPickers id="project-edit" options={options()} error={optionsRes.error} disabled={saving()} channel={v()!.lead_channel} lead={v()!.lead} allowNoLead
            current={{ channel: base()!.lead_channel, lead: base()!.lead }} channelNeeded={channelNeeded()} onChannel={(c) => set({ lead_channel: c })} onLead={(l) => set({ lead: l })} />
          <Show when={source.latest && severalParents(source.latest.text)} fallback={
            <label>Part of<select id="project-edit-parent" value={v()!.parent} onChange={(e) => set({ parent: e.currentTarget.value })}>
              <option value="">No parent project</option>
              <Show when={keepParent()}><option value={keepParent()} selected={v()!.parent === keepParent()}>{keepParent()} (current)</option></Show>
              <For each={parents()}>{(p) => <option value={p.slug} selected={v()!.parent === p.slug}>{p.title} · {p.slug}</option>}</For>
            </select></label>
          }>{(ps) => <p class="muted small" id="project-edit-parent">Part of {ps().join(", ")}. Several parents are changed from the CLI: <code>mue project-edit {props.slug} --parent &lt;slug&gt; --parent &lt;slug&gt;</code>.</p>}</Show>
          <details class="project-advanced" open={[...ADVANCED].some((k) => !!base()![k as keyof ProjectFields])}>
            <summary>Lead settings</summary>
            <label>Extra instructions for the lead<textarea id="project-edit-lead_prompt" rows={4} value={v()!.lead_prompt} placeholder="Added to the lead template's standing prompt." onInput={(e) => set({ lead_prompt: e.currentTarget.value })} /></label>
            <label>Model<input id="project-edit-lead_model" value={v()!.lead_model} placeholder="The template's" onInput={(e) => set({ lead_model: e.currentTarget.value })} /></label>
            <label>Effort<input id="project-edit-lead_effort" value={v()!.lead_effort} placeholder="The template's" onInput={(e) => set({ lead_effort: e.currentTarget.value })} /></label>
            <label>Whole run, in place of both<input id="project-edit-lead_run" value={v()!.lead_run} pattern={RUN_KEY} title="[adapter/]provider:model[:effort]" placeholder="The template's, or the lead channel's" aria-describedby="project-edit-run-help" onInput={(e) => set({ lead_run: e.currentTarget.value })} /></label>
            <p id="project-edit-run-help" class="muted small">Another provider's model, as provider:model or provider:model:effort. The lead's own wrapper must offer it.</p>
            <label>Workspace of that run<input id="project-edit-lead_workspace" value={v()!.lead_workspace} disabled={!v()!.lead_run.trim()} placeholder="The lead channel's" onInput={(e) => set({ lead_workspace: e.currentTarget.value })} /></label>
            <label>Feed digest at most every<input id="project-edit-feed_every" value={v()!.feed_every} placeholder="5m" aria-describedby="project-edit-feed-help" onInput={(e) => set({ feed_every: e.currentTarget.value })} /></label>
            <p id="project-edit-feed-help" class="muted small">How often the lead gets a digest of its project's threads, such as 5m, 1h or 1d; at least 1m.</p>
          </details>
          </fieldset>
        </fieldset>
        <Show when={options()?.withheld}>{(w) => <p class="small project-warn" role="note">{w().own_agent_of ? `This project is led by @${w().own_agent_of}'s own agent: your change reaches it only once @${w().own_agent_of} or an administrator saves this project.` : `Your change will not reach the lead until someone who may post in ${w().channel ? `#${w().channel}` : "its lead channel"} saves this project.`}</p>}</Show>
        <Show when={entry()!.error}><div ref={error} class="error" role="alert" tabIndex={-1}>{entry()!.error} <Show when={stale()}><button type="button" class="btn ghost small" onClick={() => void reloadLatest()}>Load the latest version</button></Show></div></Show>
        <div class="actions"><button class="btn primary" disabled={saving()}>{saving() ? "Saving…" : "Save"}</button><button type="button" class="btn ghost" disabled={saving()} onClick={cancel}>Cancel</button></div>
      </Show>
    </form>
  );
}
