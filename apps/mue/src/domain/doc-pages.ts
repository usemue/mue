// The page model of a multi-page document, the one reading of a file's front matter (parseDoc) and the one splitter
// (splitFront), shared by the server (content.ts, doc-verbs.ts) and the Docs session (web/doc-session.ts, which imports
// splitFront only: the web never reads YAML). Both use one boundary rule (FRONT), which accepts CRLF.
// A document is a folder: `index.md` holds front matter only (id, title, tags, and `pages:`, a tree of `{ file, pages? }`
// relative to the folder) and each page is its own `.md` with `title:` only.
import { isAlias, isMap, isScalar, isSeq, parseDocument, parse as parseYaml, stringify as toYaml, visit, YAMLSeq, type YAMLMap } from "yaml";

export interface PageEntry { file: string; pages?: PageEntry[] }
/** A page as `docs.document` returns it. */
export interface PageNode { path: string; file: string; title: string; missing: boolean; text: string | null; pages: PageNode[] }

/** How deep `pages:` may nest (a page, its subpage, …). */
export const MAX_PAGE_DEPTH = 8;
/** How many pages one document may list. */
export const MAX_PAGES = 500;

/** `problem`: why the front matter could not be read (then `meta` is empty); a write refuses such a file. */
export interface Doc { id: string | null; title: string; tags: string[]; body: string; meta: Record<string, unknown>; problem: string | null }

/**
 * The front matter boundary: `---` on the first line, then the YAML, then `---` on a line of its own. Line endings
 * are `\n` or `\r\n`. An empty front matter (`---` then `---`) is front matter too.
 */
const FRONT = /^---\r?\n(?:([\s\S]*?)\r?\n)??---(?:\r?\n|$)/;
/** How the server writes front matter: no folding, flow collections as people type them (`[a, b]`). */
const YAML_OUT = { lineWidth: 0, flowCollectionPadding: false } as const;

/** A file's front matter region (with both `---` lines and the line break after them, or "") and the rest, by bytes. */
export function splitFront(text: string): { front: string; body: string } {
  const m = FRONT.exec(text);
  return m ? { front: m[0], body: text.slice(m[0].length) } : { front: "", body: text };
}

/**
 * The one way a front-matter region and a body are put back together (option B, rule 5): front matter whose closing
 * `---` lost its line break gets one before a body, in the file's line ending, so a body never starts on that line.
 */
export function joinFront(front: string, body: string): string {
  return front && body && !front.endsWith("\n") ? front + (front.includes("\r\n") ? "\r\n" : "\n") + body : front + body;
}

/**
 * The one reading of a file's front matter. Its `meta` is never cyclic: a YAML alias can make a value contain itself,
 * which no response could serialize, so such front matter reads as unreadable, like invalid YAML.
 */
