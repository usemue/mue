// The Docs library (`/docs` with no document open): search over every page, the documents grouped under their plain
// tags, and a rail of faceted filters built from `group:value` tags (doc-tags.ts). Filters are repeated `?tag=` values
// (AND across groups, OR within one), so Back, Forward and links carry them. Under 768 px the rail is a Filters sheet.
import { useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js";
import { ago, api, changes, problemText } from "../api.ts";
import { facetGroups, facetOf, groupLabel, groupOf, isUnset, passes, PLAIN, selection, UNTAGGED, valueLabel, type TagGroupDecl } from "../../domain/doc-tags.ts";
import { Icon } from "../icons.tsx";
import { kept } from "../resource.ts";
import { ActionMenu } from "./common.tsx";
import { createFilterSheet, FacetChips, FacetRail, FiltersButton } from "./facets.tsx";

export interface LibraryDoc { path: string; id: string | null; kind: string; title: string; tags: string[]; pages: number; multi: boolean; updated_at: string; author: string | null; hit: { page: string | null; snippet: string } | null }
interface Library { total: number; groups: TagGroupDecl[]; marks: [string, string]; documents: LibraryDoc[] }

const nDocs = (n: number) => `${n} ${n === 1 ? "document" : "documents"}`;
export const agoWords = (at: string) => { const a = ago(at); return a === "now" ? "just now" : `${a.replace(/(\d+)([mhd])/, "$1 $2")} ago`; };
const kindLabel = (d: LibraryDoc) => (d.kind === "learning" ? "learning" : d.kind === "project" ? "lead note" : "");

/** A tag on screen: `maturity:draft` keeps its form, the group quieter. */
export function TagText(props: { tag: string }) {
  const f = () => facetOf(props.tag);
  return <Show when={f()} fallback={props.tag}>{(x) => <span class="tag-text"><span class="tag-key">{x().group}:</span>{x().value}</span>}</Show>;
}

/** A search snippet with its matched words marked. */
function Snippet(props: { text: string; marks: [string, string] }) {
  const parts = () => props.text.split(props.marks[0]).flatMap((chunk, i) => {
    if (!i) return [{ text: chunk, mark: false }];
    const [hit, rest] = chunk.split(props.marks[1]) as [string, string?];
    return [{ text: hit, mark: true }, { text: rest ?? "", mark: false }];
  });
  return <For each={parts()}>{(p) => (p.mark ? <mark>{p.text}</mark> : p.text)}</For>;
}

export function DocsLibrary(props: { note: string; error: string; onOpen: (path: string) => void; onNew: () => void; onNewSource: () => void }) {
  const [sp, setSp] = useSearchParams();
  const q = () => (typeof sp["q"] === "string" ? sp["q"] : "");
  const tags = () => [...new Set((Array.isArray(sp["tag"]) ? sp["tag"] : sp["tag"] ? [sp["tag"]] : []).filter(Boolean))];
  const [filter, setFilter] = createSignal(q());
  createEffect(on(q, (v) => setFilter(v)));
  const [res, { refetch }] = createResource(q, (k) => api<Library>("docs.library", {}, undefined, { q: k || undefined }));
  const lib = kept(res, q);
  // Agents' and other people's edits show up live.
  createEffect(on(changes, (c) => { if (c.n && (c.content || c.all)) void refetch(); }, { defer: true }));
  const decls = () => lib()?.groups ?? [];
  const sel = createMemo(() => selection(tags(), decls()));
  const docs = () => lib()?.documents ?? [];
  const shown = createMemo(() => docs().filter((d) => passes(d.tags, sel())));
  const groups = createMemo(() => facetGroups(docs(), docs(), sel(), decls()));
  const sheet = createFilterSheet();
  let search: HTMLInputElement | undefined;
  const setTags = (next: string[]) => setSp({ tag: next.length ? next : undefined });
  const toggle = (t: string) => setTags(tags().includes(t) ? tags().filter((x) => x !== t) : [...tags(), t]);
  const loading = () => res.loading && !lib();
  const filtering = () => sel().size > 0;
  const status = () => (loading() ? "" : q() ? `${shown().length} matching ${shown().length === 1 ? "document" : "documents"}.` : filtering() ? `${nDocs(shown().length)}.` : "");
  const plainTags = createMemo(() => [...new Set(docs().flatMap((d) => d.tags.filter((t) => groupOf(t) === PLAIN)))].sort((a, b) => a.localeCompare(b)));
  const empty = () => !!lib() && !lib()!.total;

  const Row = (p: { d: LibraryDoc; group?: string | undefined }) => {
    const plain = () => p.d.tags.filter((t) => groupOf(t) === PLAIN && t !== p.group);
    const facets = () => p.d.tags.filter((t) => groupOf(t) !== PLAIN);
    return (
      <button class="file doc-row" onClick={() => props.onOpen(p.d.path)}>
        <span class="doc-row-title">{p.d.title}<Show when={kindLabel(p.d)}> <span class="muted doc-row-kind">· {kindLabel(p.d)}</span></Show></span>
        <span class="doc-row-meta small muted">{p.d.pages === 1 ? "1 page" : `${p.d.pages} pages`}<Show when={p.d.author}> · Updated {agoWords(p.d.updated_at)} by @{p.d.author}</Show></span>
        <Show when={plain().length || facets().length}>
          <span class="doc-row-tags">
            <For each={plain()}>{(t) => <span class="chip">{p.group ? `also in ${t}` : t}</span>}</For>
            <For each={facets()}>{(t) => <span class="chip facet-tag"><TagText tag={t} /></span>}</For>
          </span>
        </Show>
        <Show when={p.d.hit}>{(h) => (
          <span class="doc-row-snippet small"><Show when={h().page}><span class="doc-row-page">{h().page}</span> · </Show><Snippet text={h().snippet} marks={lib()!.marks} /></span>
        )}</Show>
      </button>
    );
  };
  const Rows = (p: { list: LibraryDoc[]; group?: string | undefined }) => <div class="doc-rows"><For each={p.list}>{(d) => <Row d={d} group={p.group} />}</For></div>;
  const noMatch = () => [...sel()].map(([g, values]) => `${groupLabel(g, decls())}: ${values.map(valueLabel).join(" or ")}`).join(" and ");

  const untagged = createMemo(() => docs().filter((d) => !d.tags.some((t) => groupOf(t) === PLAIN)));
  return (
    <>
      <header class="page-head compact-head">
        <h1>Docs</h1>
        <div class="actions">
          <button class="btn" onClick={props.onNew}><Icon name="plus" />New document</button>
          <ActionMenu label="Docs actions"><button class="link" onClick={props.onNewSource}>New source file</button></ActionMenu>
        </div>
      </header>
      <Show when={props.note}><div class="ok" role="status">{props.note}</div></Show>
      <Show when={props.error}><div class="error" role="alert">{props.error}</div></Show>
      <Show when={res.error && !lib()}><div class="error" role="alert">{problemText(res.error)} <button class="link" onClick={() => void refetch()}>Try again</button></div></Show>
      <div class="library" classList={{ "is-empty": empty() || !lib(), "filters-open": sheet.open() }}>
        <Show when={lib() && !empty()}>
          <FacetRail sheet={sheet} name="Filters" navLabel="Filter documents" everything="All documents" total={docs().length} groups={groups()} filtering={filtering()} onToggle={toggle} onClear={() => setTags([])} show={nDocs(shown().length)} />
        </Show>
        <div class="library-main">
          <Show when={(lib() && !empty()) || q()}>
            <div class="library-tools">
              <form class="document-search search-field" role="search" aria-label="Search documents" onSubmit={(e) => { e.preventDefault(); setSp({ q: filter().trim() || undefined }); }}>
                <Icon name="search" />
                <input ref={search} type="search" aria-label="Search documents" placeholder="Search documents…" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
                <button class="search-clear" aria-label="Search documents"><Icon name="arrow" /></button>
              </form>
              <Show when={lib() && !empty()}>
                <FiltersButton sheet={sheet} count={tags().length} />
              </Show>
            </div>
          </Show>
          <Show when={filtering()}>
            <FacetChips sel={sel()} decls={decls()} onRemove={(t) => { setTags(tags().filter((x) => x !== t)); search?.focus(); }} onClear={() => { setTags([]); search?.focus(); }} />
          </Show>
          <div class="muted small library-status" role="status" aria-live="polite" aria-atomic="true">{status()}</div>
          <Show when={!loading()} fallback={<p class="muted library-note" role="status">{q() ? "Searching documents…" : "Loading documents…"}</p>}>
              <Show when={!empty()} fallback={
                <div class="library-empty"><h2 class="section-heading">No documents yet</h2><p class="muted">Write the first one: a plan, a handbook page or meeting notes. Tag it so people can find it.</p><button class="btn primary" onClick={props.onNew}><Icon name="plus" />New document</button></div>
              }>
                <Show when={!q() && !filtering()} fallback={
                  <Show when={shown().length} fallback={
                    <Show when={!q() || docs().length} fallback={
                      <div class="library-empty"><p>No documents match “{q()}”.</p><p class="muted small">Search looks in every page's title and text. Try fewer words, or <button class="link" onClick={() => { setSp({ q: undefined, tag: undefined }); search?.focus(); }}>clear the search</button>.</p></div>
                    }>
                      <div class="library-empty facet-empty"><p>No documents match {noMatch()}.</p></div>
                    </Show>
                  }>
                    <Rows list={shown()} />
                  </Show>
                }>
                  <For each={plainTags()}>{(t) => {
                    const list = () => docs().filter((d) => d.tags.includes(t));
                    return (
                      <section class="tag-group" aria-labelledby={`tag-${t}`}>
                        <h2 class="tag-group-title" id={`tag-${t}`}><button class="link tag-heading" onClick={() => setTags([t])}>{t}</button><span class="tag-count">{list().length}</span></h2>
                        <Rows list={list()} group={t} />
                      </section>
                    );
                  }}</For>
                  <Show when={untagged().length}>
                    <section class="tag-group" aria-labelledby="tag-untagged">
                      <h2 class="tag-group-title" id="tag-untagged"><button class="link tag-heading" onClick={() => setTags([UNTAGGED])}>No tag</button><span class="tag-count">{untagged().length}</span></h2>
                      <Rows list={untagged()} />
                    </section>
                  </Show>
                </Show>
              </Show>
            </Show>
        </div>
      </div>
    </>
  );
}

/** Every tag the library knows, for the workspace's `+ tag` suggestions (a group's value matches too). */
export function tagSuggestions(all: readonly string[], have: readonly string[], typed: string): string[] {
  const t = typed.trim().toLowerCase();
  return all.filter((x) => !have.includes(x) && !isUnset(x) && (x.startsWith(t) || (facetOf(x)?.value.startsWith(t) ?? false))).slice(0, 6);
}
