// The document editor (ported from the playground proposal's editor.js): a ProseMirror view over gfm.ts, one editor
// state per page so undo history stays with its page.
//
//   const ed = createDocEditor(mount, { onChange(path), onState(info), onSave(), onBlur(path), onLink(), editable })
//   ed.load(path, markdown)        make the page active; its earlier state is kept, brought to `markdown` (pageState)
//   ed.markdown(path?)             the page's Markdown, unchanged blocks byte for byte (gfm.ts)
//   ed.replace(path, markdown)     the session's new text for a page: a minimal transaction (minimalApply)
//   ed.run(command, arg)           a formatting-bar or slash-menu command (COMMANDS)
//   ed.info()                      what the formatting bar shows: marks, block type, list, table, code language, undo
//   ed.outline()                   the page's H1–H3; ed.headingInView(); ed.scrollToHeading(i)
import { baseKeymap, chainCommands, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { dropCursor } from "prosemirror-dropcursor";
import { gapCursor } from "prosemirror-gapcursor";
import { history, redo, redoDepth, undo, undoDepth } from "prosemirror-history";
import { InputRule, inputRules, textblockTypeInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import type { MarkType, Node as PMNode, NodeType, ResolvedPos } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, Plugin, PluginKey, TextSelection, type Command, type Transaction } from "prosemirror-state";
import { addColumnAfter, addRowAfter, CellSelection, deleteColumn, deleteRow, deleteTable, goToNextCell, tableEditing } from "prosemirror-tables";
import { Decoration, DecorationSet, EditorView, type NodeView } from "prosemirror-view";
import { align } from "../../domain/line-merge.ts";
import { forgetOrigin, keepOrigin, originOf, outline, parseMarkdown, safeHref, schema, serializeMarkdown, type Origin } from "./gfm.ts";

const n = schema.nodes, m = schema.marks;

// ---- Commands ----
const ancestor = (state: EditorState, pred: (node: PMNode) => boolean) => {
  const $f = state.selection.$from;
  for (let d = $f.depth; d > 0; d--) if (pred($f.node(d))) return { node: $f.node(d), depth: d, pos: $f.before(d) };
  return null;
};
const setBlock = (type: NodeType, attrs?: Record<string, unknown>): Command => (state, dispatch) => setBlockType(type, attrs)(state, dispatch);

/** Wrap in a list, change the kind of list in place, or lift out of it when the selection is already in that kind. */
function toggleList(type: NodeType, task = false): Command {
  return (state, dispatch) => {
    const item = ancestor(state, (x) => x.type === n.list_item);
    const list = item && state.selection.$from.node(item.depth - 1);
    if (list && list.type === type && (list.firstChild!.attrs["checked"] != null) === task) return liftListItem(n.list_item!)(state, dispatch);
    if (list && dispatch) {
      const tr = state.tr;
      const listPos = state.selection.$from.before(item.depth - 1);
      tr.setNodeMarkup(listPos, type, type === n.bullet_list ? { bullet: "-", tight: list.attrs["tight"] } : { order: 1, delim: ".", tight: list.attrs["tight"] });
      list.forEach((child, offset) => tr.setNodeMarkup(listPos + 1 + offset, null, { ...child.attrs, checked: task ? (child.attrs["checked"] ?? false) : null }));
      dispatch(tr.scrollIntoView());
      return true;
    }
    if (list) return true;
    if (!task) return wrapInList(type)(state, dispatch);
    return wrapInList(n.bullet_list!)(state, dispatch && ((tr: Transaction) => {
      const $f = tr.selection.$from;
      for (let d = $f.depth; d > 0; d--) if ($f.node(d).type === n.bullet_list) {
        const pos = $f.before(d);
        $f.node(d).forEach((child, offset) => tr.setNodeMarkup(pos + 1 + offset, null, { ...child.attrs, checked: false }));
        break;
      }
      dispatch(tr);
    }));
  };
}
const toggleWrap = (type: NodeType, attrs?: Record<string, unknown>): Command => (state, dispatch) =>
  ancestor(state, (x) => x.type === type) ? lift(state, dispatch) : wrapIn(type, attrs)(state, dispatch);

function insertBlock(node: PMNode): Command {
  return (state, dispatch) => {
    if (dispatch) {
      const { $from } = state.selection;
      const empty = $from.parent.isTextblock && !$from.parent.content.size && $from.depth >= 1;
      const tr = empty ? state.tr.replaceRangeWith($from.before(), $from.after(), node) : state.tr.replaceSelectionWith(node);
      // The caret goes into the new block (a table's first cell), or after it (a divider).
      let at: number | null = null;
      tr.doc.descendants((x, pos) => { if (at == null && x === node) at = pos; return at == null; });
      const start: number = at ?? tr.mapping.map(empty ? $from.before() : $from.pos);
      const inside = Math.min(node.isLeaf ? start + node.nodeSize : start + 1, tr.doc.content.size);
      const sel = TextSelection.findFrom(tr.doc.resolve(inside), 1) ?? TextSelection.near(tr.doc.resolve(inside));
      dispatch(tr.setSelection(sel).scrollIntoView());
    }
    return true;
  };
}
function newTable(): PMNode {
  const cell = (type: "table_header" | "table_cell", text?: string) => n[type]!.create(null, text ? schema.text(text) : null);
  const row = (type: "table_header" | "table_cell", text?: string) => n["table_row"]!.create(null, [cell(type, text), cell(type, text), cell(type, text)]);
  return n["table"]!.create(null, [row("table_header", "Column"), row("table_cell"), row("table_cell")]);
}
function setCodeInfo(info: string): Command {
  return (state, dispatch) => {
    const $f = state.selection.$from;
    const found = ancestor(state, (x) => x.type === n.code_block) ?? ($f.parent.type === n.code_block ? { node: $f.parent, pos: $f.before() } : null);
    if (!found) return false;
    if (dispatch) dispatch(state.tr.setNodeMarkup(found.pos, null, { ...found.node.attrs, info }));
    return true;
  };
}
function markRange($pos: ResolvedPos, type: MarkType) {
  const { parent, parentOffset } = $pos;
  const start = parent.childAfter(parentOffset);
  const at = start.node && type.isInSet(start.node.marks) ? start : parent.childBefore(parentOffset);
  if (!at.node || !type.isInSet(at.node.marks)) return null;
  const mark = type.isInSet(at.node.marks)!;
  let startIndex = at.index, from = $pos.start() + at.offset, endIndex = startIndex + 1, to = from + at.node.nodeSize;
  while (startIndex > 0 && mark.isInSet(parent.child(startIndex - 1).marks)) { startIndex--; from -= parent.child(startIndex).nodeSize; }
  while (endIndex < parent.childCount && mark.isInSet(parent.child(endIndex).marks)) { to += parent.child(endIndex).nodeSize; endIndex++; }
  return { from, to, href: mark.attrs["href"] as string };
}
/** Link the selection (or the word at the caret) to `href`; "" removes the link. A `javascript:` or other unsafe target is refused (safeHref). */
function setLink(href: string): Command {
  return (state, dispatch) => {
    const { from, to, empty, $from } = state.selection;
    const link = m.link!;
    if (href && !safeHref(href)) return false;
    if (!href) {
      const range = empty ? markRange($from, link) : { from, to };
      if (!range) return false;
      if (dispatch) dispatch(state.tr.removeMark(range.from, range.to, link));
      return true;
    }
    if (empty) {
      const range = markRange($from, link);
      if (range) { if (dispatch) dispatch(state.tr.removeMark(range.from, range.to, link).addMark(range.from, range.to, link.create({ href }))); return true; }
      if (dispatch) dispatch(state.tr.insert(from, schema.text(href, [link.create({ href })])));
      return true;
    }
    if (dispatch) dispatch(state.tr.addMark(from, to, link.create({ href })));
    return true;
  };
}

export const COMMANDS: Record<string, (arg?: string) => Command> = {
  undo: () => undo,
  redo: () => redo,
  paragraph: () => setBlock(n.paragraph!),
  h1: () => setBlock(n.heading!, { level: 1 }),
  h2: () => setBlock(n.heading!, { level: 2 }),
  h3: () => setBlock(n.heading!, { level: 3 }),
  bold: () => toggleMark(m.strong!),
  italic: () => toggleMark(m.em!),
  strike: () => toggleMark(m.strike!),
  code: () => toggleMark(m.code!),
  link: (href) => setLink(href ?? ""),
  bullet: () => toggleList(n.bullet_list!),
  ordered: () => toggleList(n.ordered_list!),
  task: () => toggleList(n.bullet_list!, true),
  quote: () => toggleWrap(n.blockquote!),
  callout: (kind) => toggleWrap(n.callout!, { kind: kind || "NOTE" }),
  codeblock: () => setBlock(n.code_block!, { info: "", fence: "```" }),
  table: () => insertBlock(newTable()),
  divider: () => insertBlock(n.horizontal_rule!.create()),
  "row-add": () => addRowAfter,
  "row-delete": () => deleteRow,
  "col-add": () => addColumnAfter,
  "col-delete": () => deleteColumn,
  "table-delete": () => deleteTable,
  lang: (info) => setCodeInfo(info ?? ""),
};

// ---- The slash menu: filterable, arrows and Enter, Escape closes ----
export const SLASH_ITEMS = [
  { id: "h1", label: "Heading 1", hint: "#", keys: "heading title h1" },
  { id: "h2", label: "Heading 2", hint: "##", keys: "heading h2 subtitle" },
  { id: "h3", label: "Heading 3", hint: "###", keys: "heading h3" },
  { id: "bullet", label: "Bulleted list", hint: "-", keys: "bullet list unordered" },
  { id: "ordered", label: "Numbered list", hint: "1.", keys: "numbered ordered list" },
  { id: "task", label: "Checklist", hint: "[ ]", keys: "checklist task todo check" },
  { id: "quote", label: "Quote", hint: ">", keys: "quote blockquote" },
  { id: "callout", label: "Callout", hint: "[!NOTE]", keys: "callout note tip warning alert" },
  { id: "codeblock", label: "Code block", hint: "```", keys: "code block fence snippet" },
  { id: "table", label: "Table", hint: "| |", keys: "table grid rows columns" },
  { id: "divider", label: "Divider", hint: "---", keys: "divider rule line hr" },
];
type SlashItem = (typeof SLASH_ITEMS)[number];
type SlashState = { active: false } | { active: true; from: number; query: string; index: number };
const slashKey = new PluginKey<SlashState>("slash");
const matches = (q: string) => SLASH_ITEMS.filter((i) => !q || `${i.label} ${i.keys}`.toLowerCase().split(/\s+/).some((w) => w.startsWith(q.toLowerCase())) || i.label.toLowerCase().includes(q.toLowerCase()));
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

function slashPlugin(menuHost: HTMLElement) {
  return new Plugin<SlashState>({
    key: slashKey,
    state: {
      init: () => ({ active: false }),
      apply(tr, prev, _old, state) {
        const meta = tr.getMeta(slashKey) as SlashState | undefined;
        if (meta) return meta;
        if (!prev.active) return prev;
        const from = tr.mapping.map(prev.from);
        const { $from, empty } = state.selection;
        if (!empty || $from.pos <= from || $from.parent !== state.doc.resolve(from).parent) return { active: false };
        const text = state.doc.textBetween(from, $from.pos, "\n");
        if (!text.startsWith("/") || (/\s/.test(text.slice(1)) && !matches(text.slice(1)).length)) return { active: false };
        const query = text.slice(1);
        return { active: true, from, query, index: query === prev.query ? prev.index : 0 };
      },
    },
    props: {
      handleTextInput(view, from, to, text) {
        if (text !== "/" || slashKey.getState(view.state)!.active) return false;
        const $f = view.state.doc.resolve(from);
        if (!$f.parent.isTextblock || $f.parent.type.spec.code) return false;
        const before = $f.parent.textBetween(0, $f.parentOffset, "\n", "\n");
        if (before && !/\s$/.test(before)) return false;
        view.dispatch(view.state.tr.insertText("/", from, to).setMeta(slashKey, { active: true, from, query: "", index: 0 }));
        return true;
      },
      handleKeyDown(view, event) {
        const st = slashKey.getState(view.state)!;
        if (!st.active) return false;
        const items = matches(st.query);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          const index = (st.index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % Math.max(items.length, 1);
          view.dispatch(view.state.tr.setMeta(slashKey, { ...st, index }));
          return true;
        }
        if (event.key === "Enter" && items.length) { chooseSlash(view, items[st.index]); return true; }
        if (event.key === "Escape") { view.dispatch(view.state.tr.setMeta(slashKey, { active: false })); return true; }
        return false;
      },
    },
    view: (view) => {
      const menu = document.createElement("div");
      menu.className = "slash-menu menu-body";
      menu.setAttribute("role", "listbox");
      menu.setAttribute("aria-label", "Insert a block");
      menu.hidden = true;
      menuHost.append(menu);
      menu.addEventListener("mousedown", (e) => {
        const b = (e.target as HTMLElement).closest<HTMLElement>("[data-slash]");
        if (!b) return;
        e.preventDefault();
        chooseSlash(view, SLASH_ITEMS.find((i) => i.id === b.dataset["slash"]));
      });
      const draw = () => {
        const st = slashKey.getState(view.state)!;
        if (!st.active || !view.editable) { menu.hidden = true; return; }
        const items = matches(st.query);
        menu.innerHTML = (items.length ? items.map((i, k) => `<button type="button" class="link slash-item${k === st.index ? " on" : ""}" role="option" aria-selected="${k === st.index}" data-slash="${i.id}" tabindex="-1"><span>${i.label}</span><span class="muted small slash-hint">${escapeHtml(i.hint)}</span></button>`).join("")
          : `<p class="muted small menu-note">No blocks match “${escapeHtml(st.query)}”.</p>`)
          + `<p class="muted small menu-note slash-foot">↑ ↓ to choose · Enter to insert · Esc to close</p>`;
        menu.hidden = false;
        const at = view.coordsAtPos(st.from), host = menuHost.getBoundingClientRect();
        const below = innerHeight - at.bottom;
        menu.style.left = `${Math.max(0, Math.min(at.left - host.left, host.width - 260))}px`;
        if (below < 280 && at.top > below) { menu.style.top = ""; menu.style.bottom = `${host.bottom - at.top + 6}px`; }
        else { menu.style.bottom = ""; menu.style.top = `${at.bottom - host.top + 6}px`; }
        menu.querySelector(".on")?.scrollIntoView({ block: "nearest" });
      };
      return { update: draw, destroy: () => menu.remove() };
    },
  });
}
function chooseSlash(view: EditorView, item: SlashItem | undefined) {
  const st = slashKey.getState(view.state)!;
  if (!item || !st.active) return;
  view.dispatch(view.state.tr.delete(st.from, view.state.selection.from).setMeta(slashKey, { active: false }));
  COMMANDS[item.id]!()(view.state, view.dispatch, view);
  view.focus();
}

// ---- Input rules: # ## ###, - and *, 1., >, [ ] and [x], ``` ----
function rules() {
  return inputRules({ rules: [
    textblockTypeInputRule(/^(#{1,3})\s$/, n.heading!, (match) => ({ level: match[1]!.length })),
    wrappingInputRule(/^\s*([-*])\s$/, n.bullet_list!, (match) => ({ bullet: match[1] })),
    wrappingInputRule(/^(\d+)\.\s$/, n.ordered_list!, (match) => ({ order: +match[1]! }), (match, node) => node.childCount + (node.attrs["order"] as number) === +match[1]!),
    wrappingInputRule(/^>\s$/, n.blockquote!),
    new InputRule(/^\[( |x)\]\s$/, (state, match, start, end) => {
      const item = ancestor(state, (x) => x.type === n.list_item);
      if (item) return state.tr.delete(start, end).setNodeMarkup(item.pos, null, { ...item.node.attrs, checked: match[1] === "x" });
      const tr = state.tr.delete(start, end);
      const range = tr.doc.resolve(tr.mapping.map(start)).blockRange();
      if (!range) return null;
      return tr.wrap(range, [{ type: n.bullet_list!, attrs: { bullet: "-", tight: true } }, { type: n.list_item!, attrs: { checked: match[1] === "x" } }]);
    }),
    textblockTypeInputRule(/^```([\w+-]*)\s$/, n.code_block!, (match) => ({ info: match[1] ?? "", fence: "```" })),
  ] });
}

// ---- The empty page's hint ----
const placeholder = () => new Plugin({
  props: {
    decorations(state) {
      const doc = state.doc;
      if (doc.childCount !== 1 || doc.firstChild!.type !== n.paragraph || doc.firstChild!.content.size) return null;
      return DecorationSet.create(doc, [Decoration.node(0, doc.firstChild!.nodeSize, { class: "is-empty", "data-placeholder": "Start writing, or type / for headings, lists, tables and more" })]);
    },
  },
});

// ---- A task item's checkbox ----
class TaskItemView implements NodeView {
  dom: HTMLLIElement;
  contentDOM: HTMLDivElement;
  private box: HTMLInputElement;
  constructor(private node: PMNode, view: EditorView, getPos: () => number | undefined) {
    this.dom = document.createElement("li");
    this.box = document.createElement("input");
    this.box.type = "checkbox";
    this.box.contentEditable = "false";
    this.box.setAttribute("aria-label", "Done");
    this.box.addEventListener("mousedown", (e) => e.preventDefault());
    this.box.addEventListener("click", (e) => {
      const pos = getPos();
      if (!view.editable || pos === undefined) { e.preventDefault(); return; }
      view.dispatch(view.state.tr.setNodeMarkup(pos, null, { ...this.node.attrs, checked: !this.node.attrs["checked"] }));
    });
    this.contentDOM = document.createElement("div");
    this.contentDOM.className = "task-body";
    this.dom.append(this.box, this.contentDOM);
    this.update(node);
  }
  update(node: PMNode) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    const task = node.attrs["checked"] != null;
    this.dom.className = task ? "task" : "";
    this.box.hidden = !task;
    this.box.checked = !!node.attrs["checked"];
    this.dom.dataset["checked"] = String(!!node.attrs["checked"]);
    return true;
  }
  stopEvent(e: Event) { return e.target === this.box; }
  ignoreMutation(mut: MutationRecord | { type: "selection"; target: Node }) { return mut.target === this.box || (mut.type === "attributes" && mut.target === this.dom); }
}

/**
 * The transaction that turns `st`'s document into `markdown`'s, block for block: the common top-level blocks at the
 * start and the end stay (the same node objects), the middle is replaced, and the document's source record is rebuilt
 * from the new parse, so serializing gives exactly `markdown`. The old parse's record is given back (no leak). Not in
 * the undo history: it is the stored text arriving, not an edit.
 */
export function minimalApply(st: EditorState, markdown: string): Transaction {
  const parsed = parseMarkdown(markdown);
  const fresh = originOf(parsed);
  const a: PMNode[] = [], b: PMNode[] = [];
  st.doc.forEach((x) => a.push(x));
  parsed.forEach((x) => b.push(x));
  // The blocks aligned by the one LCS (domain/line-merge.ts), each block keyed by its content; every run of changed
  // blocks between kept ones is one replace step, applied from the end so earlier positions stay valid.
  const key = (x: PMNode) => JSON.stringify(x.toJSON());
  const runs: { from: number; to: number; nodes: PMNode[] }[] = [];
  let pos = 0, nb = 0, open: { from: number; to: number; nodes: PMNode[] } | null = null;
  for (const l of align(a.map(key), b.map(key))) {
    if (l.kind === "same") { open = null; pos += a[l.old! - 1]!.nodeSize; nb++; continue; }
    if (!open) runs.push((open = { from: pos, to: pos, nodes: [] }));
    if (l.kind === "del") { pos += a[l.old! - 1]!.nodeSize; open.to = pos; } else open.nodes.push(b[nb++]!);
  }
  const tr = st.tr;
  for (const r of runs.reverse()) tr.replaceWith(r.from, r.to, r.nodes);
  // The new document's blocks are the kept old nodes and the new middle ones; each takes its source from the new parse.
  const kept: PMNode[] = [];
  tr.doc.forEach((x) => kept.push(x));
  const old = st.doc.attrs["origin"] as number | null;
  let origin: number | null = null;
  if (fresh && kept.length === b.length) {
    const record: Origin = new Map();
    kept.forEach((x, i) => record.set(x, fresh.get(b[i]!)!));
    origin = keepOrigin(record);
  }
  forgetOrigin(parsed);
  if (old !== null) forgetOrigin(st.doc);
  for (const key of ["leading", "trailing", "eol"]) tr.setDocAttribute(key, parsed.attrs[key]);
  tr.setDocAttribute("origin", origin);
  return tr.setMeta("addToHistory", false);
}

export interface EditorInfo {
  path: string | null; focused: boolean;
  marks: { bold: boolean; italic: boolean; strike: boolean; code: boolean; link: boolean };
  link: string; block: string; list: "bullet" | "ordered" | "task" | null; quote: boolean; callout: string | null;
  table: boolean; lang: string | null; canUndo: boolean; canRedo: boolean; empty: boolean;
}

export interface DocEditorOptions {
  onChange?: (path: string | null) => void;
  onState?: (info: EditorInfo) => void;
  onSave?: () => void;
  onBlur?: (path: string | null) => void;
  onLink?: () => void;
  editable?: boolean;
}

export type DocEditor = ReturnType<typeof createDocEditor>;

/**
 * A page's state for the session's `markdown`: the kept one when it already says that, else the kept one with only the
 * changed blocks replaced (minimalApply, out of undo), else a new one. A kept state is never shown over newer text.
 */
export function pageState(kept: EditorState | undefined, markdown: string, create: (markdown: string) => EditorState): EditorState {
  if (!kept) return create(markdown);
  if (serializeMarkdown(kept.doc) === markdown) return kept;
  return kept.apply(minimalApply(kept, markdown));
}

export function createDocEditor(mount: HTMLElement, opts: DocEditorOptions = {}) {
  const host = document.createElement("div");
  host.className = "doc-editor-host";
  mount.append(host);
  const states = new Map<string, EditorState>();
  let active: string | null = null, editable = opts.editable !== false;
  // A split list item keeps being a task (unticked) when the one it came from was.
  const splitTask: Command = (state, dispatch) => {
    const item = ancestor(state, (x) => x.type === n.list_item);
    return splitListItem(n.list_item!, item && item.node.attrs["checked"] != null ? { checked: false } : { checked: null })(state, dispatch);
  };
  // The slash menu comes first: while it is open, Enter, arrows and Escape are its own.
  const plugins = () => [
    slashPlugin(host),
    rules(),
    keymap({
      "Mod-z": undo, "Shift-Mod-z": redo, "Mod-y": redo,
      "Mod-b": toggleMark(m.strong!), "Mod-i": toggleMark(m.em!), "Mod-e": toggleMark(m.code!), "Mod-Shift-x": toggleMark(m.strike!),
      "Mod-k": () => { opts.onLink?.(); return true; },
      "Mod-s": () => { opts.onSave?.(); return true; },
      "Mod-Alt-1": setBlock(n.heading!, { level: 1 }), "Mod-Alt-2": setBlock(n.heading!, { level: 2 }), "Mod-Alt-3": setBlock(n.heading!, { level: 3 }), "Mod-Alt-0": setBlock(n.paragraph!),
      Enter: splitTask,
      Tab: chainCommands(goToNextCell(1), sinkListItem(n.list_item!), () => false),
      "Shift-Tab": chainCommands(goToNextCell(-1), liftListItem(n.list_item!), () => false),
      "Shift-Enter": (state, dispatch) => { if (dispatch) dispatch(state.tr.replaceSelectionWith(n.hard_break!.create()).scrollIntoView()); return true; },
    }),
    keymap(baseKeymap),
    history(),
    gapCursor(),
    dropCursor({ color: "var(--blue)" }),
    tableEditing(),
    placeholder(),
  ];
  const view: EditorView = new EditorView(host, {
    state: EditorState.create({ schema }),
    editable: () => editable,
    nodeViews: { list_item: (node, v, getPos) => new TaskItemView(node, v, getPos) },
    attributes: { class: "md doc doc-canvas", role: "textbox", "aria-multiline": "true", "aria-label": "Page content", spellcheck: "true" },
    dispatchTransaction(tr) {
      const next = view.state.apply(tr);
      view.updateState(next);
      if (active) states.set(active, next);
      if (tr.docChanged) opts.onChange?.(active);
      queueInfo();
    },
  });
  view.dom.addEventListener("focus", () => queueInfo());
  view.dom.addEventListener("blur", () => { opts.onBlur?.(active); queueInfo(); });
  let infoQueued = false;
  function queueInfo() {
    if (infoQueued) return;
    infoQueued = true;
    requestAnimationFrame(() => { infoQueued = false; opts.onState?.(info()); });
  }
  function info(): EditorInfo {
    const st = view.state, { $from, from, to, empty } = st.selection;
    const has = (type: MarkType) => (empty ? !!type.isInSet(st.storedMarks || $from.marks()) : st.doc.rangeHasMark(from, to, type));
    const parent = $from.parent;
    const block = parent.type === n.heading ? `h${parent.attrs["level"]}` : parent.type === n.code_block ? "code" : "paragraph";
    const item = ancestor(st, (x) => x.type === n.list_item);
    const list = item ? $from.node(item.depth - 1) : null;
    const code = parent.type === n.code_block ? parent : null;
    return {
      path: active, focused: view.hasFocus(),
      marks: { bold: has(m.strong!), italic: has(m.em!), strike: has(m.strike!), code: has(m.code!), link: has(m.link!) },
      link: empty ? markRange($from, m.link!)?.href ?? "" : "",
      block,
      list: list ? (list.type === n.ordered_list ? "ordered" : list.firstChild!.attrs["checked"] != null ? "task" : "bullet") : null,
      quote: !!ancestor(st, (x) => x.type === n.blockquote),
      callout: (ancestor(st, (x) => x.type === n.callout)?.node.attrs["kind"] as string | undefined) ?? null,
      table: !!ancestor(st, (x) => x.type === n["table"]) || st.selection instanceof CellSelection,
      lang: code ? (code.attrs["info"] as string).split(/\s/)[0]! : null,
      canUndo: undoDepth(st) > 0, canRedo: redoDepth(st) > 0,
      empty: st.doc.childCount === 1 && !st.doc.firstChild!.content.size,
    };
  }
  const stateFor = (markdown: string) => EditorState.create({ schema, doc: parseMarkdown(markdown), plugins: plugins() });
  const empty = () => schema.node("doc", null, [n.paragraph!.create()]);
  return {
    view, host,
    /**
     * Make `path` the active page with the session's `markdown`: its state from an earlier visit (caret, selection,
     * undo) brought to that text by a minimal transaction, so a live read that changed it while away is shown.
     */
    load(path: string, markdown: string) {
      states.set(path, pageState(states.get(path), markdown, stateFor));
      active = path;
      view.updateState(states.get(path)!);
      queueInfo();
    },
    /**
     * Apply new Markdown to a page (the session's text after a merge, a restore, a live read or Raw) as a minimal
     * transaction: only the top-level blocks that changed are replaced, so the caret and selection map through it,
     * untouched blocks keep their bytes, and the view redraws only what changed. Nothing to apply is no transaction.
     */
    replace(path: string, markdown: string) {
      const st = states.get(path), next = pageState(st, markdown, stateFor);
      if (next === st) return;
      states.set(path, next);
      if (path === active) view.updateState(next);
      queueInfo();
    },
    has: (path: string) => states.has(path),
    markdown: (path: string | null = active) => serializeMarkdown((path && states.get(path)?.doc) || empty()),
    get active() { return active; },
    // Only on a change: setProps writes the state's selection back to the DOM, over a click the view has not read yet.
    setEditable(on: boolean) { if (editable === on) return; editable = on; view.setProps({}); queueInfo(); },
    focus() { view.focus(); },
    run(name: string, arg?: string) {
      const cmd = COMMANDS[name]?.(arg);
      if (!cmd) return false;
      const done = cmd(view.state, view.dispatch, view);
      view.focus();
      return done;
    },
    info,
    outline: () => outline(view.state.doc),
    /** The heading whose section is in view: the last one above a line near the top of the viewport. */
    headingInView() {
      const list = outline(view.state.doc);
      const line = Math.min(innerHeight * 0.3, 260);
      let current = list.length ? 0 : -1;
      // At the end of the page, the last heading that shows counts as the one in view.
      const atEnd = scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
      list.forEach((h, i) => { const dom = view.nodeDOM(h.pos) as HTMLElement | null; if (dom && dom.getBoundingClientRect().top <= (atEnd ? innerHeight - 40 : line)) current = i; });
      return current;
    },
    scrollToHeading(i: number) {
      const h = outline(view.state.doc)[i];
      if (!h) return;
      const dom = view.nodeDOM(h.pos) as HTMLElement | null;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, h.pos + 1 + h.text.length)));
      view.focus();
      dom?.scrollIntoView({ block: "start" });
    },
    destroy() { for (const st of states.values()) forgetOrigin(st.doc); view.destroy(); host.remove(); },
  };
}