export function parseDoc(path: string, text: string): Doc {
  const m = FRONT.exec(text);
  let meta: Record<string, unknown> = {};
  let problem: string | null = null;
  if (m) {
    try {
      const v = parseYaml(m[1] ?? "");
      meta = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch (e) {
      problem = `the front matter is not valid YAML (${(e as Error).message.split("\n")[0]})`;
    }
    try {
      JSON.stringify(meta);
    } catch {
      meta = {};
      problem = "the front matter is cyclic (a YAML alias refers to a value that contains it)";
    }
  }
  const body = m ? text.slice(m[0].length) : text;
  const heading = /^#\s+(.+)$/m.exec(body)?.[1];
  return {
    id: typeof meta["id"] === "string" ? meta["id"] : null,
    title: typeof meta["title"] === "string" ? meta["title"] : heading ?? path.split("/").pop()!.replace(/\.md$/, ""),
    tags: Array.isArray(meta["tags"]) ? meta["tags"].map(String) : [],
    body,
    meta,
    problem,
  };
}

/** Front matter rendered as YAML, then the body as given. Only for a file the server makes or the CLI's `--title`/`--tags`. */
export const renderDoc = (meta: Record<string, unknown>, body: string): string => `---\n${toYaml(meta).trimEnd()}\n---\n${body}`;

/** The file's dominant line ending: CRLF when most of its line breaks are. */
export const lineEnding = (text: string): "\n" | "\r\n" => {
  const crlf = text.split("\r\n").length - 1;
  return crlf > 0 && crlf * 2 >= text.split("\n").length - 1 ? "\r\n" : "\n";
};

/**
 * The file with some front matter keys set (`undefined` removes one), the rest of it byte for byte: the YAML is edited
 * as a document, so other keys, their order and comments stay, and the body is untouched. A file with no front matter
 * gets one. The caller refuses front matter that does not parse (`parseDoc(...).problem`) before calling this.
 */
/**
 * Set an index.md's `pages:` tree in place: each entry still listed keeps its YAML node, so another writer's comment or
 * custom field on it stays, wherever the entry moves; only new entries are written afresh (gate 31 #6). Every other
 * byte of the front matter is kept as `setFront` keeps it.
 */
export function setPages(text: string, tree: PageEntry[]): string {
  const m = FRONT.exec(text);
  const body = m ? text.slice(m[0].length) : text;
  const eol = lineEnding(m ? m[0] : text);
  const doc = parseDocument(m?.[1] ?? "");
  if (!doc.contents) doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
  // Each entry by file. A page list with YAML anchors or aliases never comes here: page ops refuse it (option B,
  // rule 1, `pagesAliased`).
  const old = new Map<string, YAMLMap>();
  const collect = (seq: unknown) => {
    if (!isSeq(seq)) return;
    for (const it of seq.items) {
      if (!isMap(it)) continue;
      const f = it.get("file");
      if (typeof f === "string" && !old.has(f)) { old.set(f, it); collect(it.get("pages", true)); }
    }
  };
  collect(doc.get("pages", true));
  const fill = (seq: YAMLSeq, list: PageEntry[]): void => {
    seq.items = list.map((e) => {
      const node = old.get(e.file) ?? (doc.createNode({ file: e.file }) as YAMLMap);
      old.delete(e.file);
      if (e.pages?.length) {
        const had: unknown = node.get("pages", true);
        const kids = isSeq(had) ? had : new YAMLSeq();
        if (kids !== had) node.set("pages", kids);
        fill(kids, e.pages);
      } else {
        // No subpages now: a list it had is emptied, never removed, so a comment on it stays (gate 35 #5).
        // Any other value (`pages: null # comment`) is left as written (gate 36 #6).
        const had: unknown = node.get("pages", true);
        if (isSeq(had)) had.items = [];
      }
      return node;
    });
  };
  const had: unknown = doc.get("pages", true);
  const top = isSeq(had) ? had : new YAMLSeq();
  if (top !== had) doc.set("pages", top);
  fill(top, tree);
  const yaml = doc.toString(YAML_OUT).replace(/\n$/, "");
  return `---\n${yaml}\n---\n`.replace(/\n/g, eol) + body;
}

/**
 * Apply tag adds and removes to the front matter in place (gate 36 #5): a list of tags keeps its items, their comments
 * and its style; removed ones go, added ones are appended. With no list there yet, `current` plus the adds is written.
 */
export function editTags(text: string, current: string[], add: string[], remove: string[]): string {
  const m = FRONT.exec(text);
  const body = m ? text.slice(m[0].length) : text;
  const eol = lineEnding(m ? m[0] : text);
  const doc = parseDocument(m?.[1] ?? "");
  if (!doc.contents) doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
  const drop = new Set(remove);
  const had: unknown = doc.get("tags", true);
  // An empty list (`tags: []`) holds nothing to keep: written afresh, as a list with no tags yet.
  if (isSeq(had) && had.items.length) {
    had.items = had.items.filter((it) => !(isScalar(it) && drop.has(String(it.value))));
    const present = new Set(had.items.map((it) => (isScalar(it) ? String(it.value) : "")));
    for (const t of add) if (t.trim() && !drop.has(t) && !present.has(t)) { had.items.push(doc.createNode(t)); present.add(t); }
  } else {
    doc.set("tags", [...new Set([...current.filter((t) => !drop.has(t)), ...add.filter((t) => t.trim() && !drop.has(t))])]);
  }
  const yaml = doc.toString(YAML_OUT).replace(/\n$/, "");
  return `---\n${yaml}\n---\n`.replace(/\n/g, eol) + body;
}

/**
 * Whether front matter carries YAML the server cannot edit exactly: a comment, an anchor or an alias anywhere, YAML
 * that would not be written back as the same bytes, or tags that are not a list of plain values (option B, rules 1 and
 * 6). A title, tag or page change on it is refused (`front_matter_annotated`): it is edited in
 * Raw, which saves any bytes.
 */
export function frontAnnotated(text: string): boolean {
  const m = FRONT.exec(text);
  if (!m) return false;
  const doc = parseDocument(m[1] ?? "");
  // Not YAML at all: refused as such (front_matter_invalid), by the checks that read it.
  if (doc.errors.length) return false;
  if (doc.commentBefore || doc.comment) return true;
  // Written back, it must be the same bytes: a number YAML would round or reformat (9007199254740993, 0x1F), a folded
  // or block scalar, an unindented list are refused, never rewritten (gate 38 #4).
  const src = (m[1] ?? "").replace(/\r\n/g, "\n").replace(/\s+$/, "");
  if (src && doc.toString(YAML_OUT).replace(/\s+$/, "") !== src) return true;
  // Tags a delta can edit: a list of plain values, or none (gate 38 #5, #10: `tags: legacy`, `tags: [{label: x}]`).
  const tags: unknown = doc.get("tags", true);
  if (tags !== undefined && !(isScalar(tags) && tags.value === null) && !(isSeq(tags) && tags.items.every((it) => isScalar(it) && (typeof it.value === "string" || typeof it.value === "number")))) return true;
  let found = false;
  visit(doc, (_k, n) => {
    const x = n as { anchor?: string; comment?: string | null; commentBefore?: string | null };
    if (isAlias(n) || ((isMap(n) || isSeq(n) || isScalar(n)) && (x.anchor || x.comment || x.commentBefore))) { found = true; return visit.BREAK; }
    return undefined;
  });
  return found;
}

export function setFront(text: string, set: Record<string, unknown>): string {
  const m = FRONT.exec(text);
  const body = m ? text.slice(m[0].length) : text;
  const eol = lineEnding(m ? m[0] : text);
  const doc = parseDocument(m?.[1] ?? "");
  if (!doc.contents) doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
  for (const [k, v] of Object.entries(set)) {
    if (v === undefined) doc.delete(k);
    else doc.set(k, v);
  }
  const yaml = doc.toString(YAML_OUT).replace(/\n$/, "");
  const fm = yaml === "{}" || yaml === "" ? "" : `${yaml}\n`;
  return `---\n${fm}---\n`.replace(/\n/g, eol) + body;
}

/**
 * The file with `id` inserted as the first front matter key, every other byte kept: a document that has no ID yet.
 * A file with no front matter gets one that holds only the ID.
 */
export function insertId(text: string, id: string): string {
  const m = FRONT.exec(text);
  const eol = lineEnding(text);
  if (!m) return `---${eol}id: ${id}${eol}---${eol}${text}`;
  const first = /^---\r?\n/.exec(text)![0];
  return `${first}id: ${id}${first.slice(3)}${text.slice(first.length)}`;
}

/** `index.md` is the document's manifest: no page file may be named so, at any level. */
export const reservedPage = (file: string): boolean => file.split("/").pop() === "index.md";

/** A page file that is not a relative `.md` path inside the document's folder. */
const badFile = (file: string): boolean => !file.endsWith(".md") || file.length > 300 || file.split("/").some((s) => !s || s === "." || s === ".." || s.startsWith(".git"));

/**
 * Why a `pages:` value is not a manifest the server stores, or null: every entry `{ file, pages? }` with a relative
 * `.md` path, no file twice, at most MAX_PAGE_DEPTH deep and MAX_PAGES long. Front matter is never cyclic here:
 * parseDoc reads a YAML alias cycle as unreadable front matter.
 */
export function pagesProblem(pages: unknown): string | null {
  const seen = new Set<string>();
  const walk = (v: unknown, depth: number): string | null => {
    if (!Array.isArray(v)) return "pages: must be a list of { file, pages }";
    if (depth > MAX_PAGE_DEPTH) return `pages: nests deeper than ${MAX_PAGE_DEPTH} levels`;
    for (const e of v) {
      if (!e || typeof e !== "object" || Array.isArray(e) || typeof (e as PageEntry).file !== "string") return "pages: every entry needs a file";
      const file = (e as PageEntry).file;
      if (badFile(file)) return `pages: ${file} is not a .md path inside the document's folder`;
      if (reservedPage(file)) return `pages: ${file} is reserved for the document's index`;
      if (seen.has(file)) return `pages: lists ${file} twice`;
      seen.add(file);
      if (seen.size > MAX_PAGES) return `pages: lists more than ${MAX_PAGES} pages`;
      const kids = (e as PageEntry).pages;
      if (kids !== undefined && kids !== null) {
        const p = walk(kids, depth + 1);
        if (p) return p;
      }
    }
    return null;
  };
  return walk(pages, 1);
}

/**
 * The `pages:` tree of an index.md's front matter, keeping only well-formed entries. A stored manifest the server
 * would refuse now (too deep, a file twice, a path outside the folder) still reads: what is wrong is left out,
 * never followed, so neither a request nor the startup reindex can be poisoned by it.
 */
export function pageEntries(meta: Record<string, unknown>): PageEntry[] {
  const seen = new Set<string>();
  const walk = (v: unknown, depth: number): PageEntry[] => {
    if (!Array.isArray(v) || depth > MAX_PAGE_DEPTH) return [];
    return v.flatMap((e) => {
      if (!e || typeof e !== "object" || typeof (e as PageEntry).file !== "string" || seen.size >= MAX_PAGES) return [];
      const file = (e as PageEntry).file;
      if (seen.has(file) || badFile(file) || reservedPage(file)) return [];
      seen.add(file);
      const kids = walk((e as PageEntry).pages, depth + 1);
      return [{ file, ...(kids.length ? { pages: kids } : {}) }];
    });
  };
  return walk(meta["pages"], 1);
}

/** Every file of a page tree, depth first. */
export const flatFiles = (tree: PageEntry[]): string[] => tree.flatMap((e) => [e.file, ...flatFiles(e.pages ?? [])]);
/** Every page of a read document, depth first. */
export const flatten = (tree: PageNode[]): PageNode[] => tree.flatMap((p) => [p, ...flatten(p.pages)]);

// ---- page-list changes (the server's docs.pages verb; the web sends only the intent) -------------------------------

export const slugify = (s: string): string => s.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "");

