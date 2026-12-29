// The filter rail Docs and Rolodex share: the groups of `group:value` tags with their live counts (doc-tags.ts), and
// the active filters as chips. Under 768 px the rail is a Filters sheet.
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { groupLabel, valueLabel, type FacetGroup, type Selection, type TagGroupDecl } from "../../domain/doc-tags.ts";
import { Icon } from "../icons.tsx";

/** The sheet's state: Escape closes it, and closing gives focus back to its button. */
export function createFilterSheet() {
  const [open, setOpen] = createSignal(false);
  let button: HTMLButtonElement | undefined;
  const close = () => { setOpen(false); button?.focus(); };
  createEffect(() => {
    if (!open()) return;
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };
    addEventListener("keydown", key);
    onCleanup(() => removeEventListener("keydown", key));
  });
  return { open, close, toggle: () => setOpen(!open()), button: (el: HTMLButtonElement) => { button = el; } };
}
type FilterSheet = ReturnType<typeof createFilterSheet>;

export function FiltersButton(props: { sheet: FilterSheet; count: number }) {
  return <button ref={props.sheet.button} class="btn filters-toggle" aria-expanded={props.sheet.open()} aria-controls="facet-rail" onClick={props.sheet.toggle}>Filters<Show when={props.count}><span class="tag-count">{props.count}</span></Show><Icon name="chevron" /></button>;
}

/** `everything` is the row that clears the filters, `show` what the sheet's button says it will show; `label` names a value (default: as it is written). */
export function FacetRail(props: {
  sheet: FilterSheet; name: string; navLabel: string; everything: string; total: number; groups: FacetGroup[]; filtering: boolean; show: string;
  onToggle: (tag: string) => void; onClear: () => void; label?: (tag: string) => string;
}) {
  return (
    <>
      <Show when={props.sheet.open()}><div class="rail-backdrop" aria-hidden="true" onClick={props.sheet.close} /></Show>
      <div class="tag-rail facet-rail" id="facet-rail">
        <div class="facet-sheet-head"><h2>{props.name}</h2><button class="btn ghost icon-btn rail-close" aria-label="Close filters" onClick={props.sheet.close}><Icon name="close" /></button></div>
        <nav class="facet-scroll" aria-label={props.navLabel}>
          <button class="tag-pick" classList={{ on: !props.filtering }} aria-current={props.filtering ? undefined : "true"} onClick={props.onClear}><span class="tag-pick-name">{props.everything}</span><span class="tag-count">{props.total}</span></button>
          <For each={props.groups}>{(g) => (
            <section class="facet" aria-labelledby={`facet-${g.group || "tags"}`}>
              <h3 class="facet-title eyebrow-text" id={`facet-${g.group || "tags"}`}>{g.label}</h3>
              <div class="facet-values" role="group" aria-labelledby={`facet-${g.group || "tags"}`}>
                <For each={g.values}>{(v) => (
                  <button class="tag-pick facet-pick" classList={{ on: v.on, "is-zero": !v.count }} aria-pressed={v.on} onClick={() => props.onToggle(v.tag)}>
                    <span class="facet-box" aria-hidden="true"><Show when={v.on}><Icon name="check" /></Show></span>
                    <span class="tag-pick-name" classList={{ muted: !!v.unset }}>{props.label && !v.unset ? props.label(v.tag) : v.label}</span><span class="tag-count">{v.count}</span>
                  </button>
                )}</For>
              </div>
            </section>
          )}</For>
        </nav>
        <div class="facet-sheet-foot"><button class="btn primary" onClick={props.sheet.close}>Show {props.show}</button></div>
      </div>
    </>
  );
}

/** The active filters: "Maturity draft or review and Project spring-launch", each value a button that removes it. */
export function FacetChips(props: { sel: Selection; decls: readonly TagGroupDecl[]; onRemove: (tag: string) => void; onClear: () => void; label?: (tag: string) => string }) {
  const label = (t: string) => (props.label ?? valueLabel)(t);
  return (
    <div class="facet-chips" role="group" aria-label="Active filters">
      <For each={[...props.sel]}>{([g, values], i) => (
        <span class="facet-chip-group">
          <Show when={i()}><span class="facet-join">and</span></Show>
          <span class="facet-chip-label">{groupLabel(g, props.decls)}</span>
          <For each={values}>{(t, j) => (
            <>
              <Show when={j()}><span class="facet-join">or</span></Show>
              <button class="chip filter-chip" aria-label={`Remove the filter ${groupLabel(g, props.decls)}: ${label(t)}`} onClick={() => props.onRemove(t)}>{label(t)}<Icon name="close" /></button>
            </>
          )}</For>
        </span>
      )}</For>
      <button class="link facet-clear" onClick={props.onClear}>Clear filters</button>
    </div>
  );
}
