// The Docs workspace's session (plan r4, ADR 0015): every draft, write, intent, lock and read of the documents open in
// this tab, as pure transitions. No Solid and no fetch, like edit-drafts.ts: doc-session-store.ts wraps it in a signal
// and does the I/O, and test/doc-session.test.ts drives it against a model of the server.
//
// I1  One text per page file: `base` (what the server confirmed it stores) and `text` (the working file, front matter
//     and body). WYSIWYG and Raw are views of `text`; dirty ⇔ text ≠ base.text, computed.
// I3  One write lane per file: at most one write in flight (a save, a create, a title/tag intent, a rename), each with a
//     ticket and a write_id. An answer applies only to its outstanding ticket and always retires it; applying it is one
//     step (answerStep). A conflict stops the lane. An uncertain outcome asks for the receipt before anything else.
// I4  Title, tags and page changes are intents the server applies (the web never renders front matter or builds a
//     `pages:` tree); the header shows the stored value or the pending intent.
// I5  A per-document lock for the replacing operations: lock, drain, flush, verb, each a transition; a token per op.
// I6  Keys are `doc:<id>:<file>` and `new:<generation>`. Every document under docs/ has an ID (the server's startup
//     backfill), so the web opens, saves and changes documents only by ID; a path in a URL is resolved to its ID once,
//     by the first read. A document with no ID (outside docs/, or its front matter broken) opens read-only here.
// I7  Reads carry their document's epoch: an older one is dropped; only a current by-ID `deleted` shows a deleted doc.
// I8  Transient UI (menus, a rename's text, Raw and History open, the status) lives here, keyed by document and file.
import { flatten, freeFile, joinFront, splitFront, type PageNode } from "../domain/doc-pages.ts";
import { mergeDoc, mergeLines } from "../domain/line-merge.ts";

// ---- the server's shapes, as the session reads them ---------------------------------------------------------------

/** `docs.document`: a multi-page document (folder) or a single file, at one revision. */
export interface DocPayload {
  path: string; folder: string | null; rev: number; id: string | null; title: string; tags: string[]; text: string;
  pages: PageNode[]; can: { edit: boolean; restructure: boolean };
  updated?: { author: string; at: string; rev: number | null } | null; became?: { rev: number | null; from: string; page?: string | null; since?: number | null } | null;
}
/** A lane write's answer (docs.write, docs.create, docs.meta, a rename), or its receipt. */
export interface LaneAnswer {
  path: string; id: string | null; rev: number; stored: string; parsed: { title: string; tags: string[] }; merged: boolean;
  theirs?: { rev: number | null; author: string | null } | null; replayed?: boolean; document?: DocPayload | null;
  /** The file's revision just before this write, when the server knows it. */
  prior?: number | null;
}
/** A refusal as the server words it (application/problem+json). */
export interface Problem { status: number; code: string; title?: string; [k: string]: unknown }
/** What came back for a request: an answer, a coded refusal, or no knowing (a network error, a 5xx, a timeout). */
export type Outcome<T> = { ok: T } | { refused: Problem } | { uncertain: string };

// ---- the session's state ------------------------------------------------------------------------------------------

export type Kind = "save" | "create" | "meta" | "rename";
export interface Ticket {
  key: string; generation: number; seq: number; version: number;
  /** A save's text; an intent's base.text at send time. */
  sent: string; baseRev: number; docId: string | null; file: string; path: string | null; writeId: string; kind: Kind;
  /** The intents this write carries (a create's title and tags, a meta's, a rename's). */
  intents: number[];
  /** The outcome is unknown: the receipt is asked before anything else on the lane. */
  uncertain: boolean;
}
export interface Conflict { ancestor: string; ancestorRev: number; theirs: string; theirsRev: number; theirsAuthor: string | null }
export interface Orphan { kind: "page" | "document"; by: string | null; rev: number | null }
/** A draft's front matter edited in Raw when its file moved under it (I6): shown, never silently dropped. */
export interface Recovery { front: string; title: string | null; tags: string[] | null }

export interface Draft {
  key: string; generation: number; docKey: string;
  /** The file relative to its document's folder, or a single file's name; `path` its repo path (null: not created). */
  file: string; path: string | null;
  base: { rev: number; text: string }; text: string; version: number;
  ticket: Ticket | null;
  /** Save as soon as the lane is free (Mod-S, blur, a page switch, an autosave that came due). */
  wantSave: number | null;
  /** The write to resend after a receipt said it never committed. */
  resend: Ticket | null;
  /** The receipt could not be read: the lane waits for the next edit or Mod-S to ask again. */
  receiptError: string | null;
  conflict: Conflict | null; orphan: Orphan | null; recovery: Recovery | null;
  /** A certain refusal of the last write (doc_id_taken, …): kept until the next edit. */
  failed: string | null;
  /** Its file moved (target_moved): the lane holds until the document is read again and the body rebased. */
  moving: { path: string; file: string; id: string | null; parsed?: { title: string; tags: string[] } | null; rev?: number; text?: string | null } | null;
  /** What the status line says about the last write. */
  saved: { rev: number; theirs: { rev: number | null; author: string | null } | null } | null;
  /** The editor may not write it (a read-only viewer). */
  readOnly: boolean;
  /**
   * Reads that came while a write was in flight, applied when it settles (gate 14 #2, #3): the page gone from the
   * document, or a newer stored text for a draft that is clean then.
   */
  heldRead: { rev: number; path: string | null; text: string | null; moved?: true } | null;
}

/** `front`: metadata recovery's Apply, the retained front matter whose title and tags the server applies. */
export type IntentKind = "title" | "tag-add" | "tag-remove" | "rename" | "front";
export interface Intent {
  id: number; docKey: string; generation: number; kind: IntentKind; value: string; file: string | null;
  state: "pending" | "inflight" | "failed" | "carried"; error: string | null; at: number;
  /** The revision the header showed when it was made: what it is checked against (gate 3 #3). */
  baseRev: number;
}

export type OpKind = "add" | "move" | "delete-page" | "restore" | "delete-document";
export type OpIntent =
  // An orphan's text is not saved as a page (option B, rule 3): it offers Copy, Save as a new document and Discard.
  | { kind: "add"; title: string; body?: string; parent?: string | null; after?: string | null }
  | { kind: "move"; file: string; to: { before: string } | { after: string } | { into: string } }
  | { kind: "delete-page"; file: string }
  | { kind: "restore"; file: string; rev: number }
  | { kind: "delete-document" };
/** `seen`: each file's base revision when the op was chosen; the verb sends it so a file replaced meanwhile is refused. */
export interface Lock { opId: number; intent: OpIntent; phase: "drain" | "flush" | "verb" | "sent"; at: number; seen: Record<string, number>; scope?: string[] }

export interface Doc {
  key: string; generation: number; id: string | null; path: string | null; folder: string | null;
  isNew: boolean; epoch: number; opSeq: number; lock: Lock | null;
  title: string; tags: string[]; pages: PageNode[]; can: { edit: boolean; restructure: boolean };
  rev: number; became: DocPayload["became"]; updated: DocPayload["updated"];
  deleted: { by: string | null; rev: number | null } | null; loaded: boolean;
  /** Read, but it has no `doc_` ID (outside docs/, or front matter that does not parse): shown read-only, never saved. */
  unidentified: boolean;
  /** Why the last op did not run (a flush that failed or conflicted, a refused verb). */
  opError: string | null;
  /** Header text typed but not committed (I4, I8): the title, and a rename per file. */
  typed: { title: string | null; rename: Record<string, string>; base: Record<string, number> };
  /** The revision of the title and tags the header shows (gate 4 #3): what a title intent is checked against. */
  titleRev: number;
  /** Per page, the revision of the title the tree shows (gate 7 #2): what a rename is checked against. */
  pageRevs: Record<string, number>;
  /** The create key of a New document (its first save's write_id). */
  createKey: string | null;
  /** Where the route should now point when this document is the route's (I6: a re-key replaces the URL). */
  movedTo: { id: string | null; path: string } | null;
  /** The newest revision a live read showed while an op held the document (dropped then): read again after (gate 27 #6). */
  missedRev: number;
  /** The newest revision a dropped read (a retired epoch, while another read was pending) saw: an older deletion is stale. */
  seenRev: number;
  /** A read asked to confirm what a newer answer from a retired epoch showed: sent even while shown deleted (gate 29 #6). */
  confirm: boolean;
  /** The document was left: its session stays only while something is unsaved (I7: presence is navigation). */
  left: boolean;
  /** Another writer's change came while its opening read was pending: read once more when that settles (I7). */
  stale: boolean;
}

/** A request the store sends now; its answer comes back through `deliver`. */
export type Req =
  | { kind: "save"; ticket: Ticket; body: Record<string, unknown> }
  | { kind: "create"; ticket: Ticket; body: Record<string, unknown> }
  | { kind: "meta"; ticket: Ticket; body: Record<string, unknown> }
  | { kind: "rename"; ticket: Ticket; body: Record<string, unknown> }
  | { kind: "receipt"; ticket: Ticket; writeId: string }
  | { kind: "op"; docKey: string; opId: number; route: "docs.pages" | "docs.restore" | "docs.delete"; body: Record<string, unknown> }
  | { kind: "read"; docKey: string; epoch: number; by: { id: string } | { path: string } };

/** An ID as it stands in a key: `:` (and `%`) escaped, so `doc:<id>:<file>` names one (ID, file) pair (gate 30 #10). */
const keyId = (id: string): string => id.replace(/%/g, "%25").replace(/:/g, "%3A");
/** Whether a document's page list, as last read, holds `path` (a page promoted since is not its: gate 37 #1). */
export const holdsPage = (doc: { pages: PageNode[] }, path: string): boolean => flatten(doc.pages).some((p) => p.path === path);
export const fileKey = (id: string | null, file: string, path: string | null): string => (id ? `doc:${keyId(id)}:${file}` : `path:${path}`);
export const docKeyOf = (id: string | null, path: string | null): string => (id ? `doc:${keyId(id)}` : `path:${path}`);
export const isDirty = (d: Draft): boolean => d.text !== d.base.text;

/** The front matter region of a text and its body (the one splitter, I9). */
const front = (t: string) => splitFront(t).front;
const body = (t: string) => splitFront(t).body;

/** How often a reopen's confirming read is asked again after it came back not knowing. */
export const CONFIRM_RETRIES = 3;