/**
 * A file name not yet taken (`rollout.md`, then `rollout-2.md`, …). `stem` may carry a subfolder (`architecture/x`).
 * `index.md` is the manifest's at every level, so a page named Index is `index-2.md`.
 */
export function freeFile(taken: ReadonlySet<string>, stem: string): string {
  const s = stem.replace(/\/$/, "") || "page";
  let file = `${s}.md`, n = 2;
  while (taken.has(file) || reservedPage(file)) file = `${s}-${n++}.md`;
  return file;
}

function locate(tree: PageEntry[], file: string): { list: PageEntry[]; i: number } | null {
  for (let i = 0; i < tree.length; i++) {
    if (tree[i]!.file === file) return { list: tree, i };
    const inner = locate(tree[i]!.pages ?? [], file);
    if (inner) return inner;
  }
  return null;
}

/** Whether `file` is listed anywhere in the tree. */
export const listed = (tree: PageEntry[], file: string): boolean => locate(tree, file) !== null;

/**
 * Add `file` after the page `after`, else as the last subpage of `parent`, else at the end of the top level. Null when
 * an anchor names a page the tree no longer lists.
 */
export function addEntry(tree: PageEntry[], file: string, at: { parent?: string | null; after?: string | null }): PageEntry[] | null {
  const next = structuredClone(tree);
  if (at.after) {
    const a = locate(next, at.after);
    if (!a) return null;
    a.list.splice(a.i + 1, 0, { file });
  } else if (at.parent) {
    const p = locate(next, at.parent);
    if (!p) return null;
    p.list[p.i]!.pages = [...(p.list[p.i]!.pages ?? []), { file }];
  } else next.push({ file });
  return next;
}

