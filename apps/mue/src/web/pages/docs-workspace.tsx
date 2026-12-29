// The Docs workspace (a document open): a rail with the page tree and the active page's outline, a header with the
// title, tags and save status, a formatting bar, and the ProseMirror editor (doc-editor/) over the page's body. Loaded
// on its own chunk (the editor's).
//
// It holds no draft, ticket, intent, lock or text of its own: everything is the Docs session (doc-session.ts, through
// doc-session-store.ts). The component renders the session and calls its transitions; the store sends what the session
// asks for and owns every timer. So an unmount, a remount or a navigation never loses or cancels anything (I5, I8), and
// what the browser suite waits on is the session's own state (`data-status`, `data-epoch`, `data-lock`).
import { A, useNavigate, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { ago, api, problemText } from "../api.ts";
import { createDocEditor, type DocEditor, type EditorInfo } from "../doc-editor/editor.ts";
import { defaultPicks, revBefore } from "../doc-compare.ts";
import { splitFront, flatten, type PageNode } from "../../domain/doc-pages.ts";
import { groupOf } from "../../domain/doc-tags.ts";
import { COMPANY } from "../../domain/rolodex.ts";
import { docs } from "../doc-session-store.ts";
import { createPageTree } from "../doc-tree.ts";
import { Icon } from "../icons.tsx";
import { parseUnifiedDiff } from "../line-diff.ts";
import { ActionMenu, closeDisclosure, Empty } from "./common.tsx";
import { CompareForm } from "./docs-compare.tsx";
import { agoWords, TagText, tagSuggestions } from "./docs-library.tsx";

interface LogRow { rev: number | null; author: string; at: string; message: string; paths: string[] }
const LANGS = ["", "bash", "css", "diff", "html", "js", "json", "markdown", "python", "sql", "ts", "yaml"];
const body = (t: string) => splitFront(t).body;
const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const later = (fn: () => void) => requestAnimationFrame(() => requestAnimationFrame(fn));

export default function DocWorkspace(props: { docKey: string; onLibrary: (note?: string) => void }) {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const s = () => docs.s;
  // The document this view was opened for, under whatever key it has now (a New document created, a path resolved).
  const doc = () => s().current(props.docKey);
  const key = () => doc()?.key ?? props.docKey;
  const pages = createMemo(() => flatten(doc()?.pages ?? []));
  // The rail's tree, reconciled by file (I8): a read never re-creates a row, its open menu or its rename input.
  const tree = createPageTree(() => doc()?.pages ?? []);
  /** The open page: `?file=`, else the first page, else the single file (a New document's draft). */
  const file = createMemo(() => {
    const d = doc();
    if (!d) return null;
    const asked = typeof sp["file"] === "string" ? sp["file"] : null;
    if (asked && s().draftFor(d.key, asked)) return asked;
    if (d.folder) return pages()[0]?.file ?? "index.md";
    const own = s().draftsOf(d.key).find((x) => !x.orphan);
    return own?.file ?? null;
  });
  const draft = () => { const f = file(); return f ? s().draftFor(key(), f) : undefined; };
  const ui = () => (file() ? s().uiOf(key(), file()!) : {});
  const setUi = (patch: Record<string, unknown>) => { const f = file(); if (f) s().setUi(key(), f, patch); };
  const status = () => { const d = draft(); return d ? s().status(d.key) : doc()?.lock ? "locked" : "clean"; };
  const editable = () => { const d = doc(), x = draft(); return !!d && !!x && !d.lock && d.can.edit && !x.readOnly && !x.orphan && !d.deleted; };
  const restructurable = () => !!doc()?.can.restructure && !doc()?.lock && !doc()?.isNew;
  const panel = () => (ui()["panel"] as "raw" | "history" | "details" | undefined) ?? null;
  const setPanel = (p: "raw" | "history" | "details" | null) => setUi({ panel: p ?? undefined });

  // The URL follows the document's key (a New document created, a path resolved to its ID, a page renamed), by
  // replacing the entry, and only while it is still this route's document (I6: never a leave).
  createEffect(on(() => [doc()?.id, doc()?.isNew] as const, ([id]) => {
    if (!id || sp["id"] === id) return;
    navigate(`/docs?id=${encodeURIComponent(id)}${file() ? `&file=${encodeURIComponent(file()!)}` : ""}`, { replace: true });
  }));

  // ---- The editor: one ProseMirror view; each draft's body is loaded under the draft's key ----
  let canvasHost: HTMLDivElement | undefined, root: HTMLDivElement | undefined, ed: DocEditor | undefined;
  const [info, setInfo] = createSignal<EditorInfo | null>(null);
  const [link, setLink] = createSignal<string | null>(null);
  const [overflow, setOverflow] = createSignal(false);
  const [langMenu, setLangMenu] = createSignal(false);
  const [outlineOpen, setOutlineOpen] = createSignal(true);
  const [headingOn, setHeadingOn] = createSignal(-1);
  const [outlineList, setOutlineList] = createSignal<{ level: number; text: string }[]>([]);
  let shown: string | null = null;
  onMount(() => {
    ed = createDocEditor(canvasHost!, {
      editable: false,
      // A destroyed editor's callbacks are ignored (the session's key may have gone).
      onChange: (k) => { if (!ed || !k) return; s().editBody(k, ed.markdown(k)); setOutlineList(ed.outline()); },
      onState: (i) => setInfo(i),
      onSave: () => { const d = draft(); if (d) s().requestSave(d.key, true); },
      onBlur: (k) => { if (k && s().draft(k)) s().requestSave(k); },
      onLink: () => setLink(info()?.link ?? ""),
    });
  });
  onCleanup(() => { const e = ed; ed = undefined; e?.destroy(); });
  // Show the active draft; take the session's text when it changed under the editor (a merge, a read, Raw), as a
  // minimal transaction (the caret stays).
  createEffect(() => {
    const d = draft(), e = ed;
    if (!e) return;
    if (!d) { shown = null; e.setEditable(false); return; }
    const b = body(d.text);
    if (shown !== d.key || !e.has(d.key)) { e.load(d.key, b); shown = d.key; setOutlineList(e.outline()); }
    else if (e.markdown(d.key) !== b) { e.replace(d.key, b); setOutlineList(e.outline()); }
    e.setEditable(editable() && panel() !== "raw");
  });

  // ---- Header: title and tags, typed into the session (I4) ----
  const title = () => { const d = doc(); return d?.typed.title ?? (d ? s().shownTitle(d.key) : ""); };
  const [tagDraft, setTagDraft] = createSignal<string | null>(null);
  const addTag = (t: string) => { const v = t.trim().toLowerCase(); if (v) s().addIntent(key(), { kind: "tag-add", value: v }); setTagDraft(null); };
  const removeTag = (t: string) => s().addIntent(key(), { kind: "tag-remove", value: t });
  // `+ tag` suggests the tags the library knows (a group's value from its value), read when the input opens.
  const [known] = createResource(() => tagDraft() !== null, () => api<{ documents: { tags: string[] }[] }>("docs.library").then((l) => [...new Set(l.documents.flatMap((d) => d.tags))].sort(), () => [] as string[]));
  const suggestions = () => (tagDraft() ? tagSuggestions(known() ?? [], s().shownTags(key()), tagDraft()!) : []);
  const failedIntents = () => s().intents.filter((i) => i.docKey === key() && i.state === "failed");

  // ---- Page operations (I5): the session locks, drains, flushes, then sends one verb ----
  const [opMsg, setOpMsg] = createSignal("");
  // Under 760 px of page the rail is an overlay, opened by "Pages · <page> ▾".
  const [railOpen, setRailOpen] = createSignal(false);
  const [deleting, setDeleting] = createSignal<string | null>(null);
  const op = (intent: Parameters<ReturnType<typeof s>["startOp"]>[1]) => {
    const r = s().startOp(key(), intent);
    setOpMsg("refused" in r ? r.refused : "");
    if (!("refused" in r) && intent.kind === "delete-document") setDeleting(title());
  };
  // Our own Delete document answered: back to the library, which says so.
  createEffect(() => { const t = deleting(), d = doc(); if (t !== null && (!d || d.deleted)) { setDeleting(null); props.onLibrary(`Deleted ${t}.`); } });
  const [adding, setAdding] = createSignal<{ parent: string | null; title: string } | null>(null);
  const [renaming, setRenaming] = createSignal<string | null>(null);
  const [confirming, setConfirming] = createSignal<{ text: string; yes: string; run: () => void } | null>(null);
  const siblings = (f: string): PageNode[] => {
    const walk = (list: PageNode[]): PageNode[] | null => { for (const p of list) { if (p.file === f) return list; const inner = walk(p.pages); if (inner) return inner; } return null; };
    return walk(doc()?.pages ?? []) ?? [];
  };
  const move = (f: string, by: -1 | 1) => {
    const list = siblings(f), i = list.findIndex((p) => p.file === f), other = list[i + by];
    if (other) op({ kind: "move", file: f, to: by < 0 ? { before: other.file } : { after: other.file } });
  };
  const openPage = (f: string) => { setRailOpen(false); setSp({ file: f }); later(() => ed?.focus()); };

  // ---- History and Compare ----
  const [log, { refetch: refetchLog }] = createResource(() => (panel() === "history" && doc()?.path ? doc()!.path : null), (p) => api<LogRow[]>("docs.log", {}, undefined, { path: p!, document: "1" }).catch(() => [] as LogRow[]));
  const [compared, setCompared] = createSignal<{ from: string; to: string; path: string } | null>(null);
  const [cFrom, setCFrom] = createSignal(""), [cTo, setCTo] = createSignal("");
  const revs = () => (log() ?? []).map((r) => r.rev).filter((r): r is number => !!r);
  createEffect(on(revs, (r) => { if (cFrom()) return; const p = defaultPicks(r); if (p) { setCFrom(p.from); setCTo(p.to); } }));
  const [diff] = createResource(compared, async (c) => {
    try { return { hunks: parseUnifiedDiff((await api<{ diff: string }>("docs.diff", {}, undefined, { path: c.path, from: c.from, to: c.to })).diff), error: "" }; } catch (e) { return { hunks: [], error: problemText(e) }; }
  });
  const compare = (from: string, to: string, path = draft()?.path ?? doc()?.path ?? "") => { setCFrom(from); setCTo(to); setCompared({ from, to, path }); setPanel("history"); };

  function escape(): boolean {
    if (overflow() || langMenu()) { setOverflow(false); setLangMenu(false); ed?.focus(); return true; }
    if (link() !== null) { setLink(null); ed?.focus(); return true; }
    if (confirming()) { setConfirming(null); return true; }
    if (adding()) { setAdding(null); return true; }
    if (renaming()) { setRenaming(null); return true; }
    if (railOpen()) { setRailOpen(false); $<HTMLButtonElement>(".pages-toggle")?.focus(); return true; }
    if (panel()) { setPanel(null); ed?.focus(); return true; }
    return false;
  }

  // ---- Drawing ----
  const statusText = (): JSX.Element => {
    const d = draft(), x = doc();
    if (!x) return "";
    if (x.lock) return "Saving…";
    if (!x.can.edit || d?.readOnly) return <><Icon name="lock" /> Read only</>;
    switch (status()) {
      case "conflict": return <span class="status-bad">Not saved</span>;
      case "orphan": return <span class="status-bad">Not saved: this page was deleted</span>;
      case "saving": return "Saving…";
      case "unsaved": return x.isNew && !title().trim() ? "Add a title to save" : "Unsaved changes";
      case "error": return <span class="status-bad">{d?.failed ?? d?.receiptError ?? "Not saved"}</span>;
      case "saved": return <><Icon name="check" /> {d?.saved?.theirs ? `Merged with @${d.saved.theirs.author}'s newer edit (r${d.saved.theirs.rev}) · ` : ""}Saved r{d?.saved?.rev}</>;
      default: return x.isNew ? "Not saved yet" : x.updated ? `Updated ${agoWords(x.updated.at)} by @${x.updated.author}` : "";
    }
  };

  const fb = (cmd: string, label: string, content: JSX.Element, extra = "") => {
    const pressed = () => {
      const i = info();
      if (!i) return undefined;
      return ({ bold: i.marks.bold, italic: i.marks.italic, strike: i.marks.strike, code: i.marks.code, link: i.marks.link, bullet: i.list === "bullet", ordered: i.list === "ordered", task: i.list === "task", quote: i.quote, callout: !!i.callout, codeblock: i.block === "code" } as Record<string, boolean | undefined>)[cmd];
    };
    const disabled = () => (cmd === "undo" && !info()?.canUndo) || (cmd === "redo" && !info()?.canRedo);
    return (
      <button type="button" class={`fb-btn${extra}`} aria-label={label} title={label} aria-pressed={pressed() === undefined ? undefined : !!pressed()} disabled={disabled()}
        onMouseDown={(e) => e.preventDefault()} onClick={() => { setOverflow(false); if (cmd === "link") setLink(info()?.link ?? ""); else ed?.run(cmd); }}>{content}</button>
    );
  };
  const LESS: [string, string, () => JSX.Element][] = [
    ["strike", "Strikethrough (Ctrl+Shift+X)", () => <s>S</s>], ["code", "Inline code (Ctrl+E)", () => <Icon name="code" />],
    ["quote", "Quote", () => <span class="fb-glyph">“</span>], ["callout", "Callout", () => <Icon name="info" />],
    ["codeblock", "Code block", () => <span class="fb-glyph fb-mono">{"{ }"}</span>], ["table", "Table", () => <span class="fb-word">Table</span>],
  ];
  const FormatBar = () => {
    const block = () => info()?.block ?? "paragraph";
    return (
      <div class="format-bar" classList={{ "has-context": link() !== null || !!info()?.table || info()?.lang != null }} role="toolbar" aria-label="Formatting">
        <div class="fb-scroll">
          <div class="fb-group">{fb("undo", "Undo (Ctrl+Z)", <Icon name="reply" />)}{fb("redo", "Redo (Ctrl+Shift+Z)", <Icon name="reply" />, " fb-redo")}</div>
          <div class="fb-group">
            <label class="sr-only" for="fb-block">Block type</label>
            <select id="fb-block" class="fb-block" value={block()} onChange={(e) => ed?.run(e.currentTarget.value)}>
              <option value="paragraph">Normal text</option><option value="h1">Heading 1</option><option value="h2">Heading 2</option><option value="h3">Heading 3</option>
              <Show when={block() === "code"}><option value="code" disabled>Code</option></Show>
              <Show when={/^h[456]$/.test(block())}><option value={block()} disabled>Heading {block()[1]}</option></Show>
            </select>
          </div>
          <div class="fb-group">{fb("bold", "Bold (Ctrl+B)", <b>B</b>)}{fb("italic", "Italic (Ctrl+I)", <i>I</i>)}{fb(LESS[0]![0], LESS[0]![1], LESS[0]![2](), " fb-less")}{fb(LESS[1]![0], LESS[1]![1], LESS[1]![2](), " fb-less")}{fb("link", "Link (Ctrl+K)", <span class="fb-word">Link</span>)}</div>
          <div class="fb-group">{fb("bullet", "Bulleted list", <Icon name="queue" />)}{fb("ordered", "Numbered list", <span class="fb-glyph fb-num">1.</span>)}{fb("task", "Checklist", <Icon name="check" />)}</div>
          <div class="fb-group fb-less"><For each={LESS.slice(2)}>{([c, l, b]) => fb(c, l, b())}</For></div>
          <div class="fb-group fb-more-wrap">
            <button type="button" class="fb-btn fb-more" aria-label="More formatting" aria-haspopup="true" aria-expanded={overflow()} title="More formatting" onMouseDown={(e) => e.preventDefault()} onClick={() => setOverflow(!overflow())}><Icon name="more" /></button>
            <Show when={overflow()}>
              <div class="menu-body fb-pop fb-overflow" role="group" aria-label="More formatting">
                <For each={LESS}>{([c, l, b]) => <button type="button" class="link" onMouseDown={(e) => e.preventDefault()} onClick={() => { setOverflow(false); ed?.run(c); }}><span class="fb-pop-icon">{b()}</span>{l.replace(/ \(.*\)$/, "")}</button>}</For>
              </div>
            </Show>
          </div>
          <Show when={link() !== null} fallback={
            <Show when={info()?.table} fallback={
              <Show when={info()?.lang != null}>
                <div class="fb-context fb-lang-wrap" role="group" aria-label="Code block">
                  <span class="fb-context-label muted small">Language</span>
                  <button type="button" class="btn ghost small fb-lang" aria-haspopup="listbox" aria-expanded={langMenu()} onMouseDown={(e) => e.preventDefault()} onClick={() => setLangMenu(!langMenu())}>{info()?.lang || "Plain text"}<Icon name="chevron" /></button>
                  <Show when={langMenu()}>
                    <div class="menu-body fb-pop fb-lang-menu" role="listbox" aria-label="Language">
                      <For each={LANGS}>{(l) => <button type="button" class="link" role="option" aria-selected={l === info()?.lang} onMouseDown={(e) => e.preventDefault()} onClick={() => { ed?.run("lang", l); setLangMenu(false); ed?.focus(); }}>{l || "Plain text"}<Show when={l === info()?.lang}><Icon name="check" /></Show></button>}</For>
                    </div>
                  </Show>
                </div>
              </Show>
            }>
              <div class="fb-context" role="group" aria-label="Table">
                <span class="fb-context-label muted small">Table</span>
                {fb("row-add", "Add a row below", "+ Row", " fb-text")}{fb("col-add", "Add a column to the right", "+ Column", " fb-text")}{fb("row-delete", "Delete this row", "− Row", " fb-text")}{fb("col-delete", "Delete this column", "− Column", " fb-text")}{fb("table-delete", "Delete the table", "Delete table", " fb-text fb-danger")}
              </div>
            </Show>
          }>
            <form class="fb-context fb-link" onSubmit={(e) => { e.preventDefault(); ed?.run("link", (link() ?? "").trim()); setLink(null); ed?.focus(); }}>
              <label class="sr-only" for="link-input">Link address</label>
              <input id="link-input" type="url" placeholder="Paste or type a link" value={link() ?? ""} onInput={(e) => setLink(e.currentTarget.value)} />
              <button class="btn small">Apply</button>
              <Show when={info()?.marks.link}><button type="button" class="btn ghost small" onClick={() => { ed?.run("link", ""); setLink(null); ed?.focus(); }}>Remove link</button></Show>
              <button type="button" class="btn ghost small" onClick={() => { setLink(null); ed?.focus(); }}>Cancel</button>
            </form>
          </Show>
          <span class="fb-hint muted small" aria-hidden="true">Type <kbd>/</kbd> for blocks</span>
        </div>
      </div>
    );
  };

  const Outline = () => (
    <div class="outline">
      <button class="outline-toggle link" aria-expanded={outlineOpen()} onClick={() => { setOutlineOpen(!outlineOpen()); setHeadingOn(ed?.headingInView() ?? -1); }}><Icon name="chevron" /><span>Outline</span><span class="tag-count">{outlineList().length}</span></button>
      <Show when={outlineOpen()}>
        <Show when={outlineList().length} fallback={<p class="muted small outline-empty">Headings on this page show here.</p>}>
          <ol class="outline-list">
            <For each={outlineList()}>{(h, i) => <li class={`lvl${h.level}`}><button class="outline-link" classList={{ on: i() === headingOn() }} onClick={() => { ed?.scrollToHeading(i()); setHeadingOn(i()); }}>{h.text || "Untitled heading"}</button></li>}</For>
          </ol>
        </Show>
      </Show>
    </div>
  );

  const AddForm = (p: { level: number }) => (
    <li class="page-item page-new" style={{ "--level": p.level - 1 }}>
      <form class="page-new-form" onSubmit={(e) => { e.preventDefault(); const a = adding(); if (a?.title.trim()) { op({ kind: "add", title: a.title.trim(), parent: a.parent }); setAdding(null); setRailOpen(false); } }}>
        <input aria-label="New page title" placeholder="Page title" value={adding()?.title ?? ""} onInput={(e) => { const v = e.currentTarget.value; setAdding((a) => (a ? { ...a, title: v } : a)); }}
          onFocusOut={(e) => { if (!adding()?.title.trim() && !(e.relatedTarget as Element | null)?.closest?.(".page-new-form")) setAdding(null); }} />
      </form>
      <p class="muted small page-new-hint">Enter to add · Esc to cancel</p>
    </li>
  );

  const Tree = (p: { list: PageNode[]; level: number }): JSX.Element => (
    <For each={p.list}>{(pg, i) => {
      const on = () => pg.file === file();
      const sub = () => pg.pages.length > 0 || adding()?.parent === pg.file;
      // The rename's text is the session's (I8): a read never closes the input or loses what was typed.
      const typed = () => doc()?.typed.rename[pg.file];
      return (
        <li role="treeitem" aria-level={p.level} aria-selected={on()} aria-expanded={sub() ? true : undefined} class="page-item" data-file={pg.file}>
          <div class="page-row" classList={{ on: on() }} style={{ "--level": p.level - 1 }}>
            <Show when={renaming() === pg.file} fallback={
              <a class="page-link" href={`/docs?id=${encodeURIComponent(doc()?.id ?? "")}&file=${encodeURIComponent(pg.file)}`} aria-current={on() ? "page" : undefined} onClick={(e) => { e.preventDefault(); openPage(pg.file); }}>{s().pageTitle(key(), pg.file)}</a>
            }>
              <form class="page-rename-form" onSubmit={(e) => { e.preventDefault(); s().commitHeader(key()); setRenaming(null); }}>
                <input aria-label="Page title" value={typed() ?? s().pageTitle(key(), pg.file)} onInput={(e) => s().typeHeader(key(), { rename: e.currentTarget.value, file: pg.file })} onFocusOut={(e) => { if (e.currentTarget.isConnected) { s().commitHeader(key()); setRenaming(null); } }} />
              </form>
            </Show>
            <Show when={doc()?.folder && editable()}>
              <ActionMenu label={`Page actions for ${pg.title}`}>
                <button class="link" onClick={() => { setRenaming(pg.file); later(() => { const el = $<HTMLInputElement>(".page-rename-form input"); el?.focus(); el?.select(); }); }}>Rename</button>
                <Show when={restructurable()}>
                  <button class="link" onClick={() => { setAdding({ parent: pg.file, title: "" }); later(() => $<HTMLInputElement>(".page-new-form input")?.focus()); }}>Add subpage</button>
                  <button class="link" disabled={i() === 0} onClick={() => move(pg.file, -1)}>Move up</button>
                  <button class="link" disabled={i() === p.list.length - 1} onClick={() => move(pg.file, 1)}>Move down</button>
                  <button class="link danger menu-divider" disabled={pages().length < 2} onClick={() => setConfirming({ text: `Delete page “${pg.title}”? Its history stays.`, yes: "Delete page", run: () => op({ kind: "delete-page", file: pg.file }) })}>Delete page</button>
                </Show>
              </ActionMenu>
            </Show>
          </div>
          <Show when={on() && !panel()}><Outline /></Show>
          <Show when={sub()}><ul role="group" class="page-children"><Tree list={pg.pages} level={p.level + 1} /><Show when={adding()?.parent === pg.file}><AddForm level={p.level + 1} /></Show></ul></Show>
        </li>
      );
    }}</For>
  );

  const History = () => (
    <section class="history-panel" aria-labelledby="history-title">
      <button class="btn ghost small back-to-page" onClick={() => { setPanel(null); ed?.focus(); }}><Icon name="arrow" />Back to page</button>
      <h2 class="section-heading" id="history-title">History of {title()}</h2>
      <CompareForm label={draft() ? s().pageTitle(key(), draft()!.file) : title()} revisions={revs()} from={cFrom()} to={cTo()} setFrom={setCFrom} setTo={setCTo}
        onCompare={(f, t) => compare(f, t)} compared={compared()} onHide={() => setCompared(null)} diff={diff.loading ? undefined : diff()} name={compared()?.path ?? ""} />
      <Show when={!log.loading} fallback={<p class="muted small">Loading history…</p>}>
        <For each={log() ?? []}>{(x) => {
          const mine = () => !!draft()?.path && x.paths.includes(draft()!.path!);
          return (
            <div class="small document-history-row" classList={{ touches: mine() }}>
              <span class="history-pages">{x.paths.map((p) => p.split("/").pop()).join(", ")}</span><span class="muted">r{x.rev}</span><span class="history-author">@{x.author}</span><span class="history-message muted">{x.message}</span><span class="history-time muted">{ago(x.at)}</span>
              <Show when={x.rev && revBefore(x.rev)}><button class="btn ghost small" aria-label={`Changes in revision ${x.rev}`} onClick={() => compare(`r${revBefore(x.rev!)}`, `r${x.rev}`, mine() ? draft()!.path! : x.paths[0]!)}>Changes</button></Show>
              <Show when={mine() && x.rev && editable()}><button class="btn ghost small" aria-label={`Restore this page to revision ${x.rev}`} onClick={() => { op({ kind: "restore", file: draft()!.file, rev: x.rev! }); setPanel(null); }}>Restore</button></Show>
            </div>
          );
        }}</For>
      </Show>
    </section>
  );

  // Where the document is and where its history is, for editors and readers alike (ADR 0015: a conversion's earlier
  // history stays under the old path).
  const Details = () => {
    const d = doc()!;
    const log = () => (d.folder ? `mue doc-log ${d.folder} --document` : `mue doc-log ${d.path ?? ""}`);
    return (
      <section class="details-panel" aria-labelledby="details-title">
        <button class="btn ghost small back-to-page" onClick={() => { setPanel(null); ed?.focus(); }}><Icon name="arrow" />Back to page</button>
        <h2 class="section-heading" id="details-title">Details of {title()}</h2>
        <dl class="details-list">
          <dt>Location</dt><dd><code>{d.folder ? `${d.folder}/` : d.path}</code></dd>
          <dt>ID</dt><dd><code>{d.id ?? "none"}</code></dd>
          <dt>Pages</dt><dd>{d.folder ? <>{pages().length} <span class="muted">({pages().map((p) => p.file).join(", ")})</span></> : "One page"}</dd>
          <dt>History</dt><dd><code>{log()}</code></dd>
          <Show when={d.became}>{(b) => (
            <><dt>Earlier history</dt><dd class="details-became">Became a multi-page document in r{b().rev ?? "?"}; earlier history is under <code>{b().from}</code> · <code>mue doc-log {b().from}</code></dd></>
          )}</Show>
        </dl>
      </section>
    );
  };

  // A draft kept when its page or the whole document was deleted by someone else (option B, rule 3): Copy, Save as a
  // new document and Discard, in the workspace and in the Deleted-document view alike.
  const Orphans = () => (
    <For each={s().draftsOf(key()).filter((x) => x.orphan)}>{(o) => (
      <div class="conflict-row orphan-row" role="alert" data-orphan={o.file}>
        <p>{o.orphan!.by ? `Deleted by @${o.orphan!.by}` : "Deleted"}: your unsaved text on “{o.file}” is kept here.</p>
        <div class="actions">
          <button class="btn small" onClick={() => copy(o.text)}>Copy text</button>
          <button class="btn small" onClick={() => { const n = s().orphanToNew(o.key); if (n) navigate(`/docs?new=${encodeURIComponent(n.replace(/^new:/, ""))}`); }}>Save as a new document</button>
          <button class="btn small ghost" onClick={() => s().discardOrphan(o.key)}>Discard</button>
        </div>
      </div>
    )}</For>
  );

  const copy = (text: string) => void navigator.clipboard?.writeText(text);
  // A deleted document keeps its history, by the path it had: Restore brings it back (its ID too), and opening it
  // again reads it (option B, rule 4).
  const [gone, { refetch: refetchGone }] = createResource(() => (doc()?.deleted && doc()?.path ? doc()!.path : null), (p) => api<LogRow[]>("docs.log", {}, undefined, { path: p!, ...(doc()?.folder ? { document: "1" } : {}) }).catch(() => [] as LogRow[]));
  const [goneErr, setGoneErr] = createSignal("");
  const restoreGone = (rev: number) => {
    const d = doc();
    if (!d?.path) return;
    setGoneErr("");
    api("docs.restore", {}, { path: d.path, rev: `r${rev}` }).then(() => { s().open(d.id ? { id: d.id } : { path: d.path! }); void refetchGone(); }, (e) => setGoneErr(problemText(e)));
  };
  const ready = () => !!doc() && (doc()!.loaded || doc()!.isNew);

  return (
    <div ref={root} class="docs-workspace-root" data-status={status()} data-epoch={doc()?.epoch ?? 0} data-lock={doc()?.lock?.phase ?? ""} data-loaded={ready() ? "1" : "0"}
      onKeyDown={(e) => { if (e.key === "Escape") { if (closeDisclosure(e.target, root!)) { e.preventDefault(); return; } if (escape()) e.preventDefault(); } }}>
      <Show when={doc()?.deleted}>
        <div class="workspace plain"><div class="doc-main"><div class="plain-top"><button class="btn ghost small back-link" onClick={() => props.onLibrary()}><Icon name="arrow" />All docs</button></div>
          <div class="card"><h2 class="section-heading flush-top">{!gone.loading && !(gone() ?? []).length && !doc()!.deleted!.rev ? "Not found." : "Deleted document"}</h2><p class="muted">{doc()!.deleted!.by ? `@${doc()!.deleted!.by} deleted it` : "It was deleted"}{doc()!.deleted!.rev ? ` in r${doc()!.deleted!.rev}` : ""}. Its earlier revisions stay in the workspace history.</p></div>
          <Orphans />
          <Show when={(gone() ?? []).length}>
            <h3>History</h3>
            <For each={gone() ?? []}>{(x) => (
              <div class="small document-history-row"><span class="muted">r{x.rev}</span><span class="history-author">@{x.author}</span><span class="history-message muted">{x.message}</span><span class="history-time muted">{ago(x.at)}</span>
                <Show when={x.rev && !/^Delete/.test(x.message)}><button class="btn ghost small" aria-label={`Restore revision ${x.rev}`} onClick={() => restoreGone(x.rev!)}>Restore</button></Show>
              </div>
            )}</For>
            <Show when={goneErr()}><p class="error" role="alert">{goneErr()}</p></Show>
          </Show>
        </div></div>
      </Show>
      <Show when={!ready() && !doc()?.deleted}>
        <div class="workspace plain"><div class="doc-main"><Show when={doc()?.opError} fallback={<Empty text="Loading document…" />}>{(e) => <p class="error" role="alert">{e()}</p>}</Show></div></div>
      </Show>
      <div class="workspace" classList={{ "rail-open": railOpen(), "has-bar": editable() && !panel(), "no-rail": !!doc()?.isNew }} style={{ display: ready() && !doc()?.deleted ? undefined : "none" }}>
        <Show when={doc() && !doc()!.isNew}>
          <aside class="doc-rail" id="doc-rail" aria-label="Pages">
            <div class="rail-top"><button class="btn ghost small back-link" onClick={() => props.onLibrary()}><Icon name="arrow" />All docs</button><button class="btn ghost icon-btn rail-close" aria-label="Close pages" onClick={() => { setRailOpen(false); $<HTMLButtonElement>(".pages-toggle")?.focus(); }}><Icon name="close" /></button></div>
            <div class="rail-head eyebrow-text">Pages</div>
            <ul class="page-tree" role="tree" aria-label={`Pages of ${title()}`}>
              <Show when={doc()!.folder} fallback={<li class="page-item"><div class="page-row on"><span class="page-link" aria-current="page">{title()}</span></div><Show when={!panel()}><Outline /></Show></li>}>
                <Tree list={tree} level={1} />
              </Show>
              <Show when={adding() && !adding()!.parent}><AddForm level={1} /></Show>
            </ul>
            <Show when={restructurable() && !adding()}><button class="link add-page" onClick={() => { setAdding({ parent: null, title: "" }); later(() => $<HTMLInputElement>(".page-new-form input")?.focus()); }}><Icon name="plus" />Add page</button></Show>
            <Show when={!doc()!.folder && restructurable()}><p class="muted small rail-note">One page. Add a page to make this a multi-page document.</p></Show>
          </aside>
        </Show>
        <Show when={railOpen()}><div class="rail-backdrop" aria-hidden="true" onClick={() => setRailOpen(false)} /></Show>
        <div class="doc-main">
          <header class="doc-head">
            <div class="doc-head-row">
              <button class="btn ghost icon-btn phone-back" aria-label="All docs" onClick={() => props.onLibrary()}><Icon name="arrow" /></button>
              <div class="doc-title-wrap">
                <input class="doc-title" aria-label="Document title" placeholder="Untitled document" value={title()} readOnly={!doc()?.can.edit || !!doc()?.lock} spellcheck={true}
                  onInput={(e) => s().typeHeader(key(), { title: e.currentTarget.value })}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); s().commitHeader(key()); ed?.focus(); } }} onBlur={() => s().commitHeader(key())} />
              </div>
              <Show when={doc() && !doc()!.isNew}>
                <button class="btn ghost small pages-toggle" aria-expanded={railOpen()} aria-controls="doc-rail" onClick={() => setRailOpen(!railOpen())}><span class="pages-toggle-long">Pages · {file() ? s().pageTitle(key(), file()!) : ""}</span><span class="pages-toggle-short">Pages</span><Icon name="chevron" /></button>
              </Show>
              <div class="doc-head-end">
                <span class="save-status muted small" role="status" aria-live="polite">{statusText()}</span>
                <div class="doc-head-slot" data-slot="live" />
                {/* A New document's Raw too: front matter typed there is kept by its first save. */}
                <Show when={doc()}><button class="btn ghost small" aria-pressed={panel() === "raw"} onClick={() => setPanel(panel() === "raw" ? null : "raw")}>Raw</button></Show>
                <Show when={doc() && !doc()!.isNew}>
                  <ActionMenu label="Document actions">
                    <button class="link" onClick={() => { setPanel("history"); void refetchLog(); }}>History</button>
                    <button class="link" onClick={() => setPanel("details")}>Details</button>
                    <Show when={restructurable() && doc()!.folder && file() && file() !== "index.md"}><button class="link danger menu-divider" disabled={pages().length < 2} onClick={() => setConfirming({ text: `Delete page “${s().pageTitle(key(), file()!)}”? Its history stays.`, yes: "Delete page", run: () => op({ kind: "delete-page", file: file()! }) })}>Delete page</button></Show>
                    <Show when={doc()!.can.restructure || (!doc()!.folder && doc()!.can.edit)}><button class="link danger" aria-label={`Delete ${title()}`} onClick={() => setConfirming({ text: `Delete “${title()}”? It leaves Docs; its earlier revisions stay in the workspace history.`, yes: "Delete document", run: () => op({ kind: "delete-document" }) })}>Delete document</button></Show>
                  </ActionMenu>
                </Show>
              </div>
            </div>
            <div class="chips doc-tags">
              <For each={s().shownTags(key())}>{(t) => <span class="chip doc-tag"><Show when={groupOf(t) === COMPANY} fallback={<TagText tag={t} />}><A class="company-tag" href={`/rolodex?tag=${encodeURIComponent(t)}`} title="Their people in Rolodex"><TagText tag={t} /></A></Show><Show when={editable()}><button class="chip-x" aria-label={`Remove the tag ${t}`} onClick={() => removeTag(t)}><Icon name="close" /></button></Show></span>}</For>
              <Show when={editable()}>
                <Show when={tagDraft() !== null} fallback={<button class="chip add-tag" onClick={() => { setTagDraft(""); later(() => $<HTMLInputElement>(".tag-editor input")?.focus()); }}><Icon name="plus" />tag</button>}>
                  <form class="tag-editor" onSubmit={(e) => { e.preventDefault(); addTag(tagDraft() ?? ""); }}>
                    <input aria-label="Add a tag" placeholder="Add a tag" autocomplete="off" value={tagDraft() ?? ""} role="combobox" aria-expanded={suggestions().length > 0} aria-controls="tag-suggestions"
                      onInput={(e) => setTagDraft(e.currentTarget.value)} onFocusOut={(e) => { if ((e.relatedTarget as Element | null)?.closest?.(".tag-editor")) return; const t = tagDraft(); if (t?.trim()) addTag(t); else setTagDraft(null); }} />
                    <Show when={suggestions().length}>
                      <div class="menu-body tag-suggestions" id="tag-suggestions" role="listbox">
                        <For each={suggestions()}>{(t) => <button type="button" class="link" role="option" onMouseDown={(e) => e.preventDefault()} onClick={() => addTag(t)}><TagText tag={t} /></button>}</For>
                        <p class="muted small menu-note">Enter adds what you typed</p>
                      </div>
                    </Show>
                  </form>
                </Show>
              </Show>
            </div>
          </header>
          <Show when={confirming()}>{(c) => (
            <div class="confirm-row" role="alertdialog" aria-labelledby="confirm-text">
              <p id="confirm-text">{c().text}</p>
              <div class="actions"><button class="btn danger" ref={(el) => later(() => el.focus())} onClick={() => { c().run(); setConfirming(null); }}>{c().yes}</button><button class="btn ghost" onClick={() => setConfirming(null)}>Cancel</button></div>
            </div>
          )}</Show>
          <Show when={draft()?.conflict}>{(c) => (
            <div class="conflict-row" role="alert">
              <p>{c().theirsAuthor ? `@${c().theirsAuthor}` : "Someone"} changed this page in r{c().theirsRev}. Your draft is kept.</p>
              <div class="actions">
                <button class="btn small" onClick={() => compare(`r${c().ancestorRev}`, `r${c().theirsRev}`)}>Compare</button>
                <button class="btn small" onClick={() => s().resolveConflict(draft()!.key, "mine")}>Keep mine</button>
                <button class="btn small" onClick={() => s().resolveConflict(draft()!.key, "theirs")}>Take theirs</button>
                <button class="btn small" onClick={() => setPanel("raw")}>Resolve in Raw</button>
                <Show when={panel() === "raw"}><button class="btn small primary" onClick={() => s().resolveConflict(draft()!.key, { text: draft()!.text })}>Mark resolved</button></Show>
              </div>
            </div>
          )}</Show>
          <Show when={!doc()?.deleted}><Orphans /></Show>
          <Show when={draft()?.recovery}>{(r) => (
            <div class="conflict-row recovery-row" role="alert">
              <p>Another writer moved this file. The title and tags you changed in Raw were not saved{r().title ? `: “${r().title}”` : ""}{r().tags?.length ? ` [${r().tags!.join(", ")}]` : ""}.</p>
              <div class="actions">
                <button class="btn small" onClick={() => s().applyRecovery(draft()!.key)}>Apply title and tags</button>
                <button class="btn small" onClick={() => copy(r().front)}>Copy</button>
                <button class="btn small ghost" onClick={() => s().discardOrphan(draft()!.key)}>Discard</button>
              </div>
            </div>
          )}</Show>
          <For each={failedIntents()}>{(i) => (
            <div class="error intent-failed" role="alert"><span>{i.kind === "title" ? `The title “${i.value}”` : i.kind === "rename" ? `The page name “${i.value}”` : i.kind === "tag-add" ? `The tag ${i.value}` : i.kind === "tag-remove" ? `Removing the tag ${i.value}` : "A change"} was not saved: {i.error}</span>
              <button class="link" onClick={() => s().retryIntent(i.id)}>Retry</button> <button class="link" onClick={() => s().dropIntent(i.id)}>Dismiss</button></div>
          )}</For>
          <Show when={opMsg() || doc()?.opError}><div class="error" role="alert">{opMsg() || doc()?.opError}</div></Show>
          <Show when={editable() && !panel()}><FormatBar /></Show>
          <div class="canvas-wrap">
            <Show when={panel() === "history"}><History /></Show>
            <Show when={panel() === "details" && doc()}><Details /></Show>
            <Show when={panel() === "raw" && draft()}>
              <section class="raw-panel" aria-labelledby="raw-title">
                <div class="raw-head"><h2 class="section-heading" id="raw-title">Raw Markdown · {s().pageTitle(key(), draft()!.file)}</h2><button class="btn ghost small" onClick={() => setPanel(null)}>Back to the page</button></div>
                <p class="muted small">The page's file as it is stored, front matter included. Changes save as you type; the page shows them when you go back.</p>
                <label class="sr-only" for="raw-text">Raw Markdown</label>
                <textarea id="raw-text" class="code raw-text" spellcheck={false} readOnly={!editable()} value={draft()!.text}
                  onInput={(e) => s().edit(draft()!.key, e.currentTarget.value)} onBlur={() => { const d = draft(); if (d) s().requestSave(d.key); }} />
              </section>
            </Show>
            <div style={{ display: panel() ? "none" : undefined }}>
              <div class="canvas-slot" ref={canvasHost} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
