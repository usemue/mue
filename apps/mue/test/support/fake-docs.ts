// The model test's fake server (plan r4, step 5): an in-memory repository with numbered commits that follows the Docs
// verbs' semantics (I2 verbatim writes and `stored`, I3 receipts, I4 verbs at HEAD with bases, I6 one ID, save binding,
// moved_to). It merges with the same mergeDoc as the server, which test/merge-safety.test.ts holds to git merge-file.
// Every commit records its author and kind, so the oracle can tell another writer's change from the user's own.
// test/doc-session.test.ts also runs seeds against the real server (RealDocs) behind the same `Docs` interface.
import {
  addEntry, flatFiles, freeFile, insertId, lineEnding, moveEntry, pageEntries, pageStem, parseDoc, editTags, frontAnnotated, removeEntry, renderDoc, setFront, setPages, slugify, splitFront, type MoveTo, type PageNode,
} from "../../src/domain/doc-pages.ts";
import { mergeDoc } from "../../src/domain/line-merge.ts";
import type { DocPayload, LaneAnswer, Problem } from "../../src/web/doc-session.ts";

export type Result = { ok: any } | { refused: Problem };
export interface CommitInfo { rev: number; author: string; kind: string; paths: string[] }

/** What the model test drives: the routes the session calls, the other writer, and reads of what is stored. */
export interface Docs {
  call(route: string, body: Record<string, any>): Promise<Result>;
  other: {
    edit(path: string, fn: (text: string) => string): Promise<number | null>;
    convert(path: string): Promise<number | null>;
    deletePage(index: string, file: string): Promise<number | null>;
    deleteDoc(index: string): Promise<number | null>;
    reuse(path: string, text: string): Promise<number | null>;
    addPage(index: string, title: string): Promise<number | null>;
    move(from: string, to: string): Promise<number | null>;
    moveFolder(from: string, to: string): Promise<number | null>;
    recreate(path: string, text: string): Promise<number | null>;
  };
  head(): Promise<Map<string, string>>;
  textAt(path: string, rev: number): Promise<string | null>;
  log(): Promise<CommitInfo[]>;
  createdPerKey(): Map<string, number>;
}

const problem = (status: number, code: string, extra: Record<string, unknown> = {}): { refused: Problem } => ({ refused: { status, code, title: code, ...extra } });

export class FakeDocs implements Docs {
  commits: { rev: number; files: Map<string, string>; author: string; kind: string; paths: string[] }[] = [];
  receipts = new Map<string, LaneAnswer>();
  created = new Map<string, number>();
  #ids = 0;
  constructor(initial: Record<string, string>) {
    this.commits.push({ rev: 1, files: new Map(Object.entries(initial)), author: "seed", kind: "seed", paths: Object.keys(initial) });
    for (const [p, t] of Object.entries(initial)) if (!parseDoc(p, t).problem) this.indexed.set(p, parseDoc(p, t).id);
    this.#identify();
  }

