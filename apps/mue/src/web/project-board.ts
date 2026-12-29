import { parse as parseYaml } from "yaml";
import { PROJECT_FIELDS, type ProjectFields } from "./edit-drafts.ts";
import { runFieldsKey, type RunFields } from "../domain/run-key.ts";

// The project page's view models (ADR 0009): the board of tagged threads, the lead picker, the list row and the
// short name a new project gets from its title. Pure, so they are tested without a browser.

export interface BoardThread { id: string; title: string; state: string; channel_path: string; updated_at: string; claim: { handle: string; status: string | null } | null }

const COLUMNS = [
  { key: "working", title: "Working", states: ["claimed"] },
  { key: "open", title: "Open", states: ["failed", "waiting", "ready", "blocked"] },
  { key: "done", title: "Done", states: ["settled", "cancelled", "migrated"] },
] as const;

/** Tagged threads in three columns: being worked, still open (failed first, as it needs someone), and finished.
 *  Each column keeps the server's order (most recently updated first); a state no column names counts as open. */
export function boardColumns<T extends BoardThread>(threads: T[]): { key: string; title: string; threads: T[] }[] {
  const column = (state: string) => COLUMNS.find((c) => (c.states as readonly string[]).includes(state))?.key ?? "open";
  const failedFirst = (t: T) => Number(t.state !== "failed");
  return COLUMNS.map((c) => ({ key: c.key, title: c.title, threads: threads.filter((t) => column(t.state) === c.key).sort((a, b) => failedFirst(a) - failedFirst(b)) }));
}

export type ProjectView = "lead" | "plan";

/** The view a project shows for a `?tab=`: the lead unless the URL asks for the plan, or the project has a plan and
 *  no lead thread to talk to. A project without a plan only has the lead view. An open plan editor (`?edit=plan`,
 *  the URL being its only source) holds the plan view, even once the plan is empty or a lead thread appears. */
export function projectView(tab: unknown, project: { hasPlan: boolean; leadThread: boolean }, o: { editing?: boolean } = {}): ProjectView {
  if (o.editing) return "plan";
  if (!project.hasPlan) return "lead";
  return tab === "plan" || (tab !== "lead" && !project.leadThread) ? "plan" : "lead";
}

/** Whether a navigation leaves a draft on the project page (a message edit, the plan editor): a change of page,
 *  project, resolved view or open editor (`?edit=`). A same-view query change, or ?tab= naming the view already
 *  shown, does not. */
export function leavesProjectView(to: URL, from: URL, view: (tab: string | undefined, editing: boolean) => ProjectView): boolean {
  const editing = (u: URL) => u.searchParams.get("edit") === "plan";
  return to.pathname !== from.pathname || to.searchParams.get("p") !== from.searchParams.get("p")
    || (to.searchParams.get("edit") ?? "") !== (from.searchParams.get("edit") ?? "")
    || view(to.searchParams.get("tab") ?? undefined, editing(to)) !== view(from.searchParams.get("tab") ?? undefined, editing(from));
}

/**
 * A /projects URL from the current query and a change. Switching project drops the view; any change drops `edit`
 * unless it sets it, so a project switch, a tab click or a new project never carries an open editor along. The Edit
 * project form (`edit=project`) may open at a `field`.
 */
export function projectHref(current: { p?: string | undefined; tab?: string | undefined }, change: { p?: string; tab?: string; edit?: "plan" | "project"; field?: string }): string {
  const p = change.p ?? current.p;
  const tab = change.tab ?? (change.p !== undefined && change.p !== current.p ? undefined : current.tab);
  const q = new URLSearchParams();
  if (p) q.set("p", p);
  if (p && tab) q.set("tab", tab);
  if (p && change.edit) q.set("edit", change.edit);
  if (p && change.edit === "project" && change.field) q.set("field", change.field);
  const s = q.toString();
  return s ? `/projects?${s}` : "/projects";
}

export interface MemberOption { handle: string; name: string; kind: string; suspended?: boolean }

/** Whom the lead picker offers, from `lead-options`: those the server would accept, not suspended, agents first. */
export function leadChoices<T extends MemberOption>(members: T[]): T[] {
  return members.filter((m) => !m.suspended).sort((a, b) => Number(b.kind === "agent") - Number(a.kind === "agent") || a.handle.localeCompare(b.handle));
}

/** The Edit project form's fields from project.yaml as written: each key as text, empty when unset or not text; a
 *  handle (the lead) without its leading `@`, free text verbatim. */
export function projectFields(text: string): ProjectFields {
  let v: unknown;
  try {
    v = parseYaml(text);
  } catch {
    v = {};
  }
  const map = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const run = map["lead_run"] as (RunFields & { workspace?: string }) | undefined;
  // A list of one parent is that parent (ADR 0025); the form shows several apart (`severalParents`).
  if (Array.isArray(map["parent"]) && map["parent"].length === 1) map["parent"] = map["parent"][0];
  Object.assign(map, { lead_run: run?.adapter && run.model ? runFieldsKey(run) : "", lead_workspace: run?.workspace });
  return Object.fromEntries(PROJECT_FIELDS.map((k) => [k, typeof map[k] !== "string" ? "" : k === "lead" ? (map[k] as string).replace(/^@/, "") : map[k]])) as ProjectFields;
}

/** A project.yaml's `parent:` when it names several (ADR 0025), which the form's one choice cannot show; else null. */
export function severalParents(text: string): string[] | null {
  try {
    const v = parseYaml(text) as { parent?: unknown } | null;
    return Array.isArray(v?.parent) && v.parent.length > 1 ? v.parent.map(String) : null;
  } catch {
    return null;
  }
}

/** A project's short name from its title: lower-case letters, digits and single dashes. */
export function projectSlug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** The first non-empty line of a goal, for the project list. */
export function goalSummary(goal: string | null | undefined): string {
  return goal?.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
}

/**
 * What the New project form offers this viewer: a goal alone makes a project, so the goal and Start show
 * whenever the viewer may create projects (`lead-options.edit`). Lead channels matter only once a lead is chosen:
 * `leads` says whether the viewer has any lead channel to choose (the installation's, or one where they may create a
 * lead), and `channelNeeded` whether the chosen lead needs one picked first (Start then asks for it). While the options
 * load, nothing is blocked.
 */
export function newProjectGate(o: { edit: boolean; leads: { allowed: boolean } | null; channels: unknown[] } | undefined, v: { lead: string }) {
  return { blocked: !!o && !o.edit, leads: !o || !!o.leads?.allowed || o.channels.length > 0, channelNeeded: !!v.lead && !!o && !o.leads?.allowed };
}
