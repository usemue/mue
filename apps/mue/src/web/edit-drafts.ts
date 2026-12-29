// Unsaved edits that outlive the components showing them: a message edit, the plan editor and the New project
// form live in one in-memory store, keyed, owned by neither the row nor the editor. A remount nobody asked for (a
// refetch, a row leaving the message window, an error-boundary reset) reads the draft back; only a save, an explicit
// discard or a committed navigation that leaves it clears one. Memory only: a reload loses them, which the
// beforeunload prompt guards. Pure, so it is tested without a browser; `unsaved.ts` wraps it in a Solid signal.
import { parseRunKey, type RunFields } from "../domain/run-key.ts";
import type { PlanTask } from "./project-plan.ts";

export interface MessageDraft<Row = { id: string }> { kind: "msg"; original: string; text: string; row: Row }
export interface PlanDraft { kind: "plan"; source: { path: string; rev: number; text: string }; base: PlanTask[]; tasks: PlanTask[]; removed: { task: PlanTask; index: number }[] }
/** The New project form. `fromKind`: the kind it starts an instance of (ADR 0009), whose lead and settings it takes. */
export interface ProjectFormDraft { kind: "new-project"; template: string; defaultTemplate: string; name: string; key: string; keyEdited: boolean; goal: string; lead: string; leadChannel: string; owner: string; parent: string; fromKind: string }
/** The keys of project.yaml the Edit project form edits, each as text: empty is "not set". `lead_run` is its run key and
 *  `lead_workspace` its workspace (one map in the file). Not the owner: the server
 *  holds it, and Transfer owner moves it (ADR 0009). */
export const PROJECT_FIELDS = ["title", "goal", "lead", "lead_template", "lead_channel", "parent", "lead_prompt", "lead_model", "lead_effort", "lead_run", "lead_workspace", "feed_every"] as const;
export type ProjectFields = Record<(typeof PROJECT_FIELDS)[number], string>;
/** The Edit project form: the fields as read at revision `rev` (`base`) and as edited (`fields`). */
export interface ProjectEditDraft { kind: "edit-project"; slug: string; rev: number; base: ProjectFields; fields: ProjectFields }
export type DraftValue = MessageDraft<any> | PlanDraft | ProjectFormDraft | ProjectEditDraft;

/** One draft: `generation` is fresh each time the key is created, `version` counts its changes. */
export interface DraftEntry<T extends DraftValue = DraftValue> { key: string; generation: number; version: number; saving: boolean; error: string; value: T }
export interface SaveTicket { key: string; generation: number; version: number }

export const messageKey = (thread: string, message: string) => `msg:${thread}:${message}`;
export const planKey = (slug: string) => `plan:${slug}`;
export const NEW_PROJECT = "new-project";
export const projectEditKey = (slug: string) => `project:${slug}`;

export const emptyProjectForm = (defaultTemplate = "", fromKind = ""): ProjectFormDraft => ({ kind: "new-project", template: "", defaultTemplate, name: "", key: "", keyEdited: false, goal: "", lead: "", leadChannel: "", owner: "", parent: "", fromKind });

/** What an Edit project save sends (`PATCH /v1/projects/:slug`): each changed field, cleared ones as null. A lead's run
 *  and its workspace go as one `lead_run`; a run that cannot be read goes as typed, for the server to refuse. */
export function projectChanges(d: ProjectEditDraft): Partial<Record<Exclude<keyof ProjectFields, "lead_run" | "lead_workspace">, string | null>> & { lead_run?: (RunFields & { workspace?: string }) | string | null } {
  const changed = (k: keyof ProjectFields) => d.fields[k].trim() !== d.base[k].trim();
  const out: ReturnType<typeof projectChanges> = {};
  for (const k of PROJECT_FIELDS) if (k !== "lead_run" && k !== "lead_workspace" && changed(k)) out[k] = d.fields[k].trim() ? d.fields[k] : null;
  const run = d.fields.lead_run.trim(), workspace = d.fields.lead_workspace.trim();
  if (changed("lead_run") || (run && changed("lead_workspace"))) {
    const parsed = parseRunKey(run);
    out.lead_run = !run ? null : parsed ? { ...parsed, ...(workspace ? { workspace } : {}) } : run;
  }
  return out;
}

/** The New project form's effective template: the one picked, else the gallery's first. */
export const chosenTemplate = (f: ProjectFormDraft) => f.template || f.defaultTemplate;

/** Whether a draft differs from what it was opened on. */
export function isDirty(v: DraftValue): boolean {
  switch (v.kind) {
    case "msg": return v.text !== v.original;
    case "plan": return JSON.stringify(v.tasks) !== JSON.stringify(v.base);
    case "new-project": return !!(v.name || v.key || v.goal || v.lead || v.leadChannel || v.owner || v.parent) || chosenTemplate(v) !== v.defaultTemplate;
    case "edit-project": return Object.keys(projectChanges(v)).length > 0;
  }
}