  /** The server's startup backfill (content.ts identifyDocuments): every docs/ document gets its own ID, in one commit. */
  #identify(): void {
    const seen = new Set<string>();
    const changes: Record<string, string> = {};
    for (const [path, text] of [...this.headFiles].filter(([p]) => p.startsWith("docs/") && p.endsWith(".md")).sort(([a], [b]) => a.localeCompare(b))) {
      if (this.documentOf(path)) continue;
      const d = parseDoc(path, text);
      if (d.problem) continue;
      if (d.id && !seen.has(d.id)) { seen.add(d.id); continue; }
      const id = this.newId();
      seen.add(id);
      changes[path] = d.id ? setFront(text, { id }) : insertId(text, id);
    }
    if (Object.keys(changes).length) this.#commit(changes, "mue", "backfill");
  }
  get headFiles() { return this.commits.at(-1)!.files; }
  get rev() { return this.commits.at(-1)!.rev; }
  newId() { return `doc_fake${++this.#ids}`; }

  async head() { return new Map(this.headFiles); }
  async textAt(path: string, rev: number) { return this.commits.find((c) => c.rev === rev)?.files.get(path) ?? null; }
  async log() { return this.commits.map(({ rev, author, kind, paths }) => ({ rev, author, kind, paths })); }
  createdPerKey() { return this.created; }

  #at(rev: number) { return [...this.commits].reverse().find((c) => c.rev <= rev)?.files ?? new Map<string, string>(); }
  /** doc_index's ID per path: front matter that does not parse keeps the one it had (content.ts reindex, gate #9). */
  indexed = new Map<string, string | null>();
  idOf(path: string, text: string): string | null {
    const d = parseDoc(path, text);
    return d.problem ? this.indexed.get(path) ?? null : d.id;
  }
  /** IDs no docs/ file holds any more (the server's doc_ids_retired): only a restore gives one back. */
  retired = new Set<string>();
  #heldIds(): Set<string> {
    return new Set([...this.indexed].filter(([p, id]) => id && p.startsWith("docs/")).map(([, id]) => id!));
  }
  #commit(changes: Record<string, string | null>, author: string, kind: string): number {
    const before = this.#heldIds();
    if (kind !== "restore") {
      for (const [p, t] of Object.entries(changes)) {
        const id = t !== null && p.startsWith("docs/") ? parseDoc(p, t).id : null;
        if (id && this.retired.has(id) && !before.has(id)) throw problem(409, "doc_id_retired", { path: p, id });
      }
    }
    for (const [p, t] of Object.entries(changes)) {
      if (t === null) this.indexed.delete(p);
      else if (!parseDoc(p, t).problem) this.indexed.set(p, parseDoc(p, t).id);
    }
    const files = new Map(this.headFiles);
    const paths: string[] = [];
    for (const [p, t] of Object.entries(changes)) {
      if ((files.get(p) ?? null) === t) continue;
      paths.push(p);
      if (t === null) files.delete(p);
      else files.set(p, t);
    }
    if (!paths.length) return this.rev;
    this.commits.push({ rev: this.rev + 1, files, author, kind, paths });
    const after = this.#heldIds();
    for (const id of before) if (!after.has(id)) this.retired.add(id);
    for (const id of after) this.retired.delete(id);
    return this.rev;
  }
  #last(path: string): { rev: number | null; author: string | null } {
    let prev: string | undefined;
    let found: { rev: number; author: string } | null = null;
    for (const c of this.commits) {
      const t = c.files.get(path);
      if (t !== prev) found = { rev: c.rev, author: c.author };
      prev = t;
    }
    return found ?? { rev: null, author: null };
  }

  isIndex(path: string, text: string | null | undefined) { return path.endsWith("/index.md") && text != null && Array.isArray(parseDoc(path, text).meta["pages"]); }
  documentOf(path: string, files = this.headFiles): string | null {
    if (!path.endsWith(".md") || path.endsWith("/index.md")) return null;
    const parts = path.split("/");
    for (let i = parts.length - 1; i >= 1; i--) {
      const index = `${parts.slice(0, i).join("/")}/index.md`;
      const t = files.get(index);
      if (this.isIndex(index, t) && flatFiles(pageEntries(parseDoc(index, t!).meta)).includes(parts.slice(i).join("/"))) return index;
    }
    return null;
  }
  holders(id: string): string[] {
    return [...this.headFiles].filter(([p, t]) => p.endsWith(".md") && this.idOf(p, t) === id && !this.documentOf(p)).map(([p]) => p).sort();
  }

  /** The real server's withId (I2): verbatim except an ID inserted or repaired. */
  #withId(path: string, text: string, existing: string | null, page: boolean): string {
    const d = parseDoc(path, text);
    if (d.problem || page) return text;
    if (existing && d.id && d.id !== existing) throw problem(422, "doc_id");
    const id = existing ?? d.id ?? this.newId();
    if (d.id === id) return text;
    const inserted = "id" in d.meta ? setFront(text, { id }) : insertId(text, id);
    return parseDoc(path, inserted).id === id ? inserted : renderDoc({ ...d.meta, id }, splitFront(text).body);
  }
  #idTaken(changes: Record<string, string | null>): boolean {
    const after = new Map(this.headFiles);
    for (const [p, t] of Object.entries(changes)) t === null ? after.delete(p) : after.set(p, t);
    for (const [p, t] of Object.entries(changes)) {
      if (t === null || !p.endsWith(".md") || this.documentOf(p, after)) continue;
      const id = this.idOf(p, t);
      const before = this.headFiles.get(p);
      if (!id || (before !== undefined && !this.documentOf(p) && this.idOf(p, before) === id)) continue;
      if ([...after].some(([q, u]) => q !== p && q.endsWith(".md") && !this.documentOf(q, after) && this.idOf(q, u) === id)) return true;
    }
    return false;
  }

  /** `docs.document` as the real server answers it. */
  payload(path: string): DocPayload {
    const files = this.headFiles;
    const text = files.get(path)!;
    const d = parseDoc(path, text);
    const folder = this.isIndex(path, text) ? path.slice(0, -"/index.md".length) : null;
    const nodes = (tree: ReturnType<typeof pageEntries>): PageNode[] => tree.map((e) => {
      const p = `${folder}/${e.file}`;
      const t = files.get(p) ?? null;
      return { path: p, file: e.file, title: t !== null ? parseDoc(p, t).title : e.file.replace(/\.md$/, ""), missing: t === null, text: t, pages: nodes(e.pages ?? []) };
    });
    const pages = folder ? nodes(pageEntries(d.meta)) : [{ path, file: path.split("/").pop()!, title: d.title, missing: false, text, pages: [] }];
    // An ID two files hold names neither, as the server reads it (gate 35 #2).
    const own = d.problem ? this.idOf(path, text) : d.id;
    const id = own && this.holders(own).length > 1 ? null : own;
    return { path, folder, rev: this.rev, id, became: folder ? this.#became(path) : null, title: folder && typeof d.meta["title"] !== "string" ? folder.split("/").pop()! : d.title, tags: d.tags, text, pages, can: { edit: true, restructure: path.startsWith("docs/") } };
  }
  #lane(path: string, rev: number, merged: boolean, theirs: LaneAnswer["theirs"] = null, writeId?: string): LaneAnswer {
    const stored = this.headFiles.get(path)!;
    const d = parseDoc(path, stored);
    const page = !!this.documentOf(path);
    // As the server answers: an index.md with no title shows its folder's name; the file's revision before this write.
    const title = this.isIndex(path, stored) && typeof d.meta["title"] !== "string" ? path.split("/").at(-2)! : d.title;
    // A write that changed nothing made no commit: no prior (gate 34 #1).
    const made = this.commits.find((c) => c.rev === rev)?.paths.includes(path);
    const prior = made ? this.commits.filter((c) => c.rev < rev && c.paths.includes(path)).at(-1)?.rev ?? null : null;
    const a: LaneAnswer = { path, id: page ? null : d.id, rev, stored, parsed: { title, tags: page ? [] : d.tags }, merged, theirs, prior };
    if (writeId) this.receipts.set(writeId, a);
    return a;
  }
  #find(b: Record<string, any>): { path: string; folder: string | null } | { refused: Problem } {
    let path: string;
    if (b["id"]) {
      const h = this.holders(b["id"]);
      if (!h.length) return problem(404, "deleted", { id: b["id"] });
      if (h.length > 1) return problem(409, "doc_id_ambiguous", { paths: h });
      path = h[0]!;
    } else {
      path = String(b["path"] ?? "");
      if (!path.endsWith(".md")) path = `${path}/index.md`;
      else if (!this.isIndex(path, this.headFiles.get(path))) path = this.documentOf(path) ?? path;
    }
    if (!this.headFiles.has(path)) return problem(404, "not_found");
    if (!b["id"] && b["base_rev"]) {
      const base = Number(String(b["base_rev"]).replace(/^r/, ""));
      if (this.commits.some((c) => c.rev > base && c.paths.includes(path) && (!c.files.has(path) || !this.#at(c.rev - 1).has(path)))) return problem(409, "page_deleted", { path });
    }
    return { path, folder: this.isIndex(path, this.headFiles.get(path)) ? path.slice(0, -"/index.md".length) : null };
  }
  /** Option B, rule 2, as the server: by ID, from a revision at which the document's file was elsewhere: refused. */
  #moved(b: Record<string, any>, f: { path: string; folder: string | null }): Result | null {
    if (!b["id"]) return null;
    const revs = [b["base_rev"], ...Object.values(b["bases"] ?? {}), ...Object.values(b["seen"] ?? {})]
      .map((v) => (typeof v === "number" ? v : /^r?(\d+)$/.exec(String(v ?? ""))?.[1])).filter((v) => v !== undefined && v !== null).map(Number);
    if (!revs.length) return null;
    const then = this.#at(Math.min(...revs)).get(f.path);
    if (then !== undefined && this.isIndex(f.path, then) === !!f.folder && parseDoc(f.path, then).id === b["id"]) return null;
    return problem(409, "document_moved", { path: f.path });
  }
  #movedTo(path: string, base?: number): { path: string; index: string; file: string; id: string | null } | null {
    const index = `${path.slice(0, -3)}/index.md`;
    if (!this.isIndex(index, this.headFiles.get(index))) return null;
    const addsOrDeletes = (c: (typeof this.commits)[number]) => c.paths.includes(path) && (!c.files.has(path) || !this.#at(c.rev - 1).has(path));
    let conv: (typeof this.commits)[number] | undefined;
    if (base !== undefined) {
      // The first add or delete of the path since the base is the conversion; a reuse after it is fine (gate 9 #5).
      conv = this.commits.find((c) => c.rev > base && addsOrDeletes(c));
      if (!conv || conv.files.has(path) || !conv.paths.includes(index)) return null;
    } else {
      if (this.headFiles.has(path)) return null;
      conv = [...this.commits].reverse().find((c) => c.paths.includes(path));
      if (!conv || conv.files.has(path) || !conv.paths.includes(index)) return null;
    }
    const file = freeFile(new Set(), path.split("/").pop()!.slice(0, -3));
    if (!flatFiles(pageEntries(parseDoc(index, this.headFiles.get(index)!).meta)).includes(file)) return null;
    if (!this.#intact(`${path.slice(0, -3)}/${file}`, conv.rev)) return null;
    return { path: `${path.slice(0, -3)}/${file}`, index, file, id: parseDoc(index, this.headFiles.get(index)!).id };
  }
  /** No commit after `rev` added or deleted `path` (the same file since then). */
  #intact(path: string, rev: number): boolean {
    return !this.commits.some((c) => c.rev > rev && c.paths.includes(path) && (!c.files.has(path) || !this.#at(c.rev - 1).has(path)));
  }
  /** The conversion that made this folder: the single file it was (`docs.document`'s `became`). */
  #became(index: string): { rev: number; from: string; page: string | null; since: number | null } | null {
    const from = `${index.slice(0, -"/index.md".length)}.md`;
    const c = this.commits.find((x) => x.paths.includes(index) && x.paths.includes(from) && !x.files.has(from) && x.files.has(index) && !this.#at(x.rev - 1).has(index));
    if (!c) return null;
    const first = freeFile(new Set(), from.split("/").pop()!.slice(0, -3));
    const made = this.commits.filter((x) => x.rev < c.rev && x.files.has(from) && !this.#at(x.rev - 1).has(from)).at(-1);
    return { rev: c.rev, from, since: made?.rev ?? null, page: this.#intact(`${index.slice(0, -"/index.md".length)}/${first}`, c.rev) ? first : null };
  }
  /** title_changed when the title (and tags, with `tags`) at HEAD differ from what they were at `base`. */
  #titleChanged(path: string, base: unknown, tags: boolean): { refused: Problem } | null {
    if (!base) return null;
    const at = this.#at(Number(String(base).replace(/^r/, "")));
    const single = path.endsWith("/index.md") ? `${path.slice(0, -"/index.md".length)}.md` : null;
    const [wasPath, was] = at.has(path) || !single ? [path, at.get(path)] : [single, at.get(single)];
    const now = this.headFiles.get(path);
    if (now === undefined) return null;
    // Not there at the base (moved under its ID): cannot be checked, refused (the server's rule, gate 19 #3).
    if (was === undefined) return problem(409, "title_changed", { path, current: { title: parseDoc(path, now).title, tags: parseDoc(path, now).tags }, ...this.#last(path) });
    const shown = (p: string, t: string) => (this.isIndex(p, t) && typeof parseDoc(p, t).meta["title"] !== "string" ? p.split("/").at(-2)! : parseDoc(p, t).title);
    const [a, c] = [parseDoc(wasPath, was), parseDoc(path, now)];
    return shown(wasPath, was) !== shown(path, now) || (tags && JSON.stringify(a.tags) !== JSON.stringify(c.tags)) ? problem(409, "title_changed", { path, current: { title: shown(path, now), tags: c.tags }, ...this.#last(path) }) : null;
  }
  #deletedBy(path: string) {
    const del = [...this.commits].reverse().find((c) => c.paths.includes(path) && !c.files.has(path));
    return del ? { deleted: { rev: del.rev, author: del.author } } : {};
  }
  #stale(path: string, base: unknown): boolean {
    const n = Number(String(base ?? "").replace(/^r/, ""));
    return (this.#at(n).get(path) ?? null) !== (this.headFiles.get(path) ?? null);
  }
  /** Deleted and made again since `base` (same bytes or not): another file (gate 4 #1). */
  #reborn(path: string, base: unknown): boolean {
    if (base === undefined || base === null || base === "") return false;
    const n = Number(String(base ?? "").replace(/^r/, ""));
    return this.#at(n).has(path) && this.headFiles.has(path) && !this.#intact(path, n);
  }

  async call(route: string, b: Record<string, any>): Promise<Result> {
    try {
      const r = this.#call(route, b);
      // The server's target_moved names the destination's bytes and revision as verified (gate 24 #1).
      if ("refused" in r && r.refused.code === "target_moved") {
        const to = r.refused["moved_to"] as { path: string };
        return { refused: { ...r.refused, moved_to: { ...to, rev: this.commits.at(-1)?.rev ?? 0, text: this.headFiles.get(to.path) ?? null } } };
      }
      return r;
    } catch (e) {
      if (e && typeof e === "object" && "refused" in e) return e as Result;
      throw e;
    }
  }

  #call(route: string, b: Record<string, any>): Result {
    switch (route) {
      case "docs.receipt": return this.#receipt(b);
      case "docs.document": return this.#document(b);
      case "docs.write": return this.#write(b);
      case "docs.create": return this.#create(b);
      case "docs.meta": return this.#meta(b);
      case "docs.pages": return this.#pages(b, "me");
      case "docs.restore": return this.#restore(b);
      case "docs.delete": return this.#delete(b);
    }
    throw new Error(`fake: no route ${route}`);
  }

  #receipt(b: Record<string, any>): Result {
    const r = this.receipts.get(b["write_id"]);
    return r ? { ok: { ...r, replayed: true } } : problem(404, "not_committed");
  }

  #document(b: Record<string, any>): Result {
    if (b["id"]) {
      const f = this.#find(b);
      if ("refused" in f) return f.refused.code === "deleted" ? { refused: { ...f.refused, at_rev: this.commits.at(-1)?.rev ?? 0 } } : f;
      return { ok: this.payload(f.path) };
    }
    const f = this.#find(b);
    if ("refused" in f) {
      const moved = this.#movedTo(String(b["path"]));
      return moved ? problem(404, "not_found", { moved_to: moved }) : f;
    }
    return { ok: this.payload(f.path) };
  }

  #write(b: Record<string, any>): Result {
    const files = this.headFiles;
    if (this.receipts.has(b["write_id"])) return { ok: { ...this.receipts.get(b["write_id"])!, replayed: true } };
    const path: string = b["path"];
    const base = Number(String(b["base_rev"]).replace(/^r/, ""));
    const refused = this.#writeRefusal(b, path, base);
    if (refused) return refused;
    const current = files.get(path) ?? null;
    const existing = current !== null && !this.documentOf(path) ? this.idOf(path, current) : null;
    let text = this.#withId(path, b["text"], existing, !!this.documentOf(path));
    let merged = false;
    let theirs: LaneAnswer["theirs"] = null;
    if (this.#stale(path, base)) {
      const ancestor = this.#at(base).get(path) ?? "";
      const m = mergeDoc(ancestor, current ?? "", text);
      const last = this.#last(path);
      if (m === null) return problem(409, "stale_base", { path, current: current ?? "", ...last });
      text = m;
      merged = true;
      theirs = last;
    }
    if (this.#idTaken({ [path]: text })) return problem(409, "doc_id_taken");
    const rev = this.#commit({ [path]: text }, "me", "save");
    return { ok: this.#lane(path, rev, merged, theirs, b["write_id"]) };
  }

  #writeRefusal(b: Record<string, any>, path: string, base: number): Result | null {
    const files = this.headFiles;
    // Save binding (I6).
    if (b["doc_id"]) {
      const h = this.holders(b["doc_id"]);
      if (!h.length) return problem(409, "page_deleted", { document_deleted: true, at_rev: this.rev, ...this.#deletedBy(path) });
      if (files.has(path) && !h.includes(path) && !this.documentOf(path)) {
        const moved = this.#movedTo(path, base);
        if (moved && moved.id === b["doc_id"]) return problem(409, "target_moved", { moved_to: { path: moved.path, file: moved.file, id: moved.id }, parsed: { title: parseDoc(path, b["text"]).title, tags: parseDoc(path, b["text"]).tags } });
        // The server's rule (gate 20 #6, 21 #1): its ID moved to one single file is followed below; else gone.
        if (h.length !== 1 || this.isIndex(h[0]!, files.get(h[0]!))) return problem(409, "page_deleted", this.#deletedBy(path));
      }
      const holder0 = h.find((x) => x === path || (x.endsWith("/index.md") && path.startsWith(x.slice(0, -"index.md".length)))) ?? (h.length === 1 ? h[0]! : null);
      // A single file converted since: its body is the first page, never the manifest (gate #2).
      if (!files.has(path) && holder0 && this.isIndex(holder0, files.get(holder0)) && !path.startsWith(holder0.slice(0, -"index.md".length))) {
        const moved = this.#movedTo(path, base);
        if (moved && moved.id === b["doc_id"]) {
          const d = parseDoc(path, b["text"]);
          return problem(409, "target_moved", { moved_to: { path: moved.path, file: moved.file, id: moved.id }, parsed: { title: d.title, tags: d.tags } });
        }
        return problem(409, "page_deleted", this.#deletedBy(path));
      }
      const holder = h.find((x) => x === path || (x.endsWith("/index.md") && path.startsWith(x.slice(0, -"index.md".length)))) ?? (h.length === 1 ? h[0]! : null);
      if (!holder) return problem(409, "doc_id_ambiguous", { paths: h });
      // The server's rule: a page under a manifest that does not parse is refused, never sent to the manifest.
      if (holder !== path && holder.endsWith("/index.md") && path.startsWith(holder.slice(0, -"index.md".length)) && !this.isIndex(holder, files.get(holder))) return problem(409, "manifest_unreadable", { path: holder });
      let resolved: string | null = holder;
      if (this.isIndex(holder, files.get(holder))) {
        const folder = holder.slice(0, -"index.md".length);
        resolved = b["file"] === "index.md" && path === holder ? holder : flatFiles(pageEntries(parseDoc(holder, files.get(holder)!).meta)).includes(b["file"]) ? folder + b["file"] : null;
      }
      if (!resolved || !files.has(resolved)) return problem(409, "page_deleted", this.#deletedBy(path));
      // The same file since the base (gate 2 #10).
      if (resolved === path && !this.#intact(path, base)) return problem(409, "page_deleted", this.#deletedBy(path));
      if (resolved !== path) {
        const d = parseDoc(path, b["text"]);
        return problem(409, "target_moved", { moved_to: { path: resolved, file: holder.endsWith("/index.md") ? b["file"] : resolved.split("/").pop(), id: b["doc_id"] }, parsed: { title: d.title, tags: d.tags } });
      }
    } else if (b["expect_no_id"]) {
      if (!files.has(path)) {
        const moved = this.#movedTo(path, base);
        if (moved) {
          const d = parseDoc(path, b["text"]);
          return problem(409, "target_moved", { moved_to: { path: moved.path, file: moved.file, id: moved.id }, parsed: { title: d.title, tags: d.tags } });
        }
        return problem(409, "page_deleted", this.#deletedBy(path));
      }
      const touched = this.commits.some((c) => c.rev > base && c.paths.includes(path) && (!c.files.has(path) || !(this.#at(c.rev - 1).has(path))));
      if (touched || this.documentOf(path)) return problem(409, "page_deleted", this.#deletedBy(path));
    }
    return null;
  }

  #create(b: Record<string, any>): Result {
    const files = this.headFiles;
    const key = b["create_key"];
    if (this.receipts.has(key)) return { ok: { ...this.receipts.get(key)!, replayed: true } };
    const stem = `docs/${slugify(b["title"] ?? "") || "untitled"}`;
    let path = `${stem}.md`;
    for (let n = 2; files.has(path) || [...files.keys()].some((p) => p.startsWith(`${path.slice(0, -3)}/`) || p.startsWith(`${path}/`)) || this.documentOf(path); n++) path = `${stem}-${n}.md`;
    // Front matter that does not parse, or is not key: value lines, is refused with a code (the server's rule).
    if (parseDoc("docs/new.md", b["body"] ?? "").problem) return problem(422, "front_matter_invalid", { path: "docs/new.md" });
    if ((String(b["title"] ?? "").trim() || b["tags"]?.length || b["remove_tags"]?.length) && frontAnnotated(b["body"] ?? "")) return problem(409, "front_matter_annotated", { path: "docs/new.md" });
    let text: string;
    try {
      const drop = new Set<string>(b["remove_tags"] ?? []);
      const tags = b["tags"]?.length || drop.size ? [...new Set([...parseDoc("docs/new.md", b["body"] ?? "").tags, ...(b["tags"] ?? [])])].filter((t) => !drop.has(t)) : null;
      text = setFront(b["body"] ?? "", { id: this.newId(), ...(b["title"] ? { title: b["title"] } : {}), ...(tags ? { tags: tags.length ? tags : undefined } : {}) });
    } catch {
      return problem(422, "front_matter_invalid", { path: "docs/new.md" });
    }
    const rev = this.#commit({ [path]: text }, "me", "create");
    this.created.set(key, (this.created.get(key) ?? 0) + 1);
    return { ok: { ...this.#lane(path, rev, false, null, key), document: this.payload(path) } };
  }

  #meta(b: Record<string, any>): Result {
    const files = this.headFiles;
    if (this.receipts.has(b["write_id"])) return { ok: { ...this.receipts.get(b["write_id"])!, replayed: true } };
    const f = this.#find(b);
    if ("refused" in f) return f;
    const text = files.get(f.path)!;
    const d = parseDoc(f.path, text);
    if (d.problem) return problem(422, "front_matter_invalid");
    if ((typeof b["title"] === "string" || typeof b["front"] === "string" || b["add_tags"]?.length || b["remove_tags"]?.length) && frontAnnotated(text)) return problem(409, "front_matter_annotated", { path: f.path });
    if (typeof b["title"] === "string" || typeof b["front"] === "string") { const m = this.#moved(b, f); if (m) return m; }
    const changed = this.#titleChanged(f.path, b["base_rev"], typeof b["front"] === "string");
    if ((typeof b["title"] === "string" || typeof b["front"] === "string") && changed) return changed;
    const set: Record<string, unknown> = {};
    if (!d.id) set["id"] = this.newId();
    if (typeof b["title"] === "string") set["title"] = b["title"].trim() || undefined;
    if (typeof b["front"] === "string") {
      const r = parseDoc(f.path, b["front"].endsWith("\n") ? b["front"] : `${b["front"]}\n`);
      if (r.problem) return problem(422, "front_matter_invalid");
      set["title"] = typeof r.meta["title"] === "string" ? r.meta["title"] : undefined;
      set["tags"] = Array.isArray(r.meta["tags"]) ? r.tags : undefined;
    }
    const withSet = Object.keys(set).length ? setFront(text, set) : text;
    // In place, as the server edits them (gate 36 #5).
    const next = b["add_tags"]?.length || b["remove_tags"]?.length ? editTags(withSet, d.tags, b["add_tags"] ?? [], b["remove_tags"] ?? []) : withSet;
    if (this.#idTaken({ [f.path]: next })) return problem(409, "doc_id_taken");
    const rev = this.#commit({ [f.path]: next }, "me", "meta");
    return { ok: { ...this.#lane(f.path, rev, false, null, b["write_id"]), document: this.payload(f.path) } };
  }

  #restore(b: Record<string, any>): Result {
    const files = this.headFiles;
    const f = this.#find(b);
    if ("refused" in f) return f;
    { const m = this.#moved(b, f); if (m) return m; }
    const file: string = b["file"];
    const path = f.folder ? (file === "index.md" ? f.path : `${f.folder}/${file}`) : f.path;
    const at = Number(String(b["rev"]).replace(/^r/, ""));
    const old = at > this.rev ? undefined : this.#at(at).get(path);
    if (old === undefined) return problem(404, "not_found");
    if (b["bases"]?.[file] === undefined) return problem(422, "base_required");
    if (this.#reborn(path, b["bases"][file]) || this.#reborn(path, b["seen"]?.[file])) return problem(409, "page_deleted", { path });
    if (this.#stale(path, b["bases"][file])) return problem(409, "stale_base", { path, current: files.get(path) ?? "", ...this.#last(path) });
    const id = f.folder && file !== "index.md" ? null : parseDoc(path, files.get(path)!).id;
    const text = !id || parseDoc(path, old).id === id ? old : setFront(old, { id });
    const rev = this.#commit({ [path]: text }, "me", "restore");
    return { ok: { ...this.#lane(path, rev, false), document: this.payload(f.path) } };
  }

  #delete(b: Record<string, any>): Result {
    const files = this.headFiles;
    const f = this.#find(b);
    if ("refused" in f) return f;
    { const m = this.#moved(b, f); if (m) return m; }
    const list = f.folder ? ["index.md", ...flatFiles(pageEntries(parseDoc(f.path, files.get(f.path)!).meta))] : [f.path.split("/").pop()!];
    const paths = f.folder ? list.map((x) => (x === "index.md" ? f.path : `${f.folder}/${x}`)) : [f.path];
    if (b["seen"] && list.some((x) => !(x in b["seen"]))) return problem(409, "page_added");
    for (const [i, x] of list.entries()) {
      if (b["bases"]?.[x] === undefined) return problem(422, "base_required");
      if (this.#reborn(paths[i]!, b["bases"][x]) || this.#reborn(paths[i]!, b["seen"]?.[x])) return problem(409, "page_deleted", { path: paths[i] });
      if (this.#stale(paths[i]!, b["bases"][x])) return problem(409, "stale_base", { path: paths[i], current: files.get(paths[i]!) ?? "", ...this.#last(paths[i]!) });
    }
    const rev = this.#commit(Object.fromEntries(paths.map((p) => [p, null])), "me", "delete-document");
    return { ok: { rev, deleted: paths, stored: Object.fromEntries(paths.map((p) => [p, null])) } };
  }

  #pages(b: Record<string, any>, author: string): Result {
    const files = this.headFiles;
    const op = b["op"];
    if (op.kind === "rename" && b["write_id"] && this.receipts.has(b["write_id"])) return { ok: { ...this.receipts.get(b["write_id"])!, replayed: true } };
    const f = this.#find(b);
    if ("refused" in f) return f;
    const text = files.get(f.path)!;
    if (author === "me") { const m = this.#moved(b, f); if (m) return m; }
    if (op.kind !== "rename" && frontAnnotated(text)) return problem(409, "front_matter_annotated", { path: f.path });
    if (op.kind === "add" && !f.folder) {
      if (!f.path.startsWith("docs/")) return problem(422, "convert_outside_docs");
      const name = f.path.split("/").pop()!;
      if (b["bases"]?.[name] === undefined) return problem(422, "base_required");
      if (this.#stale(f.path, b["bases"][name])) return problem(409, "stale_base", { path: f.path, current: text, ...this.#last(f.path) });
      const d = parseDoc(f.path, text);
      if (d.problem) return problem(422, "front_matter_invalid");
      const folder = f.path.slice(0, -3);
      if ([...files.keys()].some((p) => p.startsWith(`${folder}/`))) return problem(409, "folder_exists");
      const first = freeFile(new Set(), name.slice(0, -3));
      const file = freeFile(new Set([first]), slugify(op.title) || "page");
      const index = `${folder}/index.md`;
      const page = (t: string, bd = "") => {
        const b2 = splitFront(bd).body, f = setFront("", { title: t.trim() || "Untitled" });
        return (lineEnding(b2) === "\r\n" ? f.replace(/\n/g, "\r\n") : f) + b2;
      };
      const rev = this.#commit({
        [f.path]: null,
        [index]: setFront(splitFront(text).front, { id: d.id ?? this.newId(), title: d.title, pages: [{ file: first }, { file }] }),
        [`${folder}/${first}`]: page(d.title, text),
        [`${folder}/${file}`]: page(op.title, op.body),
      }, author, "convert");
      return { ok: { rev, stored: {}, file, path: `${folder}/${file}`, converted: { from: f.path, to: `${folder}/${first}`, file: first, index }, document: this.payload(index) } };
    }
    if (!f.folder) return problem(422, "not_multi_page");
    const d = parseDoc(f.path, text);
    if (d.problem) return problem(422, "front_matter_invalid");
    const tree = pageEntries(d.meta);
    const listed = flatFiles(tree);
    const at = (x: string) => `${f.folder}/${x}`;
    switch (op.kind) {
      case "add": {
        if ((op.parent && !listed.includes(op.parent)) || (op.after && !listed.includes(op.after))) return problem(409, "anchor_gone");
        const taken = new Set([...listed, ...[...files.keys()].filter((p) => p.startsWith(`${f.folder}/`)).map((p) => p.slice(f.folder!.length + 1))]);
        const file = freeFile(taken, pageStem(op.title, op.parent));
        const next = addEntry(tree, file, { parent: op.parent ?? null, after: op.after ?? null })!;
        const rev = this.#commit({ [f.path]: setPages(text, next), [at(file)]: setFront("", { title: op.title.trim() || "Untitled" }) + splitFront(op.body ?? "").body }, author, "add");
        return { ok: { rev, stored: { [f.path]: this.headFiles.get(f.path), [at(file)]: this.headFiles.get(at(file)) }, file, path: at(file), document: this.payload(f.path) } };
      }
      case "rename": {
        if (!listed.includes(op.file) || !files.has(at(op.file))) return problem(409, "anchor_gone");
        const t = files.get(at(op.file))!;
        if (parseDoc(at(op.file), t).problem) return problem(422, "front_matter_invalid");
        if (frontAnnotated(t)) return problem(409, "front_matter_annotated", { path: at(op.file) });
        if (b["base_rev"] && this.#reborn(at(op.file), b["base_rev"])) return problem(409, "page_deleted", { path: at(op.file) });
        const changed = this.#titleChanged(at(op.file), b["base_rev"], false);
        if (changed) return changed;
        const rev = this.#commit({ [at(op.file)]: setFront(t, { title: op.title.trim() || undefined }) }, author, "rename");
        return { ok: { ...this.#lane(at(op.file), rev, false, null, b["write_id"]), document: this.payload(f.path) } };
      }
      case "move": {
        const to = (op.before ? { before: op.before } : op.after ? { after: op.after } : { into: op.into }) as MoveTo;
        const next = moveEntry(tree, op.file, to);
        if (next === null) return problem(409, "anchor_gone");
        if (next === "noop") return { ok: { rev: this.rev, stored: {}, document: this.payload(f.path) } };
        const rev = this.#commit({ [f.path]: setPages(text, next) }, author, "move");
        return { ok: { rev, stored: { [f.path]: this.headFiles.get(f.path) }, document: this.payload(f.path) } };
      }
      case "delete": {
        const { tree: next, removed } = removeEntry(tree, op.file);
        if (!removed.length) return problem(409, "anchor_gone");
        const scope: Record<string, unknown> | undefined = Array.isArray(b["scope"]) ? Object.fromEntries(b["scope"].map((x: string) => [x, 1])) : b["seen"];
        if (scope && removed.some((x: string) => !(x in scope))) return problem(409, "page_added");
        for (const x of removed) {
          if (author === "me" && b["bases"]?.[x] === undefined) return problem(422, "base_required");
          if (author === "me" && (this.#reborn(at(x), b["bases"][x]) || this.#reborn(at(x), b["seen"]?.[x]))) return problem(409, "page_deleted", { path: at(x) });
          if (author === "me" && this.#stale(at(x), b["bases"][x])) return problem(409, "stale_base", { path: at(x), current: files.get(at(x)) ?? "", ...this.#last(at(x)) });
        }
        const changes: Record<string, string | null> = { [f.path]: setPages(text, next) };
        for (const x of removed) changes[at(x)] = null;
        const rev = this.#commit(changes, author, "delete-page");
        return { ok: { rev, removed, stored: { ...changes, [f.path]: this.headFiles.get(f.path) }, document: this.payload(f.path) } };
      }
    }
    throw new Error(`fake: no op ${op.kind}`);
  }

  // ---- the other writer (by path and by verb) ----
  other = {
    edit: async (path: string, fn: (text: string) => string) => {
      const t = this.headFiles.get(path);
      if (t === undefined) return null;
      const next = this.#withId(path, fn(t), this.documentOf(path) ? null : parseDoc(path, t).id, !!this.documentOf(path));
      if (this.#idTaken({ [path]: next })) return null;
      return this.#commit({ [path]: next }, "maya", "edit");
    },
    convert: async (path: string) => {
      const r = this.#pages({ path, op: { kind: "add", title: "Maya page" }, bases: { [path.split("/").pop()!]: this.rev } }, "maya");
      return "ok" in r ? r.ok.rev : null;
    },
    deletePage: async (index: string, file: string) => {
      const r = this.#pages({ path: index, op: { kind: "delete", file } }, "maya");
      return "ok" in r ? r.ok.rev : null;
    },
    deleteDoc: async (index: string) => {
      const t = this.headFiles.get(index);
      if (t === undefined) return null;
      const folder = this.isIndex(index, t) ? index.slice(0, -"/index.md".length) : null;
      const paths = folder ? [index, ...flatFiles(pageEntries(parseDoc(index, t).meta)).map((x) => `${folder}/${x}`)] : [index];
      return this.#commit(Object.fromEntries(paths.map((p) => [p, null])), "maya", "delete-document");
    },
    // A file moved to another path in one commit, its bytes (and ID) kept: what a docs.batch rename does.
    move: async (from: string, to: string) => {
      const text = this.headFiles.get(from);
      if (text === undefined || this.headFiles.has(to) || this.documentOf(from)) return null;
      return this.#commit({ [from]: null, [to]: text }, "maya", "move");
    },
    // Deleted, then made again at the same path with these bytes (its ID too, when the text carries it).
    recreate: async (path: string, text: string) => {
      if (!this.headFiles.has(path)) return null;
      // Made again with the same ID in a later commit: the server refuses it (the ID is retired), so nothing changes.
      const id = parseDoc(path, text).id;
      if (id && this.indexed.get(path) === id) return null;
      this.#commit({ [path]: null }, "maya", "delete");
      return this.#commit({ [path]: text }, "maya", "recreate");
    },
    // A multi-page document's folder moved in one commit, every file's bytes kept (mue sync, git mv).
    moveFolder: async (from: string, to: string) => {
      const inside = [...this.headFiles.keys()].filter((p) => p.startsWith(`${from}/`));
      if (!inside.length || [...this.headFiles.keys()].some((p) => p.startsWith(`${to}/`))) return null;
      const changes: Record<string, string | null> = {};
      for (const p of inside) { changes[p] = null; changes[`${to}/${p.slice(from.length + 1)}`] = this.headFiles.get(p)!; }
      return this.#commit(changes, "maya", "move-folder");
    },
    reuse: async (path: string, text: string) => {
      if (!this.headFiles.has(path) || this.documentOf(path)) return null;
      this.#commit({ [path]: null }, "maya", "delete");
      // Made again at the old path: another document, with its own new ID (every server write gives one).
      return this.#commit({ [path]: this.#withId(path, text, null, false) }, "maya", "reuse");
    },
    addPage: async (index: string, title: string) => {
      const r = this.#pages({ path: index, op: { kind: "add", title } }, "maya");
      return "ok" in r ? r.ok.rev : null;
    },
  };
}