let nonce = 0;
const makeNonce = () => `${Date.now().toString(36)}${(++nonce).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export class DocSession {
  docs = new Map<string, Doc>();
  drafts = new Map<string, Draft>();
  intents: Intent[] = [];
  /** Transient UI by document and file (I8): an open menu, a rename's text, Raw and History open, the status. */
  ui = new Map<string, Record<string, unknown>>();
  #generation = 0;
  /** Epochs are unique across documents: a read for a document left and opened again is never current (gate 2 #5). */
  #epoch = 0;
  #orphans = 0;
  #ops = 0;
  #intentId = 0;
  #seq = new Map<string, number>();
  /** The epoch of each read sent, so the store's answer carries it back. */
  version = 0;
  constructor(private readonly now: () => number = () => Date.now(), private readonly changed: () => void = () => {}) {}

  #bump() { this.version++; this.changed(); }

  // ---- open, read and leave ---------------------------------------------------------------------------------------

  /** The document under `key`, or a new one opened by ID or path (its first read is asked by `pump`). */
  open(target: { id: string } | { path: string }): string {
    const key = "id" in target ? docKeyOf(target.id, null) : `path:${target.path}`;
    // One session per document: one already open under another key (re-keyed by path, or by its ID) is that one.
    // A document shown deleted holds no path, file or folder: another may now; a path URL opens by path (gate 33 #2,
    // gate 34 #2; option B, rule 4).
    const doc = this.docs.get(key) ?? [...this.docs.values()].find((d) => !d.isNew && ("id" in target
      ? d.id === target.id
      // Nor does one left, or one loading after it was opened again (its path may be stale: reads skip it while
      // closed; gate 35 #1, gate 38 #2): a path session reads, and folds into it when the path still holds it.
      : !d.deleted && !d.left && d.loaded && (d.path === target.path || d.folder === target.path.replace(/\/+$/, "") || (!!d.folder && target.path.startsWith(`${d.folder}/`) && holdsPage(d, target.path)))));
    // An orphan's old path is not its document's any more (gate 32 #2): another document may hold it now.
    // Reopened while shown deleted: read again, it may have been restored meanwhile (gate 32 #4).
    if (doc) {
      // Opened again after it was left: read again, its path and pages may have moved meanwhile (gate 38 #2).
      if (doc.left && !doc.deleted && !doc.lock && !doc.isNew) { doc.epoch = ++this.#epoch; doc.loaded = false; }
      doc.left = false;
      // One confirming read at a time (model seed 2234): opened again while it is pending, nothing more is sent.
      if (doc.deleted && !doc.lock && !(doc.confirm && !doc.loaded)) { doc.epoch = ++this.#epoch; doc.loaded = false; doc.confirm = true; }
      this.#bump();
      return doc.key;
    }
    this.docs.set(key, this.#newDoc(key, "id" in target ? target.id : null, "path" in target ? target.path : null, false));
    this.#bump();
    return key;
  }

  /** A New document: its key is `new:<generation>`, its one draft empty. */
  openNew(): string {
    const gen = ++this.#generation;
    const key = `new:${gen}`;
    const doc = this.#newDoc(key, null, null, true);
    doc.loaded = true;
    doc.can = { edit: true, restructure: false };
    doc.createKey = `new:${gen}:${makeNonce()}`;
    this.docs.set(key, doc);
    this.drafts.set(key, this.#newDraft(key, key, "untitled.md", null, { rev: 0, text: "" }, false));
    this.#bump();
    return key;
  }

  #newDoc(key: string, id: string | null, path: string | null, isNew: boolean): Doc {
    return {
      key, generation: ++this.#generation, id, path, folder: null, isNew, epoch: ++this.#epoch, opSeq: 0, lock: null, title: "", tags: [], pages: [],
      can: { edit: false, restructure: false }, rev: 0, became: null, updated: null, deleted: null, unidentified: false, loaded: false, opError: null,
      typed: { title: null, rename: {}, base: {} }, titleRev: 0, pageRevs: {}, createKey: null, movedTo: null, left: false, missedRev: 0, seenRev: 0, confirm: false, stale: false,
    };
  }

  #newDraft(key: string, docKey: string, file: string, path: string | null, base: { rev: number; text: string }, readOnly: boolean): Draft {
    return {
      key, generation: ++this.#generation, docKey, file, path, base, text: base.text, version: 0, ticket: null, wantSave: null, resend: null, receiptError: null,
      conflict: null, orphan: null, recovery: null, failed: null, moving: null, saved: null, readOnly, heldRead: null,
    };
  }

  /** The files of a payload: index.md and every page of a folder, or the single file. */
  #files(p: DocPayload): { file: string; path: string; text: string }[] {
    if (!p.folder) return [{ file: p.path.split("/").pop()!, path: p.path, text: p.text }];
    return [{ file: "index.md", path: p.path, text: p.text }, ...flatten(p.pages).filter((n) => n.text !== null).map((n) => ({ file: n.file, path: n.path, text: n.text! }))];
  }

  /**
   * A read of the document (I7), with the epoch it was sent in: an older epoch's is dropped, and so is one for a
   * document no longer open or locked (an op's answer brings what is stored). A clean draft with no write in flight
   * takes the read; a dirty one, or one with a write in flight, keeps its text (the server merges on the next save).
   */
  liveRead(docKey: string, epoch: number, p: DocPayload): boolean {
    const doc = this.docs.get(docKey);
    if (!doc) return false;
    // A read from a retired epoch that saw a newer revision than the session holds (an op's answer retired it first):
    // never taken, but read again (gate 28 #6).
    if (epoch < doc.epoch) {
      // Only for a loaded session reading the same document (a pending read already follows otherwise: no loop).
      // Never for a document shown deleted (option B, rule 4): only opening it again reads it.
      if (p.rev > doc.rev && !doc.lock && !doc.isNew && !doc.deleted && (!doc.id || p.id === doc.id) && doc.loaded) { doc.epoch = ++this.#epoch; doc.loaded = false; this.#bump(); }
      else if (p.rev > doc.rev && doc.lock) doc.missedRev = Math.max(doc.missedRev, p.rev);
      // A read is pending: what this one saw still counts against an older deletion (gate 32 #3).
      else if (p.rev > doc.rev && (!doc.id || p.id === doc.id)) doc.seenRev = Math.max(doc.seenRev, p.rev);
      return false;
    }
    if (doc.lock) { doc.missedRev = Math.max(doc.missedRev, p.rev); return false; }
    // Shown deleted: only the read of opening it again decides (option B, rule 4).
    if (doc.deleted && !doc.confirm) return false;
    // Two reads of one epoch answered out of order: the older revision is stale.
    // While loading too (gate 24 #4): older than what a write answer showed is stale, and the read is asked again.
    // The store sends the new read when told (gate 25 #2). A confirming read (a reopen) too: it is asked again, the
    // confirmation still pending (gate 35 #3).
    if (p.rev < doc.rev) { if (!doc.loaded || doc.confirm) { doc.epoch = ++this.#epoch; doc.loaded = false; this.#bump(); } return false; }
    // Older than what a dropped read saw: read again before settling (gate 33 #8).
    if (p.rev < doc.seenRev) { doc.epoch = ++this.#epoch; doc.loaded = false; this.#bump(); return false; }
    doc.seenRev = 0;
    doc.confirm = false;
    // A by-ID read always names the document; a by-path one (a URL's) names whatever is there.
    if (doc.id && p.id !== doc.id) return false;
    // Opened by path: the first read names its ID, and the document is keyed by it from now on. With no ID it is shown
    // read-only with its text (ADR 0015): its drafts keep the path key, are read-only and are never saved.
    const key = this.#rekeyDoc(doc, p.id, p.path);
    const d = this.docs.get(key)!;
    // Folded into the session already open by ID: that one's lock and newer revision stand (gate 21 #3). It is the one
    // being opened now (gate 35 #9). Shown deleted: a by-ID read decides, never this path read (gate 35 #8; rule 4).
    if (d !== doc) {
      d.left = false;
      // Locked: what this read saw is read again once the op answers (gate 36 #8).
      if (d.lock) d.missedRev = Math.max(d.missedRev, p.rev);
      if (d.deleted && !d.lock) { d.epoch = ++this.#epoch; d.loaded = false; d.confirm = true; this.#bump(); return false; }
    }
    // Never older than what it holds, loaded or not (gate 38 #3): a path read from before a move it saw is dropped.
    if (d !== doc && (d.lock || p.rev < d.rev)) { this.#bump(); return false; }
    d.loaded = true; d.deleted = null; d.unidentified = !p.id;
    d.path = p.path; d.folder = p.folder; d.title = p.title; d.tags = p.tags; d.titleRev = p.rev; d.pages = p.pages; d.pageRevs = Object.fromEntries(flatten(p.pages).map((x) => [x.file, p.rev])); d.can = p.id ? p.can : { edit: false, restructure: false }; d.rev = p.rev;
    d.became = p.became ?? null; d.updated = p.updated ?? null;
    // A change seen while it was opening: this answer may be from before it, so one more read follows.
    if (doc.stale || d.stale) { doc.stale = d.stale = false; d.epoch = ++this.#epoch; d.loaded = false; }
    this.#applyFiles(d, p, true);
    // A draft whose file moved and that this read does not hold any more (its page went): orphaned when the read says so.
    for (const draft of this.#draftsOf(key)) {
      if (draft.moving && !this.#files(p).some((f) => this.#fk(d, f.file, f.path) === draft.key)) this.#orphan(draft, { kind: "page", by: null, rev: null });
    }
    // A clean page the document no longer lists is dropped; a dirty one is kept (its save says page_deleted).
    const listed = new Set(this.#files(p).map((f) => this.#fk(d, f.file, f.path)));
    for (const draft of this.#draftsOf(key)) {
      // Gone while a write is in flight: settled when that write answers (gate 14 #2).
      if (!listed.has(draft.key) && draft.ticket && !draft.orphan && !draft.heldRead?.moved) draft.heldRead = { rev: p.rev, path: draft.path, text: null };
      // A conflicted page the read no longer lists is gone: orphaned, its text kept (gate 13 #5).
      if (!listed.has(draft.key) && draft.conflict && !draft.ticket && !draft.orphan && !draft.moving) this.#orphan(draft, { kind: "page", by: null, rev: p.rev });
      if (!listed.has(draft.key) && !isDirty(draft) && !draft.ticket && !draft.orphan && !draft.conflict && !draft.moving) {
        // Its page is gone: a front matter still in recovery stays, as an orphan's (shown, never silently dropped).
        if (draft.recovery) this.#orphan(draft, { kind: "page", by: null, rev: null });
        else this.#drop(draft);
      }
    }
    this.#bump();
    return true;
  }

  /**
   * The files of a payload, into the drafts (I1, I6, I7): a new file gets a draft; a clean draft with nothing in flight
   * takes the stored text; a draft whose file moved (a conversion keeps the key `doc:<id>:x.md`) is rebased, body only;
   * a dirty one, or one with a write in flight, keeps its text (the server merges on the next save).
   */
  #applyFiles(d: Doc, p: DocPayload, create: boolean): void {
    const readOnly = !p.id || !p.can.edit;
    this.#followConversion(d, p);
    this.#followVerifiedMoves(d, p);
    const reserved = this.#followSingleFileMove(d, p);
    for (const f of this.#files(p)) this.#applyFile(d, p, f, create, readOnly, reserved);
  }

  /**
   * A single file another writer made a multi-page document (`became`): its draft moves to the page that holds its
   * body, re-keyed before the files are matched, so it can never be taken for the manifest (gate #2).
   */
  #followConversion(d: Doc, p: DocPayload): void {
    if (!p.folder || !p.became) return;
    // Never an orphan: its key is its own, and a writable draft could be rekeyed over (gate 19 #2).
    const old = this.#draftsOf(d.key).find((x) => x.path === p.became!.from && !x.orphan);
    const first = p.became.page === undefined ? freeFile(new Set(), p.became.from.split("/").pop()!.slice(0, -3)) : p.became.page;
    const page = first ? flatten(p.pages).find((x) => x.file === first) : undefined;
    // The first page was deleted and made again since the conversion: it is another page, so the draft is orphaned
    // rather than moved onto it (gate 3 #2).
    if (old && !page && !old.orphan && (isDirty(old) || old.recovery)) this.#orphan(old, { kind: "page", by: null, rev: p.became.rev ?? null });
    else if (old && page && first && old.file !== first) this.#rekeyDraft(old, this.#fk(d, first, page.path), d.key);
    if (old && page && first) old.file = first;
  }

  /**
   * A file another writer moved under its ID (target_moved named where): the moving draft takes that file's key, so it
   * is rebased onto it below, never orphaned beside a fresh draft (gate 19 #4).
   */
  #followVerifiedMoves(d: Doc, p: DocPayload): void {
    for (const old of this.#draftsOf(d.key)) {
      if (!old.moving || old.orphan) continue;
      const f = this.#files(p).find((x) => x.path === old.moving!.path);
      const k = f && this.#fk(d, f.file, f.path);
      if (!k || k === old.key) continue;
      const other = this.drafts.get(k);
      if (other && (isDirty(other) || other.ticket || other.conflict || other.orphan || other.recovery)) continue;
      if (other) this.drafts.delete(k);
      this.#rekeyDraft(old, k, d.key);
    }
  }

  /**
   * A single file another writer moved under its ID (a batch write that renames it) with no target_moved yet: the document's one
   * draft follows its file, rebased onto it below; with a write in flight, read again once that settles (gate 19 #4).
   * Returns the keys reserved meanwhile, which get no fresh draft.
   */
  #followSingleFileMove(d: Doc, p: DocPayload): Set<string> {
    const reserved = new Set<string>();
    if (p.folder) return reserved;
    const f = this.#files(p)[0];
    const k = f && this.#fk(d, f.file, f.path);
    const left = k ? this.#draftsOf(d.key).filter((x) => !x.orphan && x.key !== k) : [];
    if (f && k && left.length === 1 && !this.drafts.get(k) && left[0]!.path !== null && left[0]!.path !== f.path && p.rev >= left[0]!.base.rev) {
      const old = left[0]!;
      // Its key stays free meanwhile: no second writable draft (and lane) for the same file (gate 20 #2).
      if (old.ticket) { old.heldRead = { rev: p.rev, path: old.path, text: f.text, moved: true }; reserved.add(k); }
      else if (isDirty(old) || old.conflict || old.recovery) {
        // Unsaved text: the server verifies the move first (its save answers target_moved), the new key reserved
        // meanwhile (gate 22 #1).
        reserved.add(k);
        if (isDirty(old) && !old.conflict) old.wantSave ??= this.now();
      } else this.#rekeyDraft(old, k, d.key);
    }
    return reserved;
  }

  /** One file of a payload, into its draft: a new draft, a verified move or conversion followed, or the read taken. */
  #applyFile(d: Doc, p: DocPayload, f: { file: string; path: string; text: string }, create: boolean, readOnly: boolean, reserved: Set<string>): void {
    const k = this.#fk(d, f.file, f.path);
    const draft = this.drafts.get(k);
    if (!draft) {
      if (create && !reserved.has(k)) this.drafts.set(k, this.#newDraft(k, d.key, f.file, f.path, { rev: p.rev, text: f.text }, readOnly));
      return;
    }
    draft.readOnly = readOnly;
    // Its file moved (a conversion keeps the key `doc:<id>:x.md`): only the body is rebased onto the new file (I6).
    // With a write in flight, its answer (target_moved) brings the move instead.
    // Only a move the server verified (target_moved), or the conversion it names (became), carries unsaved text to
    // another path: a page that only shares the file name is never taken for it (gate 22 #1).
    // A verified move is followed only to the exact file it named: the key found elsewhere (that file moved again, or
    // an unrelated page took the name) is checked by the server again from the original binding (gate 23 #1).
    if (draft.moving && draft.moving.path !== f.path) {
      draft.moving = null;
      if (isDirty(draft) && !draft.conflict) draft.wantSave ??= this.now();
      return;
    }
    // A conversion is followed only from a base read while the converted file existed (gate 26 #2: deleted, made
    // again, then converted, it is another file): unsaved text read before is kept as an orphan.
    const converted = draft.path !== null && draft.path !== f.path && !draft.ticket && !draft.orphan && p.became?.from === draft.path;
    const lineage = draft.conflict ? draft.conflict.ancestorRev : draft.base.rev;
    if (converted && !draft.moving && typeof p.became?.since === "number" && lineage < p.became.since) {
      if (isDirty(draft) || draft.conflict || draft.recovery) {
        this.#orphan(draft, { kind: "page", by: null, rev: p.became.since });
        if (create) this.drafts.set(k, this.#newDraft(k, d.key, f.file, f.path, { rev: p.rev, text: f.text }, readOnly));
        return;
      }
    }
    if ((draft.moving || converted) && p.rev >= draft.base.rev) {
      // A write waiting to be resent (its receipt said it never committed) is not resent onto the moved file: a save
      // goes again from the rebased text; its intents go back to pending (title and tag intents are idempotent).
      for (const i of this.intents) if (draft.resend?.intents.includes(i.id)) i.state = "pending";
      draft.resend = null;
      // A conversion only when this draft is the single file the folder was made from (gate 21 #2).
      // Onto the destination as the server verified it, when it says so (gate 24 #1): a replacement since is refused
      // by the save that follows; the newer stored text merges then.
      const at = draft.moving && typeof draft.moving.rev === "number" && typeof draft.moving.text === "string" ? { rev: draft.moving.rev, text: draft.moving.text } : { rev: p.rev, text: f.text };
      this.#rebase(draft, f.path, f.file, at.rev, at.text, p.became?.from === draft.path);
      return;
    }
    this.#takeRead(draft, p, f);
  }

  /** A stored file, into a draft no move or conversion rebased: a clean one takes it; else it is held, or a save asks. */
  #takeRead(draft: Draft, p: DocPayload, f: { file: string; path: string; text: string }): void {
    draft.file = f.file;
    if (draft.orphan) return;
    if (!isDirty(draft) && !draft.ticket && !draft.conflict && p.rev >= draft.base.rev) {
      // Clean: whatever file the key names now (a folder moved too, gate 21 #2) is what it shows.
      draft.base = { rev: p.rev, text: f.text };
      draft.text = f.text;
      draft.path = f.path;
      draft.version++;
    } else if (!draft.ticket && draft.path !== f.path && p.rev > draft.base.rev && !draft.moving) {
      // Unsaved text under a key whose file is elsewhere now: its save asks the server, which follows a verified
      // move (target_moved) or says page_deleted (gate 22 #1).
      if (isDirty(draft) && !draft.conflict) draft.wantSave ??= this.now();
    } else if (draft.ticket && p.rev > draft.base.rev && draft.path === f.path) draft.heldRead = { rev: p.rev, path: f.path, text: f.text };
    // Dirty: the newer stored text is kept, and taken if the draft is clean again before saving (gate 28 #8).
    else if (!draft.ticket && isDirty(draft) && !draft.conflict && p.rev > draft.base.rev && draft.path === f.path) draft.heldRead = { rev: p.rev, path: f.path, text: f.text };
    // Converted under a write that may have committed before it (no target_moved then): read again once it settles.
    else if (draft.ticket && p.rev > draft.base.rev && draft.path !== f.path) draft.heldRead = { rev: p.rev, path: draft.path, text: f.text, moved: true };
  }

  /**
   * A read that was refused (I6, I7): a current-epoch by-ID 404 `deleted` with no op in flight is a deleted document:
   * its dirty drafts are orphaned, clean ones dropped. A URL's path that is not there is not found; one another writer
   * converted (`moved_to`) is read again where it is now. Anything else changes nothing.
   */
  readFailed(docKey: string, epoch: number, problem: Problem): void {
    const doc = this.docs.get(docKey);
    if (!doc) return;
    // A deletion from a retired epoch, resolved at a newer revision than the session holds: read again (gate 29 #5).
    if (epoch < doc.epoch) {
      const at = problem["at_rev"];
      // Only with no read pending (loaded, or shown deleted): a pending read answers for the current epoch (no loop).
      // Shown deleted already: nothing new (model seed 13883; option B, rule 4).
      if (doc.deleted) return;
      if (problem.code === "deleted" && typeof at === "number" && at > doc.rev && !doc.isNew && (doc.loaded || doc.lock)) {
        if (doc.lock) doc.missedRev = Math.max(doc.missedRev, at);
        else { doc.epoch = ++this.#epoch; doc.loaded = false; this.#bump(); }
      }
      return;
    }
    // A deletion seen while an op held the document: read again once the op answers (gate 28 #7).
    if (doc.lock) {
      if (problem.code === "deleted") doc.missedRev = Math.max(doc.missedRev, typeof problem["at_rev"] === "number" ? problem["at_rev"] as number : doc.rev + 1);
      return;
    }
    // Opened by a path that is not there (and was not converted): not found, shown as deleted.
    if (problem.code === "deleted" || (problem.code === "not_found" && !doc.id && !problem["moved_to"])) {
      const by = (problem["deleted"] as { author?: string; rev?: number } | undefined) ?? {};
      // A deletion older than what this session read since (restored under its ID): stale (gate 21 #4). A by-ID answer
      // says the revision it was resolved at (gate 22 #3).
      const at = problem["at_rev"];
      // Compared while a read is pending too (gate 23 #3): doc.rev is what the session last held.
      // Older than what the session holds, or than a dropped read saw: a confirming read (a reopen) is asked again,
      // still pending; anything else is stale (gate 36 #2, #4).
      const stale = (doc.rev > 0 && ((typeof by.rev === "number" && by.rev < doc.rev) || (typeof at === "number" && at < doc.rev))) || (typeof at === "number" && at < doc.seenRev);
      if (stale) {
        if (doc.confirm || (typeof at === "number" && at < doc.seenRev)) { doc.seenRev = 0; doc.epoch = ++this.#epoch; doc.loaded = false; this.#bump(); }
        return;
      }
      doc.confirm = false;
      doc.deleted = { by: by.author ?? null, rev: by.rev ?? null };
      // Reads sent before the deletion was known are retired with their epoch (gate 3 #7).
      doc.epoch = ++this.#epoch;
      for (const d of this.#draftsOf(docKey)) {
        if (isDirty(d) || d.conflict || d.recovery) this.#orphan(d, { kind: "document", by: by.author ?? null, rev: by.rev ?? null });
        else if (!d.ticket) this.#drop(d, "This document was deleted.");
      }
    } else if (problem.code === "doc_id_ambiguous") {
      doc.confirm = false;
      // Two files outside docs/ hold the ID (docs/ is backfilled): not one document, so not opened here.
      doc.unidentified = true;
      doc.loaded = true;
    } else if (problem["moved_to"]) {
      const to = problem["moved_to"] as { index: string; id: string | null };
      doc.movedTo = { id: to.id, path: to.index };
      const key = to.id ? this.#rekeyDoc(doc, to.id, to.index) : doc.key;
      const moved = this.docs.get(key)!;
      moved.path = to.index;
      // Read again where it is now, by ID: the one being opened (gate 36 #3); shown deleted, that read confirms.
      moved.left = false;
      if (moved.deleted) moved.confirm = true;
      moved.epoch = ++this.#epoch;
      moved.loaded = false;
    } else {
      // Any other coded refusal (`bad_path`, …): shown, and the document is done loading (gate 38 #12).
      doc.confirm = false;
      doc.loaded = true;
      doc.opError = problem.title ?? problem.code;
    }
    this.#bump();
  }

  /**
   * Leave a document (I7: only navigation and an explicit leave decide what is open). With `discard`, its conflicted,
   * orphaned and untitled drafts and its intents are dropped, by generation; without, typed header text is committed
   * and its drafts and intents keep flushing in the background. The session forgets the document once nothing is left.
   */
  leave(docKey: string, { discard = false, generation }: { discard?: boolean; generation?: number } = {}): void {
    const doc = this.docs.get(docKey);
    if (!doc || (generation !== undefined && doc.generation !== generation)) return;
    doc.left = true;
    if (discard) {
      // Exactly what the prompt named: conflicted, orphaned and untitled drafts (a New document's), with their
      // intents. Other unsaved drafts and intents keep flushing in the background.
      for (const d of this.#draftsOf(docKey)) {
        if (d.orphan || (doc.isNew && !d.ticket)) this.drafts.delete(d.key);
        // A New document whose create is in flight: what was typed since it was sent is discarded, never saved over
        // it once it answers (gate 37 #2).
        else if (doc.isNew && d.ticket) { d.text = d.ticket.sent; d.wantSave = null; d.version++; }
        // A conflict's own text is discarded: the draft stays as its file's lane, at what is stored (gate 10 #2), so
        // the document's typed title still has somewhere to go.
        else if (d.conflict) { const c = d.conflict; d.conflict = null; d.base = { rev: Math.max(d.base.rev, c.theirsRev), text: c.theirs }; d.text = c.theirs; d.version++; }
        else if (isDirty(d)) d.wantSave ??= this.now();
      }
      if (doc.isNew) {
        this.intents = this.intents.filter((i) => i.docKey !== docKey || i.state === "inflight" || i.state === "carried");
        doc.typed = { title: null, rename: {}, base: {} };
      } else {
        // Typed header text belongs to the document, not to a discarded draft: it is committed (gate 9 #2), but a
        // rename of a page whose draft was discarded is dropped with it.
        for (const file of Object.keys(doc.typed.rename)) if (!this.#draftsOf(docKey).some((d) => d.file === file && !d.orphan)) delete doc.typed.rename[file];
        this.commitHeader(docKey);
      }
    } else {
      this.commitHeader(docKey);
      // A New document with only a title or tags is made on leave too (gate 18 #4).
      const made = doc.isNew && this.intents.some((i) => i.docKey === docKey && i.state === "pending");
      for (const d of this.#draftsOf(docKey)) if (isDirty(d) || (made && !d.ticket)) d.wantSave ??= this.now();
    }
    this.#gc(docKey);
    this.#bump();
  }

  /** Drop a left document's session when nothing of it is unsaved or in flight. */
  #gc(docKey: string): void {
    const doc = this.docs.get(docKey);
    if (!doc || !doc.left || doc.lock) return;
    const busy = this.#draftsOf(docKey).some((d) => isDirty(d) || d.ticket || d.orphan || d.conflict || d.recovery || d.failed || d.moving || d.resend || d.receiptError);
    if (busy || this.intents.some((i) => i.docKey === docKey)) return;
    for (const d of this.#draftsOf(docKey)) this.drafts.delete(d.key);
    for (const k of [...this.ui.keys()]) if ((JSON.parse(k) as [string, string])[0] === docKey) this.ui.delete(k);
    this.docs.delete(docKey);
  }

  // ---- edits --------------------------------------------------------------------------------------------------------

  /** The working text of a file changed (the editor's body under the same front matter, or Raw's whole file). */
  edit(key: string, text: string): boolean {
    const d = this.drafts.get(key);
    const doc = d && this.docs.get(d.docKey);
    if (!d || !doc || d.readOnly || d.orphan || doc.lock) return false;
    if (d.text === text) return true;
    d.text = text;
    d.version++;
    d.failed = null;
    // Clean again (an undo): a newer stored text kept meanwhile is what it shows now (gate 28 #8).
    if (!isDirty(d) && !d.ticket && d.heldRead) this.#settleHeld(d);
    if (d.receiptError) { d.receiptError = null; d.wantSave ??= this.now(); }
    this.#bump();
    return true;
  }

  /** The WYSIWYG editor's body: it replaces only the body region of the text (I1). */
  editBody(key: string, b: string): boolean {
    const d = this.drafts.get(key);
    if (!d) return false;
    // The one join rule: front matter closed at the end of the file starts the body on a line of its own (gate 32 #5).
    return this.edit(key, joinFront(front(d.text), b));
  }

  /**
   * Save as soon as the lane is free (Mod-S, blur, a page switch, an autosave that came due). `explicit` (Mod-S, the
   * Save button): a save that failed is tried again (gate 15 #6); an autosave never retries one by itself.
   */
  requestSave(key: string, explicit = false): void {
    const d = this.drafts.get(key);
    if (!d) return;
    if (d.receiptError) d.receiptError = null;
    if (explicit) d.failed = null;
    // Nothing to save (a blur on a clean file, a write in flight or not): no request left behind for the next
    // keystroke (gate 32 #14, gate 33 #9). A New document with a title or tags pending is made by a save, its body
    // empty; an empty one with nothing typed is not made (gate 33 #10).
    const doc = this.docs.get(d.docKey);
    const made = !!doc?.isNew && this.intents.some((i) => i.docKey === doc.key && i.state === "pending");
    if (!isDirty(d) && !made) { this.#bump(); return; }
    d.wantSave ??= this.now();
    this.#bump();
  }

  // ---- intents (I4) -------------------------------------------------------------------------------------------------

  /** Type the title or a page's new name: kept here until committed (Enter, blur, a committed leave). */
  typeHeader(docKey: string, field: { title: string } | { rename: string; file: string }): void {
    const doc = this.docs.get(docKey);
    // Refused at entry while an op holds the document (gate 32 #13): the header is read-only then.
    if (!doc || doc.lock) return;
    // The base of what the user is looking at, taken at the first keystroke and kept to the commit (gate 6 #3): a read
    // that replaces the page meanwhile never lends its revision to the typed text.
    const slot = "title" in field ? "" : field.file;
    // The title or name shown may be our own, not yet applied: then its intent's base is what the user looks at, not
    // a newer revision a read brought under it (gate 16 #2).
    const shown = this.intents.filter((i) => i.docKey === docKey && i.state !== "failed" && ("title" in field ? i.kind === "title" : i.kind === "rename" && i.file === field.file)).at(-1);
    if (!(slot in doc.typed.base)) doc.typed.base[slot] = shown ? shown.baseRev : "title" in field ? doc.titleRev : doc.pageRevs[field.file] ?? doc.rev;
    if ("title" in field) doc.typed.title = field.title;
    else doc.typed.rename[field.file] = field.rename;
    this.#bump();
  }

  /** Commit the typed header text as intents. A title equal to the shown one, or empty, changes nothing. */
  commitHeader(docKey: string): void {
    const doc = this.docs.get(docKey);
    if (!doc) return;
    const t = doc.typed.title, base = doc.typed.base;
    doc.typed.title = null;
    // Refused now (deleted, locked, read-only): kept as a failed intent, shown, never silently dropped (gate 23 #4).
    const commit = (i: { kind: IntentKind; value: string; file?: string; baseRev?: number }) => {
      if (this.addIntent(docKey, i)) return;
      this.intents.push({ id: ++this.#intentId, docKey, generation: doc.generation, kind: i.kind, value: i.value, file: i.file ?? null, state: "failed", error: doc.deleted ? "This document was deleted." : "This change could not be made now.", at: this.now(), baseRev: i.baseRev ?? doc.titleRev });
    };
    if (t !== null && t.trim() && t.trim() !== this.shownTitle(docKey)) commit({ kind: "title", value: t.trim(), ...(base[""] !== undefined ? { baseRev: base[""] } : {}) });
    for (const [file, name] of Object.entries(doc.typed.rename)) {
      if (name.trim() && name.trim() !== this.pageTitle(docKey, file)) commit({ kind: "rename", value: name.trim(), file, ...(base[file] !== undefined ? { baseRev: base[file] } : {}) });
    }
    doc.typed.rename = {};
    doc.typed.base = {};
    this.#bump();
  }

  /** An accepted intent: applied in order through its file's lane, or shown as failed, never silently dropped. */
  addIntent(docKey: string, i: { kind: IntentKind; value: string; file?: string; baseRev?: number }): boolean {
    const doc = this.docs.get(docKey);
    if (!doc || doc.lock || doc.deleted || !doc.can.edit) return false;
    if ((i.kind === "tag-add" || i.kind === "tag-remove") && !i.value.trim()) return false;
    this.intents.push({ id: ++this.#intentId, docKey, generation: doc.generation, kind: i.kind, value: i.value, file: i.file ?? null, state: "pending", error: null, at: this.now(),
      baseRev: i.baseRev !== undefined ? i.baseRev : i.kind === "rename" ? doc.pageRevs[i.file!] ?? doc.rev : doc.titleRev });
    this.#bump();
    return true;
  }

  /** The title the header shows: the newest pending or in-flight title intent, else the stored one. */
  shownTitle(docKey: string): string {
    const doc = this.docs.get(docKey);
    const pending = this.intents.filter((i) => i.docKey === docKey && i.kind === "title" && i.state !== "failed").at(-1);
    return pending?.value ?? doc?.title ?? "";
  }

  /** The tags the header shows: the stored ones with the pending adds and removes applied in order. */
  shownTags(docKey: string): string[] {
    const tags = [...(this.docs.get(docKey)?.tags ?? [])];
    for (const i of this.intents) {
      if (i.docKey !== docKey || i.state === "failed") continue;
      if (i.kind === "tag-add" && !tags.includes(i.value)) tags.push(i.value);
      if (i.kind === "tag-remove") tags.splice(0, tags.length, ...tags.filter((t) => t !== i.value));
    }
    return tags;
  }

  pageTitle(docKey: string, file: string): string {
    const pending = this.intents.filter((i) => i.docKey === docKey && i.kind === "rename" && i.file === file && i.state !== "failed").at(-1);
    return pending?.value ?? flatten(this.docs.get(docKey)?.pages ?? []).find((p) => p.file === file)?.title ?? file.replace(/\.md$/, "");
  }

  /** The lane an intent writes through: a page rename its page's file; a title or tag the document's index.md or file. */
  #laneOf(i: Intent): Draft | undefined {
    const doc = this.docs.get(i.docKey);
    if (!doc) return undefined;
    if (doc.isNew) return this.drafts.get(doc.key);
    const file = i.kind === "rename" ? i.file! : doc.folder ? "index.md" : doc.path?.split("/").pop() ?? "";
    const lane = this.#draftsOf(doc.key).find((d) => d.file === file && !d.orphan);
    // A single file's one draft is its lane while it follows a rename (its new key reserved): gate 21, low.
    if (!lane && !doc.folder && i.kind !== "rename") {
      const live = this.#draftsOf(doc.key).filter((d) => !d.orphan);
      if (live.length === 1 && (live[0]!.heldRead?.moved || live[0]!.path !== doc.path)) return live[0];
    }
    return lane;
  }

  // ---- the write lanes (I3) -----------------------------------------------------------------------------------------

  /**
   * The requests to send now: per file lane with nothing in flight, not conflicted, not orphaned and not moving: a
   * receipt to ask, a write to resend, then the oldest of its pending intents and its save; and each lock's next phase.
   * A locked document's lanes write only in its flush.
   */
  pump(): Req[] {
    const out: Req[] = [];
    // An intent whose file is gone (its page was deleted, or never read) cannot be written: it is shown as failed.
    for (const i of this.intents) {
      const doc = this.docs.get(i.docKey);
      if (i.state === "pending" && doc && ((doc.loaded && !doc.isNew && !this.#laneOf(i)) || doc.deleted)) {
        i.state = "failed";
        i.error = doc.deleted ? "This document was deleted." : "This page is gone.";
        // An accepted intent that cannot be written is a flush failure: the op stops (gate 4 #6).
        if (doc.lock) this.#abort(doc, `A change could not be saved: ${i.error}`);
      }
    }
    for (const doc of this.docs.values()) {
      if (doc.lock) this.#advance(doc, out);
      if (!doc.loaded && !doc.isNew && (!doc.deleted || doc.confirm)) out.push(...this.#readOnce(doc));
    }
    for (const d of this.drafts.values()) {
      const doc = this.docs.get(d.docKey);
      if (!doc || d.conflict || d.orphan || d.moving) continue;
      // An outstanding write is settled in every phase, a lock's drain too: its receipt, or the write sent again.
      if (d.ticket) {
        if (d.ticket.uncertain && !d.receiptError && !this.#asked.has(d.ticket)) { this.#asked.add(d.ticket); out.push({ kind: "receipt", ticket: d.ticket, writeId: d.ticket.writeId }); }
        continue;
      }
      if (d.resend) { out.push(this.#send(d, d.resend)); continue; }
      if (doc.lock && doc.lock.phase !== "flush") continue;
      if (d.receiptError) continue;
      // A New document's intents wait for its create (I4); its create carries the title and tags typed so far.
      // A document's title and tag intents go one at a time whatever lane they use (gate 13 #4: a conversion moves
      // them from the single file's lane to index.md's while one may still be in flight).
      const metaInFlight = this.intents.some((i) => i.docKey === doc.key && i.state === "inflight" && i.kind !== "rename");
      const intents = doc.isNew ? [] : this.intents.filter((i) => i.state === "pending" && this.#laneOf(i) === d && !(i.kind !== "rename" && metaInFlight)).sort((a, b) => a.at - b.at);
      // A flush sends every dirty draft, a failed one too: its failure then aborts the op (I5).
      const flushing = doc.lock?.phase === "flush";
      // A New document with only a title or tags typed is made by a save too, its body empty (gate 17 #4).
      const made = doc.isNew && !d.ticket && this.intents.some((i) => i.docKey === doc.key && i.state === "pending");
      const save = (isDirty(d) || made) && (flushing || (!d.failed && d.wantSave !== null)) ? (d.wantSave ?? 0) : null;
      if (intents.length && (save === null || intents[0]!.at <= save)) out.push(this.#sendIntent(d, doc, intents[0]!));
      else if (save !== null) out.push(this.#sendSave(d, doc));
    }
    if (out.length) this.#bump();
    return out;
  }

  #asked = new WeakSet<Ticket>();
  #reads = new Set<string>();

  #readOnce(doc: Doc): Req[] {
    // Per document generation: a document left and opened again is a new one and reads again (gate #12).
    const k = `${doc.generation}@${doc.epoch}`;
    if (this.#reads.has(k)) return [];
    this.#reads.add(k);
    return [{ kind: "read", docKey: doc.key, epoch: doc.epoch, by: doc.id ? { id: doc.id } : { path: doc.path! } }];
  }

  /** Ask the server for the document again (a target moved, an op failed, a live update). */
  /**
   * The reads another writer's change asks for: every open, loaded document's. Not one shown deleted, nor one with a
   * read pending (a reopen's confirming read decides: gate 37 #3).
   */
  liveReads(): Req[] {
    const open = [...this.docs.values()].filter((d) => !d.left && !d.isNew && !d.deleted);
    // One still opening may answer from before this change: it reads once more when it settles.
    for (const d of open) if (!d.loaded) d.stale = true;
    return open.filter((d) => d.loaded).map((d) => this.read(d.key)).filter((r): r is Req => r !== null);
  }

  /**
   * A read that came back not knowing, asked again: only while its epoch is current. A reopen's confirming read, a few
   * times (`CONFIRM_RETRIES`): the deleted view stays meanwhile, and opening the document again asks again.
   */
  retryRead(docKey: string, epoch: number): Req | null {
    const doc = this.docs.get(docKey);
    // Shown deleted with no confirmation pending: nothing to ask again.
    if (!doc || doc.epoch !== epoch || (doc.deleted && !doc.confirm)) return null;
    if (doc.confirm) {
      const k = `${doc.generation}@${epoch}`;
      const n = this.#retries.get(k) ?? 0;
      // Given up: nothing is pending now, so opening it again (the deleted view's Restore) confirms afresh.
      if (n >= CONFIRM_RETRIES) { doc.confirm = false; return null; }
      this.#retries.set(k, n + 1);
    }
    return this.read(docKey);
  }
  #retries = new Map<string, number>();

  read(docKey: string): Req | null {
    const doc = this.docs.get(docKey);
    if (!doc || doc.isNew) return null;
    return { kind: "read", docKey, epoch: doc.epoch, by: doc.id ? { id: doc.id } : { path: doc.path! } };
  }

  #ticket(d: Draft, doc: Doc, kind: Kind, sent: string, intents: number[], writeId?: string): Ticket {
    const seq = (this.#seq.get(d.key) ?? 0) + 1;
    this.#seq.set(d.key, seq);
    return {
      key: d.key, generation: d.generation, seq, version: d.version, sent, baseRev: d.base.rev, docId: doc.id, file: d.file, path: d.path,
      writeId: writeId ?? `w:${makeNonce()}`, kind, intents, uncertain: false,
    };
  }

  #send(d: Draft, t: Ticket): Req {
    d.ticket = t;
    d.resend = null;
    t.uncertain = false;
    const body = { ...this.#bodyOf(t) };
    return { kind: t.kind, ticket: t, body } as Req;
  }

  #bodyOf(t: Ticket): Record<string, unknown> {
    const doc = this.docs.get(this.drafts.get(t.key)?.docKey ?? "");
    // By ID, with the revision the intent was made at: a title another writer changed since is refused, not
    // overwritten (gate 3 #3: never the lane's newer base, which may already hold their change).
    void doc;
    const first = this.intents.find((i) => t.intents.includes(i.id));
    const target = { id: t.docId, base_rev: `r${first?.baseRev || t.baseRev}` };
    const intents = this.intents.filter((i) => t.intents.includes(i.id));
    switch (t.kind) {
      case "save":
        return { path: t.path, text: t.sent, base_rev: `r${t.baseRev}`, file: t.file, write_id: t.writeId, doc_id: t.docId };
      case "create": {
        const title = intents.filter((i) => i.kind === "title").at(-1)?.value;
        // Deltas onto the tags the body's front matter has (typed in Raw), which the server reads (gate 30 #6).
        const tags = this.#tagsFrom([], intents);
        const removed = new Set<string>();
        for (const i of intents) { if (i.kind === "tag-remove") removed.add(i.value); if (i.kind === "tag-add") removed.delete(i.value); }
        return { create_key: t.writeId, ...(title ? { title } : {}), body: t.sent, ...(tags.length ? { tags } : {}), ...(removed.size ? { remove_tags: [...removed] } : {}) };
      }
      case "meta": {
        const title = intents.filter((i) => i.kind === "title").at(-1)?.value;
        const front = intents.find((i) => i.kind === "front")?.value;
        return { ...target, ...(title !== undefined ? { title } : {}), ...(front !== undefined ? { front } : {}), add_tags: intents.filter((i) => i.kind === "tag-add").map((i) => i.value), remove_tags: intents.filter((i) => i.kind === "tag-remove").map((i) => i.value), write_id: t.writeId };
      }
      case "rename":
        return { ...target, op: { kind: "rename", file: intents[0]!.file, title: intents[0]!.value }, write_id: t.writeId };
    }
  }

  #tagsFrom(start: string[], intents: Intent[]): string[] {
    const tags = [...start];
    for (const i of intents) {
      if (i.kind === "tag-add" && !tags.includes(i.value)) tags.push(i.value);
      if (i.kind === "tag-remove") tags.splice(0, tags.length, ...tags.filter((x) => x !== i.value));
    }
    return tags;
  }

  #sendSave(d: Draft, doc: Doc): Req {
    d.wantSave = null;
    if (doc.isNew) {
      // The create carries the title and tags committed so far; later ones wait for its answer.
      const carried = this.intents.filter((i) => i.docKey === doc.key && i.state === "pending");
      for (const i of carried) i.state = "carried";
      return this.#send(d, this.#ticket(d, doc, "create", d.text, carried.map((i) => i.id), doc.createKey!));
    }
    return this.#send(d, this.#ticket(d, doc, "save", d.text, []));
  }

  #sendIntent(d: Draft, doc: Doc, first: Intent): Req {
    // One intent per write, in the order they were made: a tag removed then added again stays added (gate #11).
    const run = [first];
    for (const i of run) i.state = "inflight";
    return this.#send(d, this.#ticket(d, doc, first.kind === "rename" ? "rename" : "meta", d.base.text, run.map((i) => i.id)));
  }

  /** The answer to a lane write, or its receipt: `deliver` routes it here. */
  deliver(t: Ticket, outcome: Outcome<LaneAnswer>): void {
    const d = this.drafts.get(t.key);
    // An answer applies only to the outstanding ticket of the draft it was sent for (I3); anything else is dropped.
    if (!d || d.generation !== t.generation || d.ticket !== t) return;
    if ("uncertain" in outcome) {
      t.uncertain = true;
      this.#bump();
      return;
    }
    if ("refused" in outcome) return this.#refused(d, t, outcome.refused);
    this.#answer(d, t, outcome.ok);
  }

  /** The receipt of an uncertain write: committed (its answer), not committed (send it again), or unreadable. */
  deliverReceipt(t: Ticket, outcome: Outcome<LaneAnswer>): void {
    const d = this.drafts.get(t.key);
    if (!d || d.generation !== t.generation || d.ticket !== t || !t.uncertain) return;
    this.#asked.delete(t);
    if ("ok" in outcome) return this.#answer(d, t, outcome.ok);
    if ("refused" in outcome && outcome.refused.code === "not_committed") {
      // Never committed: the same write goes again, with the same write_id (the server never applies one twice).
      d.ticket = null;
      d.resend = t;
    } else {
      d.receiptError = "refused" in outcome ? outcome.refused.title ?? outcome.refused.code : outcome.uncertain;
      const doc = this.docs.get(d.docKey);
      if (doc?.lock) this.#abort(doc, "A save's outcome is unknown: try again.");
    }
    this.#bump();
  }

  /**
   * Applying a write's answer (I3), one pure step for saves, creates, intents and receipts alike: if the text is still
   * what was sent, base and text become what the server stored; otherwise the edits made since merge onto it, region by
   * region (mergeDoc). An older revision than the base changes neither, but still retires the ticket.
   */
  #answer(d: Draft, t: Ticket, a: LaneAnswer): void {
    d.ticket = null;
    const doc = this.docs.get(d.docKey)!;
    // The document's revision before this answer: older metadata never replaces newer (gate 2 #4).
    const seen = doc.rev;
    const carried = this.intents.filter((i) => t.intents.includes(i.id));
    this.intents = this.intents.filter((i) => !t.intents.includes(i.id));
    // Our own title, applied: the title at its base was still the one at HEAD, so titles queued from that same base
    // now read from this revision (gate 5 #3: never title_changed by our own write).
    // A title validated only the title; Apply (front) validated title and tags (gate 6 #2): only what it checked moves.
    if (t.kind === "meta" && carried.some((i) => i.kind === "title" || i.kind === "front")) {
      const from = carried[0]!.baseRev;
      const moves = carried.some((i) => i.kind === "front") ? ["title", "front"] : ["title"];
      for (const i of this.intents) if (i.docKey === doc.key && i.state === "pending" && moves.includes(i.kind) && i.baseRev === from) i.baseRev = a.rev;
      // A title being typed from that same base too (gate 15 #5).
      if (doc.typed.base[""] === from) doc.typed.base[""] = a.rev;
    }
    // An intent the server applied to another file than its lane's (the document became multi-page meanwhile): its
    // bytes are not this draft's. The intents are done; the document is read again for the files.
    if ((t.kind === "meta" || t.kind === "rename") && t.path !== null && a.path !== t.path) {
      if (a.document && a.document.rev >= seen) this.#adopt(doc, a.document, false);
      // A flush that finds the document's files moved under it stops: the op is tried again on what is there now.
      if (doc.lock) this.#abort(doc, "Another writer changed this document's pages: try again.");
      doc.epoch = ++this.#epoch;
      doc.loaded = false;
      d.version++;
      this.#settleHeld(d);
      this.#bump();
      return;
    }
    if (a.rev >= d.base.rev) {
      if (d.text === t.sent) {
        d.base = { rev: a.rev, text: a.stored };
        d.text = a.stored;
      } else {
        const merged = mergeDoc(t.sent, a.stored, d.text);
        if (merged === null) d.conflict = { ancestor: t.sent, ancestorRev: t.baseRev, theirs: a.stored, theirsRev: a.rev, theirsAuthor: a.theirs?.author ?? null };
        else { d.text = merged; d.base = { rev: a.rev, text: a.stored }; }
      }
      d.saved = { rev: a.rev, theirs: a.merged ? a.theirs ?? null : null };
      // The document is at least this revision now: a read held from before it is stale (gate #7).
      doc.rev = Math.max(doc.rev, a.rev);
    }
    d.version++;
    // A save asked for while this write was in flight (a blur) is done once the draft answers clean (gate 34 #10).
    if (!isDirty(d) && (!doc.isNew || t.kind === "create")) d.wantSave = null;
    // Only a save clears a save's failure: a title or tag applied meanwhile leaves it to an explicit save (gate 16 #6).
    if (t.kind === "save" || t.kind === "create") d.failed = null;
    // 5 (low): a rename's answer, from a receipt too, names the page's new title in the tree.
    if (t.kind === "rename" && a.rev >= seen) this.#retitlePage(doc, d.file, a.parsed.title, a.rev);
    // 4 (low): our own rename applied; renames of that page queued from the same base read from this revision.
    if (t.kind === "rename" && carried[0]) {
      const from = carried[0].baseRev, file = carried[0].file;
      for (const i of this.intents) if (i.docKey === doc.key && i.state === "pending" && i.kind === "rename" && i.file === file && i.baseRev === from) i.baseRev = a.rev;
      if (file != null && doc.typed.base[file] === from) doc.typed.base[file] = a.rev;
    }
    if (t.kind === "create") this.#created(doc, d, a, carried);
    else if (a.document && t.kind !== "save") { if (a.document.rev >= seen) this.#adopt(doc, a.document); }
    else if (t.kind === "meta" && a.rev >= seen) { doc.title = a.parsed.title; doc.tags = a.parsed.tags; doc.titleRev = a.rev; }
    else if (t.kind === "save" && a.rev >= seen) {
      if (!doc.folder || d.file === "index.md") { doc.title = a.parsed.title; doc.tags = a.parsed.tags; doc.titleRev = a.rev; }
      else this.#retitlePage(doc, d.file, a.parsed.title, a.rev);
    }
    // Our own write of a file during an op's drain or flush, not merged with anyone's: what the op saw of it now
    // (gate 26 #1). A read, or a merged answer, never advances it.
    // Only a save: a title or tag write applies onto whatever the file holds then, another writer's edit too, even
    // unmerged (gate 27 #1).
    // And only a save made from exactly what the op saw (gate 28 #1): a base a read advanced may hold unseen edits.
    if (doc.lock && t.kind === "save" && !a.merged && d.file in doc.lock.seen && t.baseRev === doc.lock.seen[d.file] && a.rev > doc.lock.seen[d.file]!) doc.lock.seen[d.file] = a.rev;
    // A title, tag or rename write applied onto what the op saw (the file's last change before it, which the server
    // names, is no newer than what the op saw): nobody else's edit came in between, so it advances too (gate 33 #7: Add page after a typed title).
    if (doc.lock && t.kind !== "save" && t.kind !== "create" && !a.merged && d.file in doc.lock.seen && typeof a.prior === "number" && a.prior <= doc.lock.seen[d.file]! && a.rev > doc.lock.seen[d.file]!) doc.lock.seen[d.file] = a.rev;
    if (d.conflict && doc.lock) this.#abort(doc, "A page has a conflict: resolve it first.");
    this.#settleHeld(d);
    this.#gc(doc.key);
    this.#bump();
  }

  /** A read held while this draft's write was in flight, now that it settled (gate 14 #2, #3). */
  #settleHeld(d: Draft): void {
    const h = d.heldRead;
    // A newer stored text kept while the draft is dirty stays kept: an undo that makes it clean takes it (gate 29 #7).
    if (h && h.text !== null && !h.moved && isDirty(d) && !d.conflict && !d.ticket && !d.orphan && h.path === d.path && h.rev > d.base.rev) return;
    d.heldRead = null;
    // Read for another file than the draft's now (its write moved it): that write's answer is newer.
    if (!h || d.ticket || h.rev <= d.base.rev || d.moving) return;
    // Not this draft's to take: its file moved since (gate 15 #3), or it was orphaned while the page holds a file again
    // (gate 15 #4). The document is read again; the fresh read moves the draft, or makes the replacement's draft.
    if (h.moved || ((d.orphan || h.path !== d.path) && h.text !== null)) {
      const doc = this.docs.get(d.docKey);
      if (doc && !doc.deleted) { doc.epoch = ++this.#epoch; doc.loaded = false; }
      return;
    }
    if (d.orphan || h.path !== d.path) return;
    if (h.text === null) {
      // The page was gone by then: its unsaved text or conflict is kept as an orphan; a clean draft just goes.
      if (isDirty(d) || d.conflict || d.recovery) this.#orphan(d, { kind: "page", by: null, rev: h.rev });
      else this.#drop(d);
    } else if (!isDirty(d) && !d.conflict) {
      d.base = { rev: h.rev, text: h.text };
      d.text = h.text;
      d.version++;
    }
  }

  /** A New document's create answered: it is a document now, keyed by its ID, at its path (I6). */
  #created(doc: Doc, d: Draft, a: LaneAnswer, _carried: Intent[]): void {
    const id = a.id!;
    doc.isNew = false;
    doc.createKey = null;
    doc.path = a.path;
    doc.movedTo = { id, path: a.path };
    // The document was opened by its ID before this answer came (gate 17 #1): that session is the document's, never
    // replaced. This one hands over: its intents go there, text typed here since the create was sent merges into that
    // draft (or is kept as an orphan there), and this one, moved to the ID, is left to go.
    // Titles queued here after the create was sent read from the create's revision: the title the user saw was the one
    // it wrote, never a newer one another writer made since (gate 18 #2).
    for (const i of this.intents) if (i.docKey === doc.key && i.state === "pending" && (i.kind === "title" || i.kind === "front") && i.baseRev === 0) i.baseRev = a.rev;
    if (doc.typed.base[""] === 0) doc.typed.base[""] = a.rev;
    const there = [...this.docs.values()].find((x) => x !== doc && x.id === id);
    if (there) {
      const file = a.path.split("/").pop()!;
      const into = this.drafts.get(fileKey(id, file, a.path));
      this.#aliases.set(doc.key, there.key);
      for (const i of this.intents) if (i.docKey === doc.key) i.docKey = there.key;
      // A title still being typed here goes along: into that session's header, or as an intent there (gate 24 #3).
      if (doc.typed.title !== null) {
        if (there.typed.title === null) { there.typed.title = doc.typed.title; there.typed.base[""] = doc.typed.base[""] ?? a.rev; }
        else if (doc.typed.title.trim()) this.addIntent(there.key, { kind: "title", value: doc.typed.title.trim(), baseRev: doc.typed.base[""] ?? a.rev });
        doc.typed = { title: null, rename: {}, base: {} };
      }
      if (isDirty(d) || d.conflict) {
        // Not into a draft an op holds (a Restore may replace its text): kept as an orphan there instead (gate 18 #1).
        // Nor a conflict the create's answer found: kept as an orphan, never merged and autosaved (gate 25 #3).
        const merged = into && !d.conflict && !there.lock && !into.orphan && !into.conflict && !into.readOnly && into.base.text === a.stored ? mergeDoc(a.stored, into.text, d.text) : null;
        if (into && merged !== null) {
          this.drafts.delete(d.key);
          into.text = merged;
          into.version++;
          into.wantSave ??= this.now();
        } else {
          d.docKey = there.key;
          d.file = file;
          d.path = a.path;
          this.#orphan(d, { kind: "page", by: null, rev: a.rev });
        }
      } else this.drafts.delete(d.key);
      doc.left = true;
      return;
    }
    if (a.document) this.#adopt(doc, a.document, false);
    // No document payload (a recovered receipt): what it may do (restructure) is read again by ID (gate 23 #5).
    else { doc.title = a.parsed.title; doc.tags = a.parsed.tags; doc.titleRev = a.rev; doc.loaded = false; doc.epoch = ++this.#epoch; }
    const file = a.path.split("/").pop()!;
    const oldDocKey = doc.key;
    const newDocKey = docKeyOf(id, null);
    this.#aliases.set(oldDocKey, newDocKey);
    this.#move(oldDocKey, newDocKey);
    doc.key = newDocKey;
    doc.id = id;
    this.#rekeyDraft(d, fileKey(id, file, a.path), newDocKey);
    // The file's transient UI (Raw open, …) moves with its draft (I8): the create named the file.
    const ui = this.ui.get(JSON.stringify([newDocKey, d.file]));
    if (ui && d.file !== file) { this.ui.delete(JSON.stringify([newDocKey, d.file])); this.ui.set(JSON.stringify([newDocKey, file]), ui); }
    d.file = file;
    d.path = a.path;
  }

  /** Take a document payload that came with an answer (meta, rename, create) for the header and tree only. */
  #adopt(doc: Doc, p: DocPayload, files = true): void {
    // A write's answer never revives a document shown deleted (option B, rule 4; gate 35 #3): reopening decides.
    if (doc.deleted) return;
    doc.title = p.title; doc.tags = p.tags; doc.titleRev = p.rev; doc.pages = p.pages; doc.pageRevs = Object.fromEntries(flatten(p.pages).map((x) => [x.file, p.rev])); doc.can = p.can; doc.folder = p.folder; doc.path = p.path; doc.loaded = true;
    doc.rev = Math.max(doc.rev, p.rev);
    // Its files, as a read takes them (no new drafts: the next read makes those).
    if (files) this.#applyFiles(doc, p, false);
  }

  #retitlePage(doc: Doc, file: string, title: string, rev: number): void {
    doc.pageRevs[file] = rev;
    const walk = (list: PageNode[]): PageNode[] => list.map((p) => ({ ...p, title: p.file === file ? title : p.title, pages: walk(p.pages) }));
    doc.pages = walk(doc.pages);
  }

  /** A coded refusal: each code has its rule (I3, I6). */
  #refused(d: Draft, t: Ticket, p: Problem): void {
    d.ticket = null;
    const doc = this.docs.get(d.docKey)!;
    const carried = this.intents.filter((i) => t.intents.includes(i.id));
    const failIntents = (why: string) => { for (const i of carried) { i.state = "failed"; i.error = why; } };
    switch (p.code) {
      case "stale_base":
        // Nothing committed: the conflict is against what the server holds now.
        d.conflict = { ancestor: d.base.text, ancestorRev: d.base.rev, theirs: String(p["current"] ?? ""), theirsRev: Number(p["rev"] ?? d.base.rev), theirsAuthor: (p["author"] as string | null) ?? null };
        for (const i of carried) i.state = "pending";
        break;
      case "target_moved": {
        const to = p["moved_to"] as { path: string; file: string; id: string | null };
        // A page is never followed onto its document's manifest (model seed 20340): a failed save, shown, kept.
        if (to.file === "index.md" && d.file !== "index.md") {
          d.failed = "This page's document cannot be read now: try again in a moment.";
          for (const i of carried) i.state = "pending";
          break;
        }
        // The server read the refused text's title and tags (the web never parses YAML): recovery shows them.
        d.moving = { ...to, parsed: (p["parsed"] as { title: string; tags: string[] } | undefined) ?? null };
        for (const i of carried) i.state = "pending";
        if (to.id && !doc.id) this.#rekeyDoc(doc, to.id, doc.path);
        doc.epoch = ++this.#epoch;
        doc.loaded = false;
        break;
      }
      case "document_moved":
        // Made from before the document moved (option B, rule 2): not applied anywhere, shown failed, read again; the
        // user retries. Never a conflict: the refusal carries no text of this file (gate 34 #8).
        failIntents("This document moved since you read it: try again.");
        if (t.kind === "save" || t.kind === "create") d.failed = "This document moved since you read it: try again.";
        doc.epoch = ++this.#epoch;
        doc.loaded = false;
        break;
      case "title_changed": {
        const cur = (p["current"] as { title?: string } | undefined)?.title;
        failIntents(`${p["author"] ? `@${p["author"]}` : "Someone"} changed the title since you read it${cur ? ` (to “${cur}”)` : ""}: retry to replace it.`);
        doc.epoch = ++this.#epoch;
        doc.loaded = false;
        break;
      }
      case "page_deleted": {
        const by = (p["deleted"] as { author?: string; rev?: number } | undefined) ?? {};
        this.#orphan(d, { kind: p["document_deleted"] ? "document" : "page", by: by.author ?? null, rev: by.rev ?? null });
        failIntents(p.title ?? "This page was deleted.");
        // Its document gone: a read by ID decides what is shown, never this answer (I7; option B, rule 4). An op in
        // flight stops first (gate 5 #2).
        if (p["document_deleted"]) {
          if (doc.lock) this.#abort(doc, "This document was deleted.");
          if (!doc.deleted) { doc.epoch = ++this.#epoch; doc.loaded = false; }
        }
        break;
      }
      default:
        if (t.kind === "save" || t.kind === "create") d.failed = p.title ?? p.code;
        failIntents(p.title ?? p.code);
        for (const i of carried) if (t.kind === "create") i.state = "pending";
    }
    d.version++;
    this.#settleHeld(d);
    if (doc.lock && (d.conflict || d.failed || d.orphan || d.moving || carried.some((i) => i.state === "failed"))) {
      this.#abort(doc, d.conflict ? "A page has a conflict: resolve it first." : d.moving ? "Another writer moved a page: try again." : `A save failed: ${p.title ?? p.code}`);
    }
    this.#bump();
  }

  /** Retry a failed intent, or drop it. */
  retryIntent(id: number): void {
    const i = this.intents.find((x) => x.id === id);
    if (i?.state !== "failed") return;
    // A retry replaces what is there now, on purpose: it is checked against the title shown now, the page's own for
    // a rename (gate 8 #4).
    const doc = this.docs.get(i.docKey);
    i.state = "pending";
    i.error = null;
    i.at = this.now();
    i.baseRev = (i.kind === "rename" ? doc?.pageRevs[i.file!] : doc?.titleRev) ?? i.baseRev;
    this.#bump();
  }
  dropIntent(id: number): void {
    this.intents = this.intents.filter((i) => i.id !== id || i.state === "inflight");
    this.#bump();
  }

  /**
   * Another writer moved this draft's file (a conversion). The new file is `text` at `rev`: only the body region is
   * rebased onto it (a single file's front matter never goes to a page); front matter edited in Raw goes to recovery.
   */
  #rebase(d: Draft, path: string, file: string, rev: number, text: string, converting: boolean): void {
    const doc = this.docs.get(d.docKey)!;
    // With a conflict, the merge base is the conflict's ancestor, the text both sides started from (gate 13 #1): the
    // user's edits since (an undo too) and the server's changes (theirs, carried onto the page) both stay, and what
    // still overlaps is a conflict again, on the page.
    const was = d.conflict ? d.conflict.ancestor : d.base.text, wasRev = d.conflict ? d.conflict.ancestorRev : d.base.rev, mine = d.text, parsed = d.moving?.parsed ?? null;
    d.moving = null;
    // The same shape (a single file renamed, a page moved): the whole text merges, front matter too, and a recovery
    // already shown stays (gate 20 #1). Only a conversion (the single file's body onto a page) is body only.
    if (!converting) {
      d.conflict = null;
      d.path = path; d.file = file;
      const whole = mergeDoc(was, text, mine);
      d.base = { rev, text };
      if (whole === null) {
        d.conflict = { ancestor: was, ancestorRev: wasRev, theirs: text, theirsRev: rev, theirsAuthor: null };
        d.text = mine;
      } else d.text = whole;
      if (isDirty(d) && !d.conflict) d.wantSave = this.now();
      d.version++;
      const k = this.#fk(doc, file, path);
      if (k !== d.key) this.#rekeyDraft(d, k, doc.key);
      return;
    }
    // A conflict on the old single file is over (gate 11 #3): its front matter goes to recovery like any edit there,
    // and the body merges onto the page (a new conflict only if that fails).
    d.conflict = null;
    d.path = path; d.file = file;
    if (front(mine) !== front(was)) d.recovery ??= { front: front(mine), title: parsed?.title ?? null, tags: parsed?.tags ?? null };
    const merged = mergeLines(body(was), body(text), body(mine));
    d.base = { rev, text };
    if (merged === null) {
      d.conflict = { ancestor: joinFront(front(text), body(was)), ancestorRev: wasRev, theirs: text, theirsRev: rev, theirsAuthor: null };
      d.text = joinFront(front(text), body(mine));
    } else d.text = joinFront(front(text), merged);
    // The refused save goes again, onto the new file.
    if (isDirty(d) && !d.conflict) d.wantSave = this.now();
    d.version++;
    const key = this.#fk(doc, file, path);
    if (key !== d.key) this.#rekeyDraft(d, key, doc.key);
  }

  /** Drop a draft; the intents its write in flight, or its resend, carried are shown as failed, never left in flight. */
  #drop(d: Draft, why = "This page is gone."): void {
    const carried = [...(d.ticket?.intents ?? []), ...(d.resend?.intents ?? [])];
    for (const i of this.intents) if (carried.includes(i.id)) { i.state = "failed"; i.error = why; }
    this.drafts.delete(d.key);
  }

  #orphan(d: Draft, o: Orphan): void {
    d.orphan = o;
    // Its target is gone: a conflict or a move toward it is over, the text kept as it is (gate 12 #3, 13 #6).
    d.conflict = null;
    d.moving = null;
    // Its own key: a new page under the same name gets a writable draft beside it (gate 4 #4).
    if (!d.key.startsWith("orphan:")) this.#rekeyDraft(d, `orphan:${++this.#orphans}:${d.key}`, d.docKey);
    // The write in flight is abandoned with its target: the intents it carried are shown as failed, never dropped.
    for (const i of this.intents) if (d.ticket?.intents.includes(i.id) || d.resend?.intents.includes(i.id)) { i.state = "failed"; i.error = o.kind === "document" ? "This document was deleted." : "This page was deleted."; }
    d.ticket = null;
    d.wantSave = null;
    d.resend = null;
  }

  // ---- conflicts ----------------------------------------------------------------------------------------------------

  /**
   * An explicit transition out of a conflict: Keep mine sends the text over theirs (base_rev = theirs, an overwrite);
   * Take theirs makes theirs the text; Mark resolved (after editing in Raw) is Keep mine with that text.
   */
  resolveConflict(key: string, how: "mine" | "theirs" | { text: string }): void {
    const d = this.drafts.get(key);
    if (!d?.conflict) return;
    const c = d.conflict;
    d.conflict = null;
    if (how === "theirs") {
      d.base = { rev: Math.max(d.base.rev, c.theirsRev), text: c.theirs };
      d.text = c.theirs;
    } else {
      if (typeof how === "object") d.text = how.text;
      d.base = { rev: Math.max(d.base.rev, c.theirsRev), text: c.theirs };
      if (isDirty(d)) d.wantSave = this.now();
    }
    d.version++;
    this.#bump();
  }

  // ---- orphans and recovery (I6) ------------------------------------------------------------------------------------

  /** Discard an orphaned draft, or a metadata recovery. */
  discardOrphan(key: string): void {
    const d = this.drafts.get(key);
    if (!d) return;
    if (d.orphan) this.drafts.delete(key);
    else if (d.recovery) d.recovery = null;
    this.#gc(d.docKey);
    this.#bump();
  }

  /**
   * Recovery's "Apply title and tags": the retained front matter goes to the server as one intent, which applies the
   * title and tags it reads there (gate #10: never a parse of older text). Recovery clears only once that is queued.
   */
  applyRecovery(key: string): boolean {
    const d = this.drafts.get(key);
    if (!d?.recovery) return false;
    if (!this.addIntent(d.docKey, { kind: "front", value: d.recovery.front })) return false;
    d.recovery = null;
    this.#bump();
    return true;
  }

  /** An orphan saved as a New document: its text goes into a new one (`openNew`), and the orphan is dropped. */
  orphanToNew(key: string): string | null {
    const d = this.drafts.get(key);
    if (!d?.orphan) return null;
    const docKey = this.openNew();
    const draft = this.drafts.get(docKey)!;
    // The whole text, its front matter too: a title or field typed in Raw goes along, the one held in recovery when
    // there is one (gate 4 #2); the server gives it a new ID.
    draft.text = joinFront(d.recovery?.front ?? front(d.text), body(d.text));
    draft.version++;
    draft.wantSave = this.now();
    if (!front(draft.text)) this.addIntent(docKey, { kind: "title", value: this.pageTitle(d.docKey, d.file) });
    // Front matter edited on the page too, besides the one held in recovery: the new document takes the recovery's,
    // and the orphan stays with the page's, so neither is lost (gate 32 #6).
    if (d.recovery && front(d.text) !== front(d.base.text)) d.recovery = null;
    else this.drafts.delete(key);
    this.#gc(d.docKey);
    this.#bump();
    return docKey;
  }

  // ---- locking operations (I5) --------------------------------------------------------------------------------------

  /**
   * Start a replacing operation on a document: lock (every view read-only), drain (outstanding answers), flush (its
   * dirty drafts and queued intents), then one verb with its anchors and bases taken then. Refused while the document
   * has a conflict or another lock. Returns the op's token, or why not.
   */
  startOp(docKey: string, intent: OpIntent): { opId: number } | { refused: string } {
    const doc = this.docs.get(docKey);
    if (!doc || doc.isNew) return { refused: "Save the document first." };
    if (doc.lock) return { refused: "Another change to this document is still running." };
    if (this.#draftsOf(docKey).some((d) => d.conflict && !d.orphan)) return { refused: "A page has a conflict: resolve it first." };
    // Its pages are being read again (a page moved under a save): the op waits for what is there now.
    if (!doc.loaded || this.#draftsOf(docKey).some((d) => d.moving)) return { refused: "This document is being read again: try in a moment." };
    // Restore, and deleting a single file, need only edit: an identified file outside docs/ is never restructured (it
    // cannot be converted) but may be deleted, as the server allows.
    const editOnly = intent.kind === "restore" || (intent.kind === "delete-document" && !doc.folder);
    if (!doc.can.edit || (!editOnly && !doc.can.restructure)) return { refused: "You may not change this document's pages." };
    // Typed header text is committed first: it goes out in the flush.
    this.commitHeader(docKey);
    // Every file the user could see when choosing: the tree's pages and the drafts (gate 7 #1, the op's scope).
    const seen: Record<string, number> = Object.fromEntries(flatten(doc.pages).map((x) => [x.file, doc.rev]));
    if (doc.folder) seen["index.md"] = doc.rev;
    for (const d of this.#draftsOf(docKey)) if (!d.orphan) seen[d.file] = d.base.rev;
    // Tokens are unique across the session (gate 8 #3): a late answer from a document left and opened again is never
    // taken for a new op's. A Delete page carries the subtree chosen (gate 8 #1).
    doc.opSeq = ++this.#ops;
    const node = intent.kind === "delete-page" ? flatten(doc.pages).find((x) => x.file === intent.file) : undefined;
    doc.lock = { opId: doc.opSeq, intent, phase: "drain", at: this.now(), seen, ...(node ? { scope: flatten([node]).map((x) => x.file) } : {}) };
    doc.opError = null;
    this.#bump();
    return { opId: doc.lock.opId };
  }

  /** The lock's next phase, when its condition holds; the verb request once the flush is done. */
  #advance(doc: Doc, out: Req[]): void {
    const lock = doc.lock!;
    const drafts = this.#draftsOf(doc.key).filter((d) => !d.orphan);
    if (drafts.some((d) => d.moving)) return this.#abort(doc, "Another writer moved a page: try again.");
    // A write whose outcome could not be read blocks the drain: the op stops instead of waiting for ever (gate #8).
    if (drafts.some((d) => d.receiptError)) return this.#abort(doc, "A save's outcome is unknown: save again, then retry.");
    // A write to send again (its receipt said not committed) is outstanding too: it settles before the verb (gate 3 #5).
    const inFlight = drafts.some((d) => d.ticket || d.resend) || this.intents.some((i) => i.docKey === doc.key && i.state === "inflight");
    if (lock.phase === "drain" && !inFlight) lock.phase = "flush";
    if (lock.phase === "flush" && !inFlight) {
      const pending = drafts.some((d) => isDirty(d)) || this.intents.some((i) => i.docKey === doc.key && i.state === "pending");
      if (!pending) lock.phase = "verb";
    }
    if (lock.phase === "verb") {
      lock.phase = "sent";
      out.push(this.#verb(doc, lock));
    }
  }

  /** The verb, with its anchors and the bases of the files it replaces or deletes, as they are now. */
  #verb(doc: Doc, lock: Lock): Req {
    const i = lock.intent;
    const target = { id: doc.id };
    // What the user saw when choosing the op (gate 26 #1): a read or another file's answer during the lock never
    // advances it; only our own unmerged save of that file does (#answer).
    const baseOf = (file: string) => lock.seen[file] ?? this.#draftsOf(doc.key).find((d) => d.file === file && !d.orphan)?.base.rev ?? doc.rev;
    const files = doc.folder ? ["index.md", ...flatten(doc.pages).map((p) => p.file)] : [doc.path!.split("/").pop()!];
    switch (i.kind) {
      case "add": {
        const bases = doc.folder ? undefined : { [files[0]!]: baseOf(files[0]!) };
        return { kind: "op", docKey: doc.key, opId: lock.opId, route: "docs.pages", body: { ...target, seen: lock.seen, op: { kind: "add", title: i.title, ...(i.body !== undefined ? { body: i.body } : {}), parent: i.parent ?? null, after: i.after ?? null }, ...(bases ? { bases } : {}) } };
      }
      case "move":
        return { kind: "op", docKey: doc.key, opId: lock.opId, route: "docs.pages", body: { ...target, seen: lock.seen, op: { kind: "move", file: i.file, ...i.to } } };
      case "delete-page": {
        // The page and its whole subtree as this reader's tree has it (a moved-in subpage keeps its file name).
        const node = flatten(doc.pages).find((p) => p.file === i.file);
        const bases = Object.fromEntries((node ? flatten([node]) : []).map((p) => [p.file, baseOf(p.file)]));
        return { kind: "op", docKey: doc.key, opId: lock.opId, route: "docs.pages", body: { ...target, seen: lock.seen, ...(lock.scope ? { scope: lock.scope } : {}), op: { kind: "delete", file: i.file }, bases } };
      }
      case "restore":
        return { kind: "op", docKey: doc.key, opId: lock.opId, route: "docs.restore", body: { ...target, seen: lock.seen, file: i.file, rev: `r${i.rev}`, bases: { [i.file]: baseOf(i.file) } } };
      case "delete-document":
        return { kind: "op", docKey: doc.key, opId: lock.opId, route: "docs.delete", body: { ...target, seen: lock.seen, bases: Object.fromEntries(files.map((f) => [f, baseOf(f)])) } };
    }
  }

  #abort(doc: Doc, why: string): void {
    doc.lock = null;
    doc.opError = why;
    if (doc.missedRev > doc.rev) { doc.epoch = ++this.#epoch; doc.loaded = false; }
    doc.missedRev = 0;
  }

  /**
   * The op's answer, admitted only for its active token: the drafts it wrote take what it stored, moved files re-key,
   * the document takes the payload, its epoch moves (older reads are dropped), and the lock is released.
   */
  answerOp(docKey: string, opId: number, a: { stored?: Record<string, string | null> | string; rev?: number; document?: DocPayload | null; converted?: { from: string; to: string; file: string; index: string } | null; deleted?: string[]; path?: string; file?: string }): boolean {
    const doc = this.docs.get(docKey);
    if (!doc?.lock || doc.lock.opId !== opId || doc.lock.phase !== "sent") return false;
    const intent = doc.lock.intent;
    doc.lock = null;
    doc.epoch = ++this.#epoch;
    if (a.converted && a.document) {
      // The single file is now the folder's first page: its draft re-keys with it (same ID; `path:` gets one).
      const old = this.#draftsOf(docKey).find((d) => d.path === a.converted!.from && !d.orphan);
      const key = this.#rekeyDoc(doc, a.document.id, a.converted.index);
      if (old) { old.path = a.converted.to; old.file = a.converted.file; this.#rekeyDraft(old, fileKey(a.document.id, a.converted.file, a.converted.to), key); }
      doc.movedTo = { id: a.document.id, path: a.converted.index };
    }
    if (intent.kind === "delete-document") {
      // Shown deleted until it is opened again, whatever was seen during the lock (option B, rule 4).
      doc.deleted = { by: null, rev: a.rev ?? null };
      doc.missedRev = 0;
      for (const d of this.#draftsOf(doc.key)) if (d.recovery) this.#orphan(d, { kind: "document", by: null, rev: a.rev ?? null }); else if (!d.orphan) this.drafts.delete(d.key);
      doc.left = true;
      this.#gc(doc.key);
      this.#bump();
      return true;
    }
    const stored = typeof a.stored === "string" ? (a.path ? { [a.path]: a.stored } : {}) : a.stored ?? {};
    for (const [path, text] of Object.entries(stored)) {
      // Never an orphan: a new page under a deleted one's name is another file (gate 5 #1).
      const d = this.#draftsOf(doc.key).find((x) => x.path === path && !x.orphan);
      if (!d) continue;
      // Deleted: a front matter still in recovery (never committed) stays, as an orphan's (gate 2 #6).
      if (text === null) { if (d.recovery) this.#orphan(d, { kind: "page", by: null, rev: a.rev ?? null }); else if (!d.orphan) this.drafts.delete(d.key); continue; }
      d.base = { rev: a.rev ?? a.document?.rev ?? d.base.rev, text };
      d.text = text;
      d.version++;
    }
    if (a.document) this.liveRead(doc.key, doc.epoch, a.document);
    // A live update dropped during the lock is newer than this answer's snapshot: read again (gate 27 #6).
    if (doc.missedRev > (a.document?.rev ?? a.rev ?? 0)) { doc.epoch = ++this.#epoch; doc.loaded = false; }
    doc.missedRev = 0;
    this.#bump();
    return true;
  }

  /**
   * The op failed, or timed out (its token retires): every draft is kept, and a read by ID settles what is stored (the
   * op may have applied): `pump` asks it.
   */
  failOp(docKey: string, opId: number, why: string): boolean {
    const doc = this.docs.get(docKey);
    if (!doc?.lock || doc.lock.opId !== opId) return false;
    doc.lock = null;
    doc.opError = why;
    doc.epoch = ++this.#epoch;
    doc.loaded = false;
    this.#bump();
    return true;
  }

  // ---- keys (I6) ----------------------------------------------------------------------------------------------------

  /** Re-key a document (and its drafts, intents and UI) to its ID; returns its key now. */
  #rekeyDoc(doc: Doc, id: string | null, path: string | null): string {
    if (!id || doc.id === id) { if (path) doc.path = path; return doc.key; }
    const old = doc.key;
    const key = docKeyOf(id, null);
    doc.id = id;
    if (path) doc.path = path;
    if (old === key) return key;
    this.#aliases.set(old, key);
    // Already open by its ID (gate 21 #3): this session folds into that one, which keeps its lock, revision and drafts;
    // this one, moved to the ID, is left to go.
    const there = this.docs.get(key);
    if (there && there !== doc) {
      for (const i of this.intents) if (i.docKey === old) i.docKey = key;
      for (const d of [...this.drafts.values()].filter((x) => x.docKey === old)) {
        const k = fileKey(id, d.file, d.path);
        if (this.drafts.has(k) || !(isDirty(d) || d.ticket || d.conflict || d.recovery)) { if (isDirty(d) || d.conflict || d.recovery) { d.docKey = key; this.#orphan(d, { kind: "page", by: null, rev: null }); } else this.drafts.delete(d.key); }
        else this.#rekeyDraft(d, k, key);
      }
      doc.movedTo = { id, path: doc.path ?? path ?? "" };
      doc.left = true;
      this.#gc(old);
      return key;
    }
    this.#move(old, key);
    doc.key = key;
    for (const d of [...this.drafts.values()].filter((x) => x.docKey === old)) this.#rekeyDraft(d, fileKey(id, d.file, d.path), key);
    if (!doc.movedTo) doc.movedTo = { id, path: doc.path ?? path ?? "" };
    return key;
  }

  #move(oldDocKey: string, newDocKey: string): void {
    const doc = this.docs.get(oldDocKey);
    if (!doc || oldDocKey === newDocKey) return;
    this.docs.delete(oldDocKey);
    this.docs.set(newDocKey, doc);
    for (const i of this.intents) if (i.docKey === oldDocKey) i.docKey = newDocKey;
    for (const [k, v] of [...this.ui]) {
      const [dk, file] = JSON.parse(k) as [string, string];
      if (dk === oldDocKey) { this.ui.delete(k); this.ui.set(JSON.stringify([newDocKey, file]), v); }
    }
  }

  /** A draft and its outstanding ticket move to a new key together. */
  #rekeyDraft(d: Draft, key: string, docKey: string): void {
    if (d.key !== key) {
      this.drafts.delete(d.key);
      const seq = this.#seq.get(d.key);
      if (seq !== undefined) this.#seq.set(key, seq);
      d.key = key;
      if (d.ticket) d.ticket.key = key;
      if (d.resend) d.resend.key = key;
      this.drafts.set(key, d);
    }
    d.docKey = docKey;
  }

  /** Re-key by hand (the store, after a route change it made). */
  rekey(oldKey: string, newKey: string): void {
    const doc = this.docs.get(oldKey);
    if (doc && newKey.startsWith("doc:")) this.#rekeyDoc(doc, decodeURIComponent(newKey.slice(4)), doc.path);
    this.#bump();
  }

  // ---- queries ------------------------------------------------------------------------------------------------------

  /** A file's draft key in a document (by its ID). */
  #fk(doc: Doc, file: string, path: string | null): string {
    return fileKey(doc.id, file, path);
  }

  #draftsOf(docKey: string): Draft[] {
    return [...this.drafts.values()].filter((d) => d.docKey === docKey);
  }
  draftsOf(docKey: string): Draft[] { return this.#draftsOf(docKey); }
  draft(key: string): Draft | undefined { return this.drafts.get(key); }
  doc(key: string): Doc | undefined { return this.docs.get(key); }
  /**
   * The document a key names now, following its re-keys (`new:` → `doc:`, `path:` → `doc:`): what a view opened under
   * the first key shows. Transitions take exact keys.
   */
  current(key: string): Doc | undefined {
    for (let k: string | undefined = key, n = 0; k && n < 16; k = this.#aliases.get(k), n++) { const d = this.docs.get(k); if (d) return d; }
    return undefined;
  }
  #aliases = new Map<string, string>();

  /** The draft of a document's file, by file name. */
  draftFor(docKey: string, file: string): Draft | undefined {
    // The writable one first: an orphan of a page deleted and made again under the same name stays beside it.
    const all = this.#draftsOf(docKey).filter((d) => d.file === file);
    return all.find((d) => !d.orphan) ?? all[0];
  }

  /** What the status line says for a file. */
  status(key: string): "conflict" | "orphan" | "saving" | "unsaved" | "error" | "saved" | "locked" | "readonly" | "clean" {
    const d = this.drafts.get(key);
    const doc = d && this.docs.get(d.docKey);
    if (!d || !doc) return "clean";
    if (d.orphan) return "orphan";
    if (d.conflict) return "conflict";
    if (doc.lock) return "locked";
    // A receipt that could not be read is an error to show, though its ticket stays for the retry (gate 9 #6).
    if (d.failed || d.receiptError) return "error";
    if (d.ticket || d.resend || d.moving) return "saving";
    if (d.readOnly) return "readonly";
    if (isDirty(d)) return "unsaved";
    return d.saved ? "saved" : "clean";
  }

  /** The leave guard's two entries for a document (unsaved.ts): the prompt's and the unload's. */
  unsaved(docKey: string): { prompt: boolean; unload: boolean; orphans: string[] } {
    const doc = this.docs.get(docKey);
    if (!doc) return { prompt: false, unload: false, orphans: [] };
    const drafts = this.#draftsOf(docKey);
    const untitledNew = doc.isNew && (drafts.some(isDirty) || this.intents.some((i) => i.docKey === docKey));
    const orphans = drafts.filter((d) => d.orphan).map((d) => d.file);
    return {
      prompt: drafts.some((d) => d.conflict) || untitledNew || orphans.length > 0,
      unload: !!doc.lock || doc.typed.title !== null || Object.keys(doc.typed.rename).length > 0 || drafts.some((d) => isDirty(d) || d.ticket || d.orphan || d.failed || d.recovery || d.resend || d.receiptError || d.moving) || this.intents.some((i) => i.docKey === docKey),
      orphans,
    };
  }

  /** The documents left with something unsaved (the Shell's "Unsaved changes in <title>"). */
  unsavedElsewhere(): { docKey: string; title: string; failed: Intent[] }[] {
    return [...this.docs.values()].filter((d) => d.left && this.unsaved(d.key).unload).map((d) => ({ docKey: d.key, title: this.shownTitle(d.key) || d.path || "New document", failed: this.intents.filter((i) => i.docKey === d.key && i.state === "failed") }));
  }

  // ---- transient UI (I8) --------------------------------------------------------------------------------------------

  // Keyed by the pair itself: no separator a key or a file name could hold (gate 31 #9).
  uiOf(docKey: string, file: string): Record<string, unknown> {
    return this.ui.get(JSON.stringify([docKey, file])) ?? {};
  }
  setUi(docKey: string, file: string, patch: Record<string, unknown>): void {
    const k = JSON.stringify([docKey, file]);
    this.ui.set(k, { ...(this.ui.get(k) ?? {}), ...patch });
    this.#bump();
  }
}
