// Document tags as facets (the Docs library and `mue docs --tag`). A tag written `group:value` (`maturity:draft`,
// `project:spring-launch`) is a value of its group; a tag with no colon is a plain tag, and plain tags make one more
// group, "Tags", always last. Tags stay plain strings in a document's `tags:`.
//
// A filter is a list of tags. A document passes when, in every group with a filter, it has one of the chosen values:
// AND across groups, OR within one. `<group>:` picks the documents with no value in the group ("Not set") and
// `untagged` the documents with no plain tag.
//
// Order: groups and values A–Z, unless the configuration declares them (`docs: tags:` in taxonomy/tags.yaml): declared
// groups come first in their declared order, each with its declared values first; the rest follow A–Z. Tags is last,
// and Not set is last in each group.

export const PLAIN = "";
export const UNTAGGED = "untagged";
const FACET = /^([a-z0-9][a-z0-9-]*):(.*)$/;

/** A group the configuration declares: its label (default: the group capitalised) and its values' order. */
export interface TagGroupDecl { group: string; label?: string; values?: string[] }

export function facetOf(tag: string): { group: string; value: string } | null {
  const m = FACET.exec(tag);
  return m ? { group: m[1]!, value: m[2]! } : null;
}
export const groupOf = (tag: string): string => (tag === UNTAGGED ? PLAIN : facetOf(tag)?.group ?? PLAIN);
export const unsetOf = (group: string): string => (group === PLAIN ? UNTAGGED : `${group}:`);
export const isUnset = (tag: string): boolean => tag === UNTAGGED || facetOf(tag)?.value === "";

export function groupLabel(group: string, decls: readonly TagGroupDecl[] = []): string {
  if (group === PLAIN) return "Tags";
  const label = decls.find((d) => d.group === group)?.label;
  return label ?? group[0]!.toUpperCase() + group.slice(1).replace(/-/g, " ");
}
export const valueLabel = (tag: string): string => (isUnset(tag) ? "Not set" : facetOf(tag)?.value ?? tag);

/** Sorts groups in the rail's order: declared, then A–Z, then Tags. */
export function compareGroups(decls: readonly TagGroupDecl[]) {
  const at = (g: string) => { const i = decls.findIndex((d) => d.group === g); return i < 0 ? Infinity : i; };
  return (a: string, b: string) => Number(a === PLAIN) - Number(b === PLAIN) || at(a) - at(b) || a.localeCompare(b);
}

/** Sorts one group's values: declared, then A–Z, then Not set. */
export function compareValues(group: string, decls: readonly TagGroupDecl[]) {
  const declared = decls.find((d) => d.group === group)?.values ?? [];
  const at = (t: string) => { const i = declared.indexOf(facetOf(t)?.value ?? t); return i < 0 ? Infinity : i; };
  return (a: string, b: string) => Number(isUnset(a)) - Number(isUnset(b)) || at(a) - at(b) || valueLabel(a).localeCompare(valueLabel(b));
}

export type Selection = Map<string, string[]>;

/** The chosen values by group, groups in the rail's order. */
export function selection(filters: readonly string[], decls: readonly TagGroupDecl[] = []): Selection {
  const by = new Map<string, string[]>();
  for (const t of new Set(filters)) if (t) by.set(groupOf(t), [...(by.get(groupOf(t)) ?? []), t]);
  const order = compareGroups(decls);
  return new Map([...by].sort(([a], [b]) => order(a, b)));
}

const inGroup = (tags: readonly string[], group: string) => tags.filter((t) => groupOf(t) === group);
const passesGroup = (tags: readonly string[], group: string, values: readonly string[]) =>
  values.some((v) => (isUnset(v) ? !inGroup(tags, group).length : tags.includes(v)));

/** Whether tags pass every group's filter (`except`: leave that group's out, for its own counts). */
export function passes(tags: readonly string[], sel: Selection, except?: string): boolean {
  return [...sel].every(([g, values]) => g === except || passesGroup(tags, g, values));
}

export interface FacetValue { tag: string; label: string; count: number; on: boolean; unset?: true }
export interface FacetGroup { group: string; label: string; values: FacetValue[] }

/**
 * The rail: every group the documents use (and any chosen value nobody uses any more), each value with its live count.
 * `all` is every document (it decides which groups and values exist), `base` the ones the counts count (all of them,
 * or a search's hits). A value's count is how many of `base` it would show given the other groups' filters, so
 * choosing a value never changes its own group's numbers.
 */
export function facetGroups(all: readonly { tags: readonly string[] }[], base: readonly { tags: readonly string[] }[], sel: Selection, decls: readonly TagGroupDecl[] = []): FacetGroup[] {
  const groups = new Map<string, Set<string>>();
  const add = (t: string) => { const g = groupOf(t); groups.set(g, (groups.get(g) ?? new Set()).add(t)); };
  for (const d of all) for (const t of d.tags) add(t);
  for (const values of sel.values()) for (const v of values) if (!isUnset(v)) add(v);
  return [...groups.keys()].sort(compareGroups(decls)).map((g) => {
    const pool = base.filter((d) => passes(d.tags, sel, g));
    const chosen = sel.get(g) ?? [];
    const values: FacetValue[] = [...groups.get(g)!].sort(compareValues(g, decls))
      .map((t) => ({ tag: t, label: valueLabel(t), count: pool.filter((d) => d.tags.includes(t)).length, on: chosen.includes(t) }));
    const unset = unsetOf(g);
    if (all.some((d) => !inGroup(d.tags, g).length) || chosen.includes(unset)) {
      values.push({ tag: unset, label: "Not set", count: pool.filter((d) => !inGroup(d.tags, g).length).length, on: chosen.includes(unset), unset: true });
    }
    return { group: g, label: groupLabel(g, decls), values };
  });
}
