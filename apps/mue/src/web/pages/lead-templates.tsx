import { createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { api, ApiError, changes, problemText } from "../api.ts";
import { kept } from "../resource.ts";
import type { LeaveEntry } from "../edit-drafts.ts";
import { protectDraft } from "../unsaved.ts";
import { parseRunKey, RUN_KEY, runFieldsKey } from "../../domain/run-key.ts";
import { removeConsequence, rowActions, type LeadTemplateRow } from "../lead-template-rows.ts";

export type { LeadTemplateRow };

/**
 * Lead templates and the installation's leads channel, for admins (ADR 0009): every action here is one applied
 * configuration change, the same as `mue lead-template-new|edit|remove` and `mue leads-channel`. Nothing here names a
 * file: members who may not manage them are told who can, by role.
 */
/** A concurrent configuration change is worth a retry, not a wall of text. */
function saveError(e: unknown): string {
  if (e instanceof ApiError && ["draft_conflict", "config_moved", "draft_changed"].includes(e.problem["code"])) return "Someone changed the configuration at the same time. Save again.";
  return problemText(e);
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The panel is on screen while `?manage=leads` is set and no plan editor is open: a navigation changing either disposes it. */
const leavesPanel: LeaveEntry["leaves"] = (to, from) => to.pathname !== from.pathname || to.searchParams.get("manage") !== from.searchParams.get("manage")
  || (to.searchParams.get("edit") === "plan") !== (from.searchParams.get("edit") === "plan");

/**
 * Add a lead template, or edit one (its name then stays). `onDone` gets the template's name once it is saved. `leaves`:
 * which navigations dispose the form (by default a change of page). `onDirty` follows whether it holds unsaved text, so
 * whoever can close it otherwise asks first.
 */
export function LeadTemplateForm(props: { template?: LeadTemplateRow | undefined; onDone: (name: string) => void; onCancel: () => void; id?: string; leaves?: LeaveEntry["leaves"]; onDirty?: (dirty: boolean) => void }) {
  const t = props.template;
  const init = { name: t?.name ?? "", title: t?.title ?? "", description: t?.description ?? "", model: t?.model ?? "", effort: t?.effort ?? "", run: t?.run ? runFieldsKey(t.run) : "", workspace: t?.run?.workspace ?? "", prompt: t?.prompt ?? "" };
  const [v, setV] = createSignal({ ...init });
  const [saving, setSaving] = createSignal(false);
  const [err, setErr] = createSignal("");
  const set = (k: keyof typeof init) => (e: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) => setV({ ...v(), [k]: e.currentTarget.value });
  const dirty = () => (Object.keys(init) as (keyof typeof init)[]).some((k) => v()[k] !== init[k]);
  protectDraft(() => dirty() && !saving(), props.leaves ?? ((to, from) => to.pathname !== from.pathname));
  createEffect(() => props.onDirty?.(dirty() && !saving()));
  onCleanup(() => props.onDirty?.(false));
  const cancel = () => {
    if (saving() || (dirty() && !confirm("Discard your unsaved lead template?"))) return;
    props.onCancel();
  };
  const save = async (e: Event) => {
    e.preventDefault();
    if (saving()) return;
    const x = v();
    if (!x.name.trim() || !x.title.trim() || !x.description.trim() || !x.prompt.trim()) return setErr("Enter a name, a title, a description and the standing prompt.");
    if (!NAME.test(x.name)) return setErr("The name is lowercase letters, numbers and hyphens.");
    const parsed = parseRunKey(x.run);
    if (x.run.trim() && !parsed) return setErr("The whole run is provider:model or provider:model:effort.");
    const run = parsed && { ...parsed, ...(x.workspace.trim() ? { workspace: x.workspace.trim() } : {}) };
    setErr("");
    // An edit sends only what changed here, so a field another admin changed meanwhile is not reverted; an emptied run
    // setting is sent as null (cleared). Nothing changed: nothing to send.
    const changed = t && {
      ...(x.title !== init.title ? { title: x.title } : {}), ...(x.description !== init.description ? { description: x.description } : {}),
      ...(x.prompt !== init.prompt ? { prompt: x.prompt } : {}),
      ...(x.model.trim() !== init.model ? { model: x.model.trim() || null } : {}), ...(x.effort.trim() !== init.effort ? { effort: x.effort.trim() || null } : {}),
      ...(x.run.trim() !== init.run || (run && x.workspace.trim() !== init.workspace) ? { run } : {}),
    };
    if (t && !Object.keys(changed!).length) return props.onDone(t.name);
    setSaving(true);
    try {
      const r = t
        ? await api("leads.template_edit", { name: t.name }, changed!)
        : await api("leads.template_create", {}, { name: x.name, title: x.title, description: x.description, prompt: x.prompt, ...(x.model.trim() ? { model: x.model.trim() } : {}), ...(x.effort.trim() ? { effort: x.effort.trim() } : {}), ...(run ? { run } : {}) });
      setSaving(false);
      props.onDone(r.name);
    } catch (e) {
      setSaving(false);
      setErr(e instanceof ApiError && e.problem["code"] === "template_exists" ? "A lead template with that name already exists. Choose another name." : saveError(e));
    }
  };
  return (
    <form id={props.id} class="card project-create lead-template-form" aria-busy={saving()} onSubmit={save} onKeyDown={(e) => { if (e.key === "Escape" && !saving()) { e.preventDefault(); cancel(); } }}>
      <h2 class="section-heading">{t?.builtin ? `Customise the built-in lead template “${t.title}”` : t ? `Edit lead template “${t.title}”` : "New lead template"}</h2>
      <p class="muted small">{t?.builtin
        ? "Saving makes this installation's own default lead template. Removing it later goes back to the built-in one."
        : "A lead template is how a project's lead starts: its role, what it watches and when it escalates. Projects pick one in “New project”."}</p>
      <label>Name (required)<input required readOnly={!!t || saving()} pattern="[a-z0-9](?:[a-z0-9]|-)*" aria-describedby="lead-template-name-help" ref={(el) => queueMicrotask(() => (t ? el.form?.querySelector<HTMLInputElement>("input[name=title]") : el)?.focus())} value={v().name} onInput={set("name")} /></label>
      <p id="lead-template-name-help" class="muted small">{t ? "The name stays: projects refer to it." : "Projects refer to it by this name. Lowercase letters, numbers and hyphens."}</p>
      <label>Title (required)<input name="title" required readOnly={saving()} placeholder="For example, Security lead" value={v().title} onInput={set("title")} /></label>
      <label>Description (required)<input required readOnly={saving()} placeholder="One line, shown in the gallery" value={v().description} onInput={set("description")} /></label>
      <div class="lead-template-run">
        <label>Model<input readOnly={saving()} placeholder="Wrapper default" value={v().model} onInput={set("model")} /></label>
        <label>Effort<input readOnly={saving()} placeholder="Wrapper default" value={v().effort} onInput={set("effort")} /></label>
      </div>
      <div class="lead-template-run">
        <label>Whole run, in place of both<input readOnly={saving()} pattern={RUN_KEY} placeholder="provider:model:effort" value={v().run} onInput={set("run")} /></label>
        <label>Workspace of that run<input readOnly={saving()} disabled={!v().run.trim()} placeholder="The lead channel's" value={v().workspace} onInput={set("workspace")} /></label>
      </div>
      <label>Standing prompt (required)<textarea required readOnly={saving()} rows={8} placeholder={"You lead this project. Unblock what is stuck; escalate design flaws to the parent lead."} value={v().prompt} onInput={set("prompt")} /></label>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <div class="actions"><button class="btn primary" disabled={saving()}>{saving() ? "Saving…" : t ? "Save template" : "Add template"}</button><button type="button" class="btn ghost" disabled={saving()} onClick={cancel}>Cancel</button></div>
    </form>
  );
}

/** The admins' panel: the installation's leads channel, and every lead template with Edit and Remove (the built-in default: Customise only). */
export function LeadTemplatesPanel(props: { onClose: () => void }) {
  const [res, { refetch }] = createResource(() => api("leads.templates"));
  const data = kept(res);
  const [chRes, { refetch: refetchChannels }] = createResource(() => api("channels.list"));
  const channels = kept(chRes);
  // A failed refetch shows as the resource's error; its rejection is not an unhandled one.
  const soft = (p: unknown) => { if (p instanceof Promise) p.catch(() => {}); };
  createEffect(on(changes, (c) => { if (c.n && c.config) { soft(refetch()); soft(refetchChannels()); } }, { defer: true }));
  const [editing, setEditing] = createSignal<LeadTemplateRow | "new" | null>(null);
  const [busy, setBusy] = createSignal("");
  const [err, setErr] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [leadsPick, setLeadsPick] = createSignal<string | null>(null);
  const ordinary = () => (channels() ?? []).filter((c: any) => !c.router);
  const currentLeads = () => data()?.leads ?? "";
  const picked = () => leadsPick() ?? currentLeads();
  // `fn` answers false when the admin changed their mind: nothing to report.
  const act = async (what: string, fn: () => Promise<unknown>, done: string) => {
    if (busy()) return;
    setErr(""); setNotice(""); setBusy(what);
    try {
      if ((await fn()) === false) return;
      setNotice(done);
      soft(refetch());
    } catch (e) {
      setErr(saveError(e));
    } finally {
      setBusy("");
    }
  };
  const saveLeads = () => act("leads", async () => {
    await api("leads.channel", {}, { channel: picked() || null });
    setLeadsPick(null);
  }, picked() ? `Lead threads now live in #${picked()}.` : "There is no installation leads channel now.");
  const remove = (t: LeadTemplateRow) => {
    const used = t.used_by.length ? `\n\n${removeConsequence(t, t.used_by)}` : "";
    if (!confirm(`Remove the lead template “${t.title}”?${used}`)) return;
    void act(`remove:${t.name}`, async () => {
      try {
        await api("leads.template_remove", { name: t.name }, { force: false });
      } catch (e) {
        if (!(e instanceof ApiError && e.problem["code"] === "template_in_use")) throw e;
        // Forced only for the projects just confirmed; one started meanwhile is named and asked about again.
        const projects = (e.problem["projects"] as string[]) ?? [];
        if (projects.some((p) => !t.used_by.includes(p)) && !confirm(`Projects now use “${t.title}”. ${removeConsequence(t, projects)} Remove it anyway?`)) return false;
        await api("leads.template_remove", { name: t.name }, { force: true });
      }
    }, `Removed the lead template “${t.title}”.`);
  };
  return (
    <section id="lead-templates" class="card lead-templates-panel" aria-labelledby="lead-templates-heading">
      <div class="lead-templates-head">
        <h2 id="lead-templates-heading" class="section-heading">Lead templates</h2>
        <button type="button" class="btn ghost" onClick={props.onClose}>Close</button>
      </div>
      <Show when={data()} fallback={<p class="muted" role="status">{res.error ? problemText(res.error) : "Loading lead templates…"}</p>}>
        <div class="leads-channel">
          <label>Installation leads channel<select disabled={!!busy() || !channels()} value={picked()} onChange={(e) => setLeadsPick(e.currentTarget.value)}>
            <option value="">None</option>
            <Show when={currentLeads() && !ordinary().some((c: any) => c.path === currentLeads())}><option value={currentLeads()}>#{currentLeads()}</option></Show>
            <For each={ordinary()}>{(c: any) => <option value={c.path} selected={picked() === c.path}>#{c.path}{c.title && c.title !== c.path ? ` · ${c.title}` : ""}</option>}</For>
          </select></label>
          <button type="button" class="btn ghost" disabled={!!busy() || picked() === currentLeads()} onClick={() => void saveLeads()}>{busy() === "leads" ? "Saving…" : "Save leads channel"}</button>
        </div>
        <p class="muted small">Lead threads of projects without their own lead channel live here. Changing it moves them; with none, a new project must choose a lead channel.</p>
        <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
        <Show when={notice()}><div class="ok" role="status">{notice()}</div></Show>
        <Show when={editing()} keyed fallback={
          <>
            <Show when={data()!.templates.length} fallback={<p class="muted">There are no lead templates yet. Projects start from one.</p>}><div class="list lead-template-list">
              <For each={data()!.templates as LeadTemplateRow[]}>{(t) => (
                <div class="row lead-template-row" data-template={t.name}>
                  <span class="project-row-main">
                    <span class="project-row-title"><span class="strong">{t.title}</span><span class="muted small">{t.name}</span></span>
                    <span class="project-row-goal">{t.description}</span>
                    <span class="project-row-meta muted small">
                      <Show when={t.run || t.model || t.effort}><span>Runs {t.run ? [runFieldsKey(t.run), t.run.workspace].filter(Boolean).join(" in ") : [t.model, t.effort].filter(Boolean).join(" · ")}</span></Show>
                      <span>{t.used_by.length ? `Used by ${t.used_by.join(", ")}` : "Not used by any project"}</span>
                    </span>
                  </span>
                  <span class="actions">
                    <button type="button" class="btn ghost" disabled={!!busy()} onClick={() => { setErr(""); setNotice(""); setEditing(t); }}>{rowActions(t).edit}</button>
                    <Show when={rowActions(t).remove}><button type="button" class="btn ghost danger" disabled={!!busy()} onClick={() => remove(t)}>{busy() === `remove:${t.name}` ? "Removing…" : "Remove"}</button></Show>
                  </span>
                </div>
              )}</For>
            </div></Show>
            <div class="actions"><button type="button" class="btn primary" disabled={!!busy()} onClick={() => { setErr(""); setNotice(""); setEditing("new"); }}>New template</button></div>
          </>
        }>{(e) => (
          <LeadTemplateForm template={e === "new" ? undefined : e} leaves={leavesPanel}
            onCancel={() => setEditing(null)}
            onDone={(name) => { setEditing(null); setNotice(e === "new" ? `Added the lead template “${name}”.` : `Saved the lead template “${name}”.`); soft(refetch()); }} />
        )}</Show>
      </Show>
    </section>
  );
}