export class DraftStore {
  #entries = new Map<string, DraftEntry>();
  #generation = 0;
  constructor(private changed: () => void = () => {}) {}

  get<T extends DraftValue>(key: string): DraftEntry<T> | undefined {
    return this.#entries.get(key) as DraftEntry<T> | undefined;
  }

  /** Entries whose key starts with one of the prefixes (every entry without one). */
  list(...prefixes: string[]): DraftEntry[] {
    return [...this.#entries.values()].filter((e) => !prefixes.length || prefixes.some((p) => e.key.startsWith(p)));
  }

  /** The draft under `key`, created from `value` (with a fresh generation) when there is none. */
  open<T extends DraftValue>(key: string, value: T): DraftEntry<T> {
    const existing = this.get<T>(key);
    if (existing) return existing;
    const entry: DraftEntry<T> = { key, generation: ++this.#generation, version: 0, saving: false, error: "", value };
    this.#put(entry);
    return entry;
  }

  /** Changes a draft's value. Refused while it saves: every editor is read-only then. */
  update<T extends DraftValue>(key: string, patch: Partial<T>): boolean {
    const e = this.get<T>(key);
    if (!e || e.saving) return false;
    this.#put({ ...e, version: e.version + 1, error: "", value: { ...e.value, ...patch } });
    return true;
  }

  /** Removes a draft; with a generation, only that one (a draft recreated under the key since is kept). */
  discard(key: string, generation?: number): boolean {
    const e = this.#entries.get(key);
    if (!e || (generation !== undefined && e.generation !== generation)) return false;
    this.#entries.delete(key);
    this.changed();
    return true;
  }

  /** Marks a draft as saving; the ticket names exactly the draft that was sent. */
  beginSave(key: string): SaveTicket | undefined {
    const e = this.#entries.get(key);
    if (!e || e.saving) return undefined;
    this.#put({ ...e, saving: true, error: "" });
    return { key, generation: e.generation, version: e.version };
  }

  /**
   * A save's completion. It acts only on the draft it was sent for (same generation and version): success clears
   * it, failure keeps its text with the error. A completion for a discarded or replaced draft changes nothing.
   * Returns whether it acted, so a caller closes or navigates only then.
   */
  finishSave(t: SaveTicket, error?: string): boolean {
    const e = this.#entries.get(t.key);
    if (!e || e.generation !== t.generation || e.version !== t.version) return false;
    if (error === undefined) {
      this.#entries.delete(t.key);
      this.changed();
    } else this.#put({ ...e, saving: false, error });
    return true;
  }

  anyDirty(): boolean {
    return [...this.#entries.values()].some((e) => isDirty(e.value));
  }

  #put(e: DraftEntry) {
    this.#entries.set(e.key, e);
    this.changed();
  }
}

/**
 * One draft as a navigation guard sees it. Entries without a key (a page's local draft) prompt but are not discarded.
 * `unloadOnly`: it holds the unload prompt while dirty but never prompts on a navigation (the Docs session flushes a
 * left document in the background). `onDiscard`: called once a navigation whose prompt it raised was confirmed and has
 * committed (the Docs session discards exactly that document's drafts); a cancelled prompt calls nothing. `detail`: what
 * the prompt names (the orphaned pages it would discard).
 */
export interface LeaveEntry { key?: string; generation?: number; dirty: boolean; leaves: (to: URL, from: URL, history: boolean) => boolean; unloadOnly?: boolean; onDiscard?: () => void; detail?: string }
export interface LeaveDecision { prompt: boolean; discard: { key: string; generation: number }[]; onDiscard: (() => void)[] }

/**
 * What a navigation does to the drafts on screen: prompt when a dirty one is left; if it goes ahead, every draft it
 * leaves, dirty or clean, is discarded (by key and generation) once the route commits, and the prompted entries'
 * `onDiscard` run. Cancelling discards nothing.
 */
export function decideLeave(entries: LeaveEntry[], to: URL, from: URL, history = false): LeaveDecision {
  const left = entries.filter((e) => !e.unloadOnly && e.leaves(to, from, history));
  const prompted = left.filter((e) => e.dirty);
  return {
    prompt: prompted.length > 0,
    discard: left.flatMap((e) => (e.key !== undefined && e.generation !== undefined ? [{ key: e.key, generation: e.generation }] : [])),
    onDiscard: prompted.flatMap((e) => (e.onDiscard ? [e.onDiscard] : [])),
  };
}

/** Applies the discards captured at decision time: a draft created since (a new generation) is never cleared. */
export function applyDiscards(store: DraftStore, pending: LeaveDecision["discard"], callbacks: LeaveDecision["onDiscard"] = []): void {
  for (const d of pending) store.discard(d.key, d.generation);
  for (const f of callbacks) f();
}
