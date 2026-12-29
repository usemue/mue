// Lead kinds and instances (ADR 0009), as pure rules. A kind is a project the server marks as one (`projects.kind`);
// an instance is a project started from it (`projects.kind_of`), fixed at creation. What an instance takes from its kind
// is compared with the stored row through `projectRow`, the one resolver the check and the sync share (I-7), never with
// the text of a file.
import type { Snapshot } from "./config.ts";
import { type LeadRun, readLeadRun, sameLeadRun } from "./runs.ts";

/** What an instance takes from its kind's project.yaml: the lead, where and how it runs. */
export const KIND_KEYS = ["lead", "lead_template", "lead_channel", "lead_prompt", "lead_model", "lead_effort", "lead_run", "feed_every"] as const;

export type KindKey = (typeof KIND_KEYS)[number];
/** The keys that choose what a lead runs. They count as one choice: see `instanceFields`. */
const RUN_KEYS: readonly KindKey[] = ["lead_model", "lead_effort", "lead_run"];
/** These keys, with every one of the run's when they name any of them: applying one alone would leave half a choice. */
export const withWholeRun = (keys: readonly KindKey[]): KindKey[] => [...new Set(keys.flatMap((k) => (RUN_KEYS.includes(k) ? RUN_KEYS : [k])))];

/** What a kind's `instances:` block may name (ADR 0009, I-5): any of `KIND_KEYS`. */
export type InstanceBlock = Partial<Record<Exclude<KindKey, "lead_run">, string>> & { lead_run?: unknown };

/** The project.yaml fields as they reach the row. `parent:` is one slug or a list (ADR 0025). */
export interface ProjectFileFields { lead?: string; lead_template?: string; lead_channel?: string; lead_prompt?: string; lead_model?: string; lead_effort?: string; /** A map (`LeadRunSpec`). */ lead_run?: unknown; feed_every?: string; parent?: string | string[]; /** A kind's own: what its instances take in place of its top-level keys. */ instances?: InstanceBlock }

/** The row fields a project.yaml projects to (lead, template, lead channel, prompt, model, effort, whole run, feed and parents). */
export interface ProjectRow {
  lead_id: string | null; lead_template: string | null; lead_channel: string | null; lead_prompt: string | null;
  lead_model: string | null; lead_effort: string | null; lead_run: LeadRun | null; feed_every: string | null; parent_slugs: string[];
}
export const ROW_FIELDS = ["lead_id", "lead_template", "lead_channel", "lead_prompt", "lead_model", "lead_effort", "lead_run", "feed_every", "parent_slugs"] as const;

/** A `parent:` as the ordered list it is stored as (ADR 0025): one slug is a list of one, none is empty. */
export const parentsOf = (parent: string | string[] | undefined): string[] => (parent === undefined ? [] : typeof parent === "string" ? [parent] : [...parent]);

/**
 * A declaration's fields exactly as the sync stores them (I-7): the lead by member ID (one that names no member is
 * none), the template `default` when a lead has none. `checkProject` and `syncProject` both call this, so a check that
 * says "unchanged" never lets the store change.
 */
export function projectRow(snap: Snapshot, decl: ProjectFileFields): ProjectRow {
  return {
    lead_id: decl.lead ? snap.byHandle.get(decl.lead.replace(/^@/, "")) ?? null : null,
    lead_template: decl.lead_template ?? (decl.lead ? "default" : null),
    lead_channel: decl.lead_channel ?? null,
    lead_prompt: decl.lead_prompt ?? null,
    lead_model: decl.lead_model ?? null,
    lead_effort: decl.lead_effort ?? null,
    lead_run: decl.lead_run === undefined ? null : readLeadRun(decl.lead_run, "lead_run"),
    feed_every: decl.feed_every ?? null,
    parent_slugs: parentsOf(decl.parent),
  };
}

/** The row fields that differ between two projections (`kind_field` names them). */
export function changedFields(stored: ProjectRow, next: ProjectRow): (typeof ROW_FIELDS)[number][] {
  return ROW_FIELDS.filter((k) => (k === "lead_run" ? !sameLeadRun(stored[k], next[k]) : JSON.stringify(stored[k] ?? null) !== JSON.stringify(next[k] ?? null)));
}

/** Whether a stored project starts instances now: a kind, not concluded, not retired. */
export function liveKind(row: { kind: boolean; concluded_at: Date | string | null; retired: boolean } | null | undefined): boolean {
  return !!row && row.kind && row.concluded_at === null && !row.retired;
}

/**
 * A kind's settings for its instances (ADR 0009, I-5): what its `instances:` block names, else its own top-level keys.
 * The model, the effort and the whole run are one choice, so a block that names any of them leaves the kind's own out.
 */
export function instanceFields(kind: ProjectFileFields): InstanceBlock {
  const block = kind.instances ?? {};
  const ownRun = RUN_KEYS.some((k) => block[k] !== undefined);
  const out: InstanceBlock = {};
  for (const k of KIND_KEYS) {
    const v = block[k] ?? (ownRun && RUN_KEYS.includes(k) ? undefined : kind[k]);
    if (k === "lead_run") { if (v !== undefined) out[k] = v; }
    else if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** The project.yaml fields an instance of `slug` is created with: its kind as parent and the kind's `instanceFields`. */
export const fromKind = (slug: string, kind: ProjectFileFields): ProjectFileFields => ({ parent: slug, ...instanceFields(kind) });

/** The row field a project.yaml key projects to. */
export const rowField = (k: KindKey): (typeof ROW_FIELDS)[number] => (k === "lead" ? "lead_id" : k);
