// A document's file view and editor (main's, before Docs slice 1): rendered view, source edit with stale-base merge,
// history, compare, restore, delete. Since slice 1 step 6 the library (docs-library.tsx) lists documents, and this opens
// the one chosen; step 7's workspace replaces it for Markdown documents.
import { A, useSearchParams } from "@solidjs/router";
import { createEffect, createResource, createSignal, For, on, onCleanup, Show } from "solid-js";
import { ago, api, ApiError, changes, problemText } from "../api.ts";
import { defaultPicks, revBefore, revInput } from "../doc-compare.ts";
import { parseUnifiedDiff } from "../line-diff.ts";
import { markdown } from "../markdown.ts";
import { protectDraft } from "../unsaved.ts";
import { Icon } from "../icons.tsx";
import { ActionMenu, closeDisclosure, Empty } from "./common.tsx";
import { HunkTable } from "./config-explorer.tsx";


function withoutDocumentTitle(body: string, title: string): string {
  return body.replace(/^# ([^\n]+)\n/, (heading: string, text: string) => text === title ? "" : heading);
}

/** Documents: list (tag, search), rendered view, source edit with stale-base merge, history, compare, restore, delete. */
export function DocFilePage() {
  const [sp, setSp] = useSearchParams();
  const [editing, setEditing] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [text, setText] = createSignal("");
  const [title, setTitle] = createSignal("");
  const [tags, setTags] = createSignal("");
  const [frontMatter, setFrontMatter] = createSignal("");
  const [rawSource, setRawSource] = createSignal(false);
  const [locationEdited, setLocationEdited] = createSignal(false);
  const [preview, setPreview] = createSignal(false);
  const path = () => (typeof sp["path"] === "string" ? sp["path"] : "");
  const authoring = () => !rawSource() && (!path() || path().endsWith(".md"));
  const [filesOpen, setFilesOpen] = createSignal(!path());
  let files: HTMLDivElement | undefined;
  let documentSearch: HTMLInputElement | undefined;
  let editor: HTMLDivElement | undefined;
  let source: HTMLTextAreaElement | undefined;
  let newDocumentButton: HTMLButtonElement | undefined;
  let documentActions: HTMLDivElement | undefined;
  let editButton: HTMLButtonElement | undefined;
  let locationDetails: HTMLDetailsElement | undefined;
  let filePath: HTMLInputElement | undefined;
  let previewRegion: HTMLDivElement | undefined;
  let previousDocument = "";
  const beginNew = (kind: "1" | "source") => {
    if (saving()) return;
    if (path() || !editing()) previousDocument = path();
    setSp({ path: undefined, new: kind });
  };
  const beginEdit = (d: any, raw = false) => {
    setRawSource(raw || !d.path.endsWith(".md"));
    setTitle(d.title);
    setTags(d.tags.join(", "));
    setFrontMatter(d.text.match(/^---\n[\s\S]*?\n---\n?/)?.[0] ?? "");
    setText(raw || !d.path.endsWith(".md") ? d.text : d.body);
    setPreview(false);
    setInitialDraft(draftState());
    setEditing(true);
  };
  const closeEditor = () => {
    if (saving() || !mayDiscard()) return;
    const wasNew = !path();
    const wasRaw = rawSource();
    const wasMarkdown = path().endsWith(".md");
    setEditing(false);
    const returnPath = wasNew ? previousDocument : "";
    if (returnPath) focusedPath = returnPath;
    setSp({ new: undefined, ...(returnPath ? { path: returnPath } : {}) });
    previousDocument = "";
    queueMicrotask(() => {
      let button: HTMLElement | null | undefined = wasNew ? newDocumentButton : editButton;
      if (wasRaw && (wasNew || wasMarkdown)) button = documentActions?.querySelector<HTMLElement>("summary");
      button?.focus();
    });
  };
  createEffect(() => {
    if (!editing()) return;
    let active = true;
    queueMicrotask(() => { if (active) path() ? source?.focus() : editor?.querySelector<HTMLInputElement>('input')?.focus(); });
    onCleanup(() => { active = false; });
  });
  let focusedPath = "";
  createEffect(() => setFilesOpen(!path() && !editing()));
  const [filter, setFilter] = createSignal("");
  createEffect(on(() => sp["q"], (q) => setFilter(typeof q === "string" ? q : "")));
  const [list, { refetch: refetchList }] = createResource(() => ({ q: typeof sp["q"] === "string" ? sp["q"] : "", tag: typeof sp["tag"] === "string" ? sp["tag"] : "" }), (k) => api("docs.list", {}, undefined, { q: k.q || undefined, tag: k.tag || undefined }));
  // Agent edits show up live; an open editor keeps its text (its base revision makes the save merge).
  createEffect(on(changes, (c) => {
    if (!c.n || !(c.content || c.all)) return;
    void refetchList();
    if (!editing()) void refetch();
  }, { defer: true }));
  const [read, { refetch }] = createResource(() => path() || null, async (p) => {
    try {
      return { path: p, data: await api("docs.read", {}, undefined, { path: p }), error: "" };
    } catch (e) {
      return { path: p, data: null, error: e instanceof ApiError && e.status === 404 ? "" : problemText(e) };
    }
  });
  const doc = () => read()?.data;
  const readError = () => read()?.path === path() ? read()?.error : "";
  const retryDocument = async () => {
    if (read.loading) return;
    const selectedPath = path();
    await refetch();
    if (path() === selectedPath && !editing() && doc()?.path === selectedPath) requestAnimationFrame(() => { editor?.scrollIntoView({ block: "start" }); editor?.focus({ preventScroll: true }); });
  };
  createEffect(() => {
    if (!path()) { focusedPath = ""; return; }
    if (read()?.path !== path() || read.loading || focusedPath === path()) return;
    const selectedPath = path();
    const frame = requestAnimationFrame(() => { if (editor) { editor.focus({ preventScroll: true }); focusedPath = selectedPath; } });
    onCleanup(() => cancelAnimationFrame(frame));
  });
  // A path the reader may not see answers 404 here too: no history, so it stays "Not found.".
  const [log] = createResource(() => (path() ? { p: path(), v: doc()?.rev } : null), async (k) => {
    try {
      return { p: k.p, rows: await api("docs.log", {}, undefined, { path: k.p }) as any[] };
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return { p: k.p, rows: [] as any[] };
      throw e;
    }
  });
  const history = () => (log()?.p === path() ? log()!.rows : []);
  // A deleted document (docs.read 404s, its history does not): the deletion is its newest change.
  const deletion = () => (path() && read()?.path === path() && !read.loading && !read()?.data && !read()?.error && !log.loading && !log.error && history()[0]?.rev ? history()[0] : null);
  // Compare revisions (docs.diff): From/To take any revision docs.diff does, typed or picked from the file's known ones
  // (History lists only the latest changes); they default to the latest change, and the diff shows once asked for.
  const revisions = () => history().map((x: any) => x.rev as number | null).filter((r: number | null): r is number => !!r);
  const [compareFrom, setCompareFrom] = createSignal("");
  const [compareTo, setCompareTo] = createSignal("");
  const [compared, setCompared] = createSignal<{ p: string; from: string; to: string } | null>(null);
  // A workspace edit refetches the log; the picks and an open comparison stay. Only another document resets them.
  let pickedFor = "";
  createEffect(on(path, () => { setCompared(null); setCompareFrom(""); setCompareTo(""); pickedFor = ""; }));
  createEffect(on(revisions, (r) => {
    const picks = pickedFor === path() ? null : defaultPicks(r);
    if (!picks) return;
    pickedFor = path(); setCompareFrom(picks.from); setCompareTo(picks.to);
  }));
  const [diff] = createResource(compared, async (k) => {
    try {
      return { hunks: parseUnifiedDiff((await api("docs.diff", {}, undefined, { path: k.p, from: k.from, to: k.to })).diff), error: "" };
    } catch (e) {
      return { hunks: [], error: problemText(e) };
    }
  });
  const compare = (from: string, to: string) => {
    setCompareFrom(from); setCompareTo(to);
    setCompared({ p: path(), from, to });
  };
  // A revision's changes: against the workspace revision before it, so the oldest listed one (a creation) shows too.
  const showChanges = (rev: number) => {
    const before = revBefore(rev);
    if (before) compare(`r${before}`, `r${rev}`);
  };
  createEffect(() => {
    path(); list(); filesOpen();
    const frame = requestAnimationFrame(() => files?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" }));
    onCleanup(() => cancelAnimationFrame(frame));
  });

  const [newPath, setNewPath] = createSignal("");
  const draftState = () => JSON.stringify([title(), tags(), text(), newPath()]);
  const [initialDraft, setInitialDraft] = createSignal("");
  const dirty = () => editing() && draftState() !== initialDraft();
  protectDraft(dirty, (to, from) => to.pathname !== from.pathname || to.searchParams.get("path") !== from.searchParams.get("path") || to.searchParams.get("new") !== from.searchParams.get("new"));
  const mayDiscard = () => !dirty() || confirm("Discard your unsaved document changes?");
  const [msg, setMsg] = createSignal("");
  const [err, setErr] = createSignal("");
  createEffect(on(() => [path(), sp["new"]], () => {
    const creating = sp["new"] === "1" || sp["new"] === "source";
    setEditing(creating); setMsg(""); setErr("");
    if (creating) { setNewPath(sp["new"] === "source" ? "" : "docs/untitled.md"); setLocationEdited(false); setRawSource(sp["new"] === "source"); setPreview(false); setTitle(""); setTags(""); setFrontMatter(""); setText(""); setInitialDraft(draftState()); }
  }));

  const save = async () => {
    if (saving()) return;
    if (authoring() && !title().trim()) { setErr("Enter a document title."); editor?.querySelector<HTMLInputElement>("input")?.focus(); return; }
    setSaving(true);
    setErr("");
    try {
      const p = path() || newPath();
      const r = await api("docs.write", {}, { path: p, text: authoring() ? (frontMatter() || "---\n{}\n---\n") + text() : text(), base_rev: path() && doc() ? `r${doc().rev}` : null, ...(authoring() ? { title: title().trim(), tags: path() && tags() === doc()?.tags.join(", ") ? doc().tags : tags().split(",").map((t) => t.trim()).filter(Boolean) } : {}) });
      setEditing(false);
      previousDocument = "";
      if (!path()) setSp({ path: p, new: undefined });
      else void refetch();
      void refetchList();
      requestAnimationFrame(() => { setMsg(r.merged ? `Saved r${r.rev}, merged with a newer edit.` : `Saved r${r.rev}.`); editButton?.focus(); });
    } catch (e) {
      const duplicate = e instanceof ApiError && e.problem["code"] === "base_required";
      setErr(duplicate ? "A file already uses that location. Choose a different file path." : problemText(e));
      if (duplicate && locationDetails) locationDetails.open = true;
      if (!duplicate) setPreview(false);
      requestAnimationFrame(() => duplicate ? filePath?.focus() : source?.focus());
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    const d = doc();
    if (!d || !confirm(`Delete "${d.title}"? It leaves Docs; its earlier revisions stay in the workspace history.`)) return;
    try {
      // The revision read: a delete over a newer edit is refused, not applied.
      await api("docs.delete", {}, { path: d.path, base_rev: d.rev ? `r${d.rev}` : undefined });
      setSp({ path: undefined, new: undefined });
      void refetchList();
      requestAnimationFrame(() => { setMsg(`Deleted ${d.title}.`); newDocumentButton?.focus(); });
    } catch (e) {
      setErr(problemText(e));
    }
  };
  const restore = async (rev: number) => {
    try {
      await api("docs.restore", {}, { path: path(), rev: `r${rev}` });
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };

  /** History, Compare revisions and the diff, for the open document or a deleted one (`rev`: its revision, not restorable). */
  const History = (props: { name: string; path: string; rev: number | null }) => (
    <Show when={history().length}>
      <h3>History</h3>
      <form class="document-compare" aria-label="Compare revisions" aria-describedby="document-compare-help" onSubmit={(e) => { e.preventDefault(); compare(revInput(compareFrom()), revInput(compareTo())); }}>
        <label>From<input required list="document-revisions" autocomplete="off" spellcheck={false} value={compareFrom()} onInput={(e) => setCompareFrom(e.currentTarget.value)} /></label>
        <label>To<input required list="document-revisions" autocomplete="off" spellcheck={false} value={compareTo()} onInput={(e) => setCompareTo(e.currentTarget.value)} /></label>
        <datalist id="document-revisions"><For each={revisions()}>{(r) => <option value={`r${r}`} />}</For></datalist>
        <button class="btn small">Compare</button>
        <Show when={compared()}><button type="button" class="btn ghost small" onClick={() => setCompared(null)}>Hide changes</button></Show>
        <p id="document-compare-help" class="muted small">Choose a suggested revision or type any revision number, such as r12.</p>
      </form>
      <Show when={compared()}>{(k) => (
        <section class="file-diff" aria-label={`Changes from ${k().from} to ${k().to}`} aria-busy={diff.loading}>
          <header class="file-diff-head"><span class="file-diff-path">{props.path} · {k().from} → {k().to}</span></header>
          <Show when={!diff.loading && diff()} fallback={<p class="muted small file-diff-empty">Loading changes…</p>}>{(r) => (
            <Show when={!r().error} fallback={<p class="error file-diff-empty" role="alert">{r().error}</p>}><HunkTable hunks={r().hunks} /></Show>
          )}</Show>
        </section>
      )}</Show>
      <For each={history()}>{(x: any) => (
        <div class="small document-history-row"><span class="muted">r{x.rev}</span><span class="history-author">{x.author}</span><span class="history-message muted">{x.message}</span><span class="history-time muted">{ago(x.at)}</span>
          <Show when={x.rev && revBefore(x.rev)}><button class="btn ghost small" aria-label={`Changes in ${props.name} revision ${x.rev}`} onClick={() => showChanges(x.rev)}>Changes</button></Show>
          <Show when={x.rev && x.rev !== props.rev}><button class="btn ghost small" aria-label={`Restore ${props.name} revision ${x.rev}`} onClick={() => restore(x.rev)}>Restore</button></Show>
        </div>
      )}</For>
    </Show>
  );

  return (
    <div class="page config docs" classList={{ "document-editing": editing() }}>
      <header class="page-head compact-head">
        <h1>Docs</h1>
        <div ref={documentActions} class="actions"><button ref={newDocumentButton} class="btn" disabled={saving()} onClick={() => beginNew("1")}>New document</button><ActionMenu label="Document actions"><Show when={path().endsWith(".md") && doc()?.path === path() && !editing()}><button class="link" aria-label={`Edit source of ${doc()?.title}`} onClick={() => beginEdit(doc(), true)}>Edit source</button></Show><button class="link" disabled={saving()} onClick={() => beginNew("source")}>New source file</button><Show when={doc()?.path === path() && doc()?.can?.delete && !editing()}><button class="link danger menu-divider" aria-label={`Delete ${doc()?.title}`} onClick={() => void remove()}>Delete document</button></Show></ActionMenu></div>
      </header>
      <div class="split">
        <div class="file-browser">
        <Show when={!editing() || path()}><button class="btn ghost file-picker-toggle" aria-expanded={filesOpen()} aria-controls="document-files" onClick={() => setFilesOpen(!filesOpen())}><Icon name="chevron" /><span>{filesOpen() ? "Hide document list" : `Change document${doc() ? ` · ${doc().title}` : ""}`}</span></button></Show>
        <div id="document-files" ref={files} class={`files ${filesOpen() ? "picker-open" : ""}`}>
          <form class="document-search search-field" role="search" aria-label="Search documents" onSubmit={(e) => { e.preventDefault(); setSp({ q: filter().trim() || undefined, tag: undefined }); }}>
            <Icon name="search" />
            <input ref={documentSearch} type="search" aria-label="Search documents" placeholder="Search documents…" value={filter()} onInput={(e) => setFilter(e.currentTarget.value)} />
            <button class="search-clear" aria-label="Search documents"><Icon name="arrow" /></button>
          </form>
          <div class="muted small" role="status" aria-live="polite" aria-atomic="true"><Show when={sp["q"] || sp["tag"]}>{list.loading ? "Searching documents…" : list()?.length ? `${list()!.length} matching ${list()!.length === 1 ? "document" : "documents"}.` : "No matching documents."}</Show></div>
          <Show when={sp["tag"]}><button class="file link" onClick={() => { setSp({ tag: undefined }); documentSearch?.focus(); }}>× tag {sp["tag"]}</button></Show>
          <Show when={sp["q"] || sp["tag"]}><button class="file link" onClick={() => { setSp({ q: undefined, tag: undefined }); documentSearch?.focus(); }}>Clear filters</button></Show>
          <For each={list() ?? []}>{(d: any) => (
            <button class={`file ${path() === d.path ? "on" : ""}`} disabled={saving()} aria-current={path() === d.path ? "page" : undefined} title={d.path} onClick={() => setSp({ path: d.path, new: undefined })}>
              {d.title} <span class="muted">{d.kind === "learning" ? "· learning" : ""}</span>
            </button>
          )}</For>
          <Show when={list() && !list()!.length && !sp["q"] && !sp["tag"]}><div class="muted small">No documents yet.</div></Show>
        </div>
        </div>
        <div ref={editor} class="editor" tabIndex={-1} role="region" aria-label={editing() && !path() ? rawSource() ? "New source file" : "New document" : path() ? readError() ? "Document load error" : doc()?.title ?? (deletion() ? "Deleted document" : "Document") : "Document"} onKeyDown={(e) => { if (e.key === "Escape" && editing() && !saving()) { e.preventDefault(); if (closeDisclosure(e.target, editor)) return; if (preview()) { setPreview(false); queueMicrotask(() => source?.focus()); } else closeEditor(); } }}>
          <Show when={editing()} fallback={
            <Show when={path() && doc()?.path === path() ? doc() : null} fallback={
              <Show when={readError()} fallback={
                <Show when={deletion()} fallback={<Empty text={path() ? read.loading || log.loading ? "Loading document…" : "Not found." : "Pick a document."} />}>
                  {(x) => (
                    <>
                      <div class="page-head compact-head"><div><h2 class="flush">{path()}</h2><div class="muted small">Deleted document · deleted in r{x().rev} by {x().author}. Its history stays.</div></div></div>
                      <History name={path()} path={path()} rev={x().rev} />
                    </>
                  )}
                </Show>
              }>
                {(message) => <div class="card" aria-busy={read.loading}><h2 class="section-heading flush-top">Couldn't load this document</h2><p class="error" role="alert">{message()}</p><p class="muted" role="status">{read.loading ? "Loading document…" : "Try again, or choose another document."}</p><button class="btn" aria-disabled={read.loading} onClick={() => void retryDocument()}>{read.loading ? "Retrying…" : "Try again"}</button></div>}
              </Show>
            }>
              {(d) => (
                <>
                  <div class="page-head compact-head">
                    <div><h2 class="flush">{d().title}</h2><div class="muted small">{d().path} · r{d().rev}</div>
                      <div class="chips"><For each={d().tags}>{(t: string) => <button class="chip" aria-label={`Filter documents by tag ${t}`} onClick={() => setSp({ tag: t, path: undefined, new: undefined })}>{t}</button>}</For></div>
                    </div>
                    <div class="actions"><button ref={editButton} class="btn" aria-label={`Edit ${d().title}`} onClick={() => beginEdit(d())}>Edit</button></div>
                  </div>
                  <Show when={d().path.endsWith(".md")} fallback={<pre>{d().text}</pre>}>
                    <div class="md doc" innerHTML={markdown(withoutDocumentTitle(d().body, d().title))} />
                  </Show>
                  <History name={d().title} path={d().path} rev={d().rev} />
                </>
              )}
            </Show>
          }>
            <form aria-busy={saving()} onSubmit={(e) => { e.preventDefault(); void save(); }}>
              <Show when={!authoring() && path()}><p class="muted small">{path()}</p></Show>
              <Show when={!authoring() && !path()}><h2 class="section-heading flush-top">New source file</h2><label>File path (required)<input ref={filePath} required readOnly={saving()} placeholder="For example, notes/plan.yaml" value={newPath()} onInput={(e) => setNewPath(e.currentTarget.value)} /></label></Show>
              <Show when={authoring()}>
                <h2 class="section-heading flush-top">{path() ? "Edit document" : "New document"}</h2>
                <label>Title (required)<input required readOnly={saving()} value={title()} placeholder="Give your document a clear title" onInput={(e) => { const v = e.currentTarget.value; setTitle(v); if (!path() && !locationEdited()) setNewPath(`docs/${v.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "untitled"}.md`); }} /></label>
              </Show>
              <div class="document-toolbar"><label for="document-content">{authoring() ? "Content" : "Document source"}</label><Show when={authoring()}><button type="button" class="btn ghost small" aria-controls="document-content-surface" onClick={() => { setPreview(!preview()); queueMicrotask(() => preview() ? previewRegion?.focus() : source?.focus()); }}>{preview() ? "Keep editing" : "Preview"}</button></Show></div>
              <div id="document-content-surface"><Show when={!authoring() || !preview()} fallback={<div ref={previewRegion} class="document-rendered-preview" role="region" aria-label="Document preview" tabIndex={-1}><h2>{title() || "Untitled document"}</h2><div class="md doc" innerHTML={markdown(withoutDocumentTitle(text(), title()))} /></div>}>
                <textarea id="document-content" ref={source} readOnly={saving()} class={authoring() ? "document-content" : "code"} spellcheck={authoring()} rows={12} aria-describedby={authoring() ? "document-format-help" : undefined} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
              </Show></div>
              <Show when={authoring()}>
                <p id="document-format-help" class="muted small">Write plain text or Markdown: <code># Heading</code>, <code>**bold**</code>, or <code>- list item</code>.</p>
                <label>Tags <span class="muted small">(optional)</span><input readOnly={saving()} value={tags()} placeholder="For example, planning, design" aria-describedby="document-tags-help" onInput={(e) => setTags(e.currentTarget.value)} /></label>
                <p id="document-tags-help" class="muted small">Separate tags with commas to help people find this document.</p>
              </Show>
              <div class="actions"><button class="btn primary" disabled={saving()}>{saving() ? "Saving…" : authoring() ? "Save document" : "Save file"}</button><button type="button" class="btn ghost" disabled={saving()} onClick={closeEditor}>Cancel</button></div>
              <Show when={authoring() && !path()}><details ref={locationDetails} class="document-location"><summary>Document location</summary><label>File path (required)<input ref={filePath} required pattern=".+[.]md" title="Use a Markdown file name ending in .md" readOnly={saving()} value={newPath()} onInvalid={() => { if (locationDetails) locationDetails.open = true; }} onInput={(e) => { setLocationEdited(true); setNewPath(e.currentTarget.value); }} /></label><p class="muted small">The title sets this automatically. Change it to save in a different folder.</p></details></Show>
            </form>
          </Show>
          <Show when={msg()}><div class="ok" role="status">{msg()}</div></Show>
          <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
        </div>
      </div>
    </div>
  );
}

