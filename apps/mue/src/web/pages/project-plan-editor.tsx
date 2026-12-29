import { A } from "@solidjs/router";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { api, ApiError, problemText } from "../api.ts";
import { isDirty, planKey, type PlanDraft } from "../edit-drafts.ts";
import { planDraft, serializePlan, type PlanTask } from "../project-plan.ts";
import { closeDisclosure } from "./common.tsx";
import { drafts } from "../unsaved.ts";

/**
 * The plan editor. Its draft lives in the store under `plan:<slug>` with the `docs.read` source it was opened from:
 * a remount rebuilds the editor from that source (never a fresher one) and saves with its revision as the base, so
 * the server's merge handles concurrent changes. It fetches the plan only when there is no draft. The page mounts it
 * exactly while the URL says `?edit=plan`; the page's guard decides when a navigation leaves the draft.
 */
export default function ProjectPlanEditor(props: { slug: string; title: string; canEdit: boolean; statuses: Record<string, string>; claimFocus: () => boolean; onCancel: () => void; onSaved: (merged: boolean) => void }) {
  let form: HTMLFormElement | undefined;
  let addButton: HTMLButtonElement | undefined;
  let error: HTMLDivElement | undefined;
  let active = true;
  onCleanup(() => { active = false; });
  const key = () => planKey(props.slug);
  const entry = () => drafts.get<PlanDraft>(key());
  const tasks = (): PlanTask[] => entry()?.value.tasks ?? [];
  const removed = () => entry()?.value.removed ?? [];
  const setTasks = (list: PlanTask[], removedList = removed()) => drafts.update<PlanDraft>(key(), { tasks: list, removed: removedList });
  const saving = () => !!entry()?.saving;
  const [expanded, setExpanded] = createSignal<string>();
  const [loadError, setLoadError] = createSignal<unknown>();
  const [notice, setNotice] = createSignal("");
  const focusTask = (key?: string, summary = false) => {
    setExpanded(summary ? undefined : key);
    requestAnimationFrame(() => {
      const target = key ? form?.querySelector<HTMLElement>(`[data-task-key="${CSS.escape(key)}"] ${summary ? ".plan-task-summary" : ".plan-task-name"}`) : addButton;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    });
  };
  // Seeded from the server only when no draft exists; only your own Edit plan click focuses it.
  createEffect(on(() => props.slug, async (slug) => {
    const focus = props.claimFocus();
    if (drafts.get(planKey(slug))) return;
    setLoadError(undefined);
    try {
      const source = await api("docs.read", {}, undefined, { path: `projects/${slug}/tasks.yaml` });
      if (!active || slug !== props.slug || drafts.get(planKey(slug))) return;
      const draft = planDraft({ path: source.path, rev: source.rev, text: source.text });
      drafts.open(planKey(slug), draft);
      if (focus) focusTask(draft.tasks[0]?.key, true);
    } catch (e) {
      if (active) setLoadError(e);
    }
  }));
  createEffect(() => {
    if (!loadError()) return;
    const frame = requestAnimationFrame(() => error?.focus());
    onCleanup(() => cancelAnimationFrame(frame));
  });
  const dirty = () => !!entry() && isDirty(entry()!.value);
  const cancel = () => {
    if (saving() || (dirty() && !confirm("Discard your unsaved project plan changes?"))) return;
    drafts.discard(key());
    props.onCancel();
  };
  const keys = createMemo(() => tasks().map((t) => t.key));
  const update = (key: string, patch: Partial<PlanTask>) => setTasks(tasks().map((t) => t.key === key ? { ...t, ...patch } : t));
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (tasks().find((t) => t.key === from)?.after ?? []).some((key) => reaches(key, to, seen));
  };
  const add = () => {
    const key = `task-${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
    setTasks([...tasks(), { key, title: "", notes: "", after: [] }]);
    setNotice(`Added task ${tasks().length}.`);
    focusTask(key);
  };
  const move = (key: string, delta: number) => {
    const list = [...tasks()], from = list.findIndex((t) => t.key === key), to = from + delta;
    if (to < 0 || to >= list.length) return;
    [list[from], list[to]] = [list[to]!, list[from]!];
    setTasks(list);
    setNotice(`Moved ${list[to]!.title || "task"} to position ${to + 1}.`);
    requestAnimationFrame(() => {
      const target = form?.querySelector<HTMLButtonElement>(`[data-task-key="${CSS.escape(key)}"] button[aria-label^="Move ${delta < 0 ? "up" : "down"}:"]`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    });
  };
  const remove = (key: string) => {
    const list = tasks(), index = list.findIndex((t) => t.key === key);
    setTasks(list.filter((t) => t.key !== key), [...removed(), { task: list[index]!, index }]);
    setNotice(`${list[index]!.title || "Task"} removed from this draft.`);
    focusTask(tasks()[Math.min(index, tasks().length - 1)]?.key);
  };
  const undo = (entry: { task: PlanTask; index: number }) => {
    const list = [...tasks()];
    list.splice(Math.min(entry.index, list.length), 0, entry.task);
    setTasks(list, removed().filter((e) => e !== entry));
    setNotice(`${entry.task.title || "Task"} restored.`);
    focusTask(entry.task.key);
  };
  const save = async (e: Event) => {
    e.preventDefault();
    const draft = entry();
    if (!draft || draft.saving || !props.canEdit) return;
    const invalid = form?.querySelector<HTMLInputElement>("input:invalid");
    if (invalid) {
      setExpanded(invalid.closest<HTMLElement>(".plan-task")?.dataset["taskKey"]);
      requestAnimationFrame(() => invalid.reportValidity());
      return;
    }
    const { source } = draft.value;
    const text = serializePlan(draft.value);
    const ticket = drafts.beginSave(key());
    if (!ticket) return;
    try {
      const result = await api("docs.write", {}, { path: source.path, base_rev: `r${source.rev}`, text, message: `Update plan: ${props.title}` });
      // Cleared first, then the page closes the editor: only for the draft this save was sent for.
      if (drafts.finishSave(ticket)) props.onSaved(!!result.merged);
    } catch (e) {
      const failed = drafts.finishSave(ticket, e instanceof ApiError && e.problem["code"] === "stale_base" ? "The saved plan changed while you were editing. Your draft is still here. Cancel and reopen the plan to load the latest version before reapplying your edits." : problemText(e));
      if (failed && active) requestAnimationFrame(() => error?.focus());
    }
  };
  return (
    <form id="project-plan-editor" ref={form} class="card plan-editor" noValidate aria-label={`Edit plan: ${props.title}`} aria-busy={saving() || !entry()} onSubmit={save} onKeyDown={(e) => { if (e.key === "Escape" && !saving()) { e.preventDefault(); if (!closeDisclosure(e.target, form)) cancel(); } }}>
      <header class="page-head"><div><h2 class="section-heading flush">{props.title}</h2><p class="muted small">Open a task to edit its name, notes and dependencies. Existing conversations keep their progress.</p></div><div class="actions"><A class="btn ghost small" href={`/docs?path=${encodeURIComponent(`projects/${props.slug}/tasks.yaml`)}`} target="_blank" rel="noopener">{props.canEdit ? "Edit source" : "View source"}<span class="sr-only"> (opens a new tab)</span></A><button type="button" class="btn ghost small" disabled={saving()} onClick={cancel}>Cancel</button></div></header>
      <Show when={loadError() && !entry()}><div ref={error} class="error" role="alert" tabIndex={-1}>{problemText(loadError())}</div></Show>
      <Show when={!loadError() || entry()}>
        <Show when={entry()} fallback={<p class="muted">Opening plan…</p>}>
          <fieldset class="workflow-fields" disabled={saving() || !props.canEdit}>
            <Show when={!props.canEdit}><p class="muted">Editing is restricted for this plan.</p></Show>
            <div class="muted small" role="status" aria-live="polite">{notice()}</div>
            <For each={keys()}>{(key, i) => {
              const task = () => tasks().find((t) => t.key === key)!;
              const dependents = () => tasks().filter((t) => t.after.includes(key));
              const prerequisites = () => task().after.map((k) => tasks().find((t) => t.key === k)?.title || "Untitled task").join(", ") || "No other tasks";
              const [dependenciesOpen, setDependenciesOpen] = createSignal(false);
              return <details class="plan-task" data-task-key={key} open={expanded() === key} onToggle={(e) => { if (e.currentTarget.open) setExpanded(key); else if (expanded() === key) setExpanded(undefined); }}>
                <summary class="plan-task-summary"><span class="muted small">Task {i() + 1} · {props.statuses[key] === "done" ? "Completed" : props.statuses[key] === "doing" ? "Started" : props.statuses[key] === "dropped" ? "Removed" : props.statuses[key] ? "Planned" : "New task"}</span><span class="strong plan-task-title">{task().title.trim() || "Untitled task"}</span><span class="muted small plan-task-title">Starts after: {prerequisites()}</span></summary>
                <fieldset class="workflow-fields plan-task-fields"><legend class="sr-only">Task {i() + 1} details</legend>
                  <label>Task {i() + 1} name (required)<input class="plan-task-name" required pattern={".*\\S.*"} title="Enter a task name" value={task().title} onInput={(e) => update(key, { title: e.currentTarget.value })} /></label>
                  <label>Notes<textarea rows={2} aria-label={`Notes for task ${i() + 1}: ${task().title || "Untitled task"}`} value={task().notes} onInput={(e) => update(key, { notes: e.currentTarget.value })} /></label>
                  <details class="plan-dependencies" onToggle={(e) => setDependenciesOpen(e.currentTarget.open)}><summary>Starts after: {prerequisites()}</summary>
                    <Show when={dependenciesOpen()}><p class="muted small">All selected tasks must finish first. Tasks that already depend on this one cannot be selected.</p><For each={keys().filter((k) => k !== key)}>{(candidate) => {
                      const other = () => tasks().find((t) => t.key === candidate)!;
                      const position = () => keys().indexOf(candidate) + 1;
                      return <label class="check"><input type="checkbox" checked={task().after.includes(candidate)} disabled={!task().after.includes(candidate) && reaches(candidate, key)} aria-label={`After task ${position()}: ${other().title || "Untitled task"}, for task ${i() + 1}`} onChange={(e) => update(key, { after: e.currentTarget.checked ? [...task().after, candidate] : task().after.filter((k) => k !== candidate) })} />After task {position()}: {other().title || "Untitled task"}</label>;
                    }}</For></Show>
                  </details>
                  <p class="muted small">Order picks the next available task. Dependencies must finish first.</p>
                  <div class="actions"><button type="button" class="btn ghost small" aria-disabled={i() === 0} aria-label={`Move up: task ${i() + 1}`} onClick={() => move(key, -1)}>Move up</button><button type="button" class="btn ghost small" aria-disabled={i() === tasks().length - 1} aria-label={`Move down: task ${i() + 1}`} onClick={() => move(key, 1)}>Move down</button><button type="button" class="btn ghost small danger" disabled={!!dependents().length} aria-label={`Remove task ${i() + 1}: ${task().title || "Untitled task"}`} onClick={() => remove(key)}>Remove</button></div>
                  <Show when={dependents().length}><p class="muted small">Needed by {dependents().map((t) => t.title || "Untitled task").join(", ")}. Clear those dependencies before removing this task.</p></Show>
                </fieldset>
              </details>;
            }}</For>
            <Show when={!tasks().length}><p class="muted">This plan has no tasks. Add one to get started.</p></Show>
            <button ref={addButton} type="button" class="btn" onClick={add}>Add task</button>
            <For each={removed()}>{(entry, i) => <p class="muted small">Removed {entry.task.title || "untitled task"} from this draft. <button type="button" class="btn ghost small" aria-label={`Undo removal ${i() + 1}: ${entry.task.title || "untitled task"}`} onClick={() => undo(entry)}>Undo removal {i() + 1}</button></p>}</For>
            <Show when={removed().length}><p class="muted small">Removing a task leaves its existing conversation available.</p></Show>
          </fieldset>
        </Show>
      </Show>
      <Show when={entry()?.error}><div ref={error} class="error" role="alert" tabIndex={-1}>{entry()!.error}</div></Show>
      <div class="actions"><button class="btn primary" disabled={saving() || !props.canEdit || !dirty()}>{saving() ? "Saving…" : "Save plan"}</button><button type="button" class="btn ghost" disabled={saving()} onClick={cancel}>Cancel</button></div>
    </form>
  );
}