/** The subfolder stem a new page's file takes: a subpage sits in a folder named after its parent (`architecture/x`). */
export const pageStem = (title: string, parent: string | null | undefined): string => (parent ? `${parent.replace(/\.md$/, "")}/` : "") + (slugify(title) || "page");

export type MoveTo = { before: string } | { after: string } | { into: string };

/**
 * Move a page (with its subpages) before or after another, or to the end of another's subpages. Null when either page
 * is not listed; "noop" when it is no move (onto itself, into its own subpages, or where it already is).
 */
export function moveEntry(tree: PageEntry[], file: string, to: MoveTo): PageEntry[] | null | "noop" {
  const over = "before" in to ? to.before : "after" in to ? to.after : to.into;
  if (!locate(tree, file) || !locate(tree, over)) return null;
  if (file === over) return "noop";
  const next = structuredClone(tree);
  const from = locate(next, file)!;
  const entry = from.list[from.i]!;
  if (locate(entry.pages ?? [], over)) return "noop";
  from.list.splice(from.i, 1);
  const target = locate(next, over)!;
  if ("into" in to) target.list[target.i]!.pages = [...(target.list[target.i]!.pages ?? []), entry];
  else target.list.splice(target.i + ("after" in to ? 1 : 0), 0, entry);
  return JSON.stringify(next) === JSON.stringify(tree) ? "noop" : next;
}

/** Remove a page and its subpages: the new tree and the removed files (none when it is not listed). */
export function removeEntry(tree: PageEntry[], file: string): { tree: PageEntry[]; removed: string[] } {
  const next = structuredClone(tree);
  const at = locate(next, file);
  if (!at) return { tree: next, removed: [] };
  const [entry] = at.list.splice(at.i, 1);
  return { tree: next, removed: flatFiles([entry!]) };
}
