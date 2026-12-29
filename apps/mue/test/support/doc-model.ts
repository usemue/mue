// The model test's driver and oracle (plan r4, step 5). A seed is a run of steps: the user (edits in WYSIWYG and Raw on
// line 1, next to and inside the front matter, saves, Mod-S, blur, title and tag intents, renames, every op, resolving
// conflicts, page switches, navigating away and back, leaving, New documents), another writer (edits, conversions,
// deletes, path reuse) and the network (a request executes, its answer arrives, out of order, or is lost after the
// commit, or times out before it). The session is driven exactly as doc-session-store.ts drives it.
//
// The oracle is independent of the session's merge bookkeeping: every line a user edit adds carries a unique MINE#n
// marker, every line the other writer adds an OTHER#n marker, and no edit removes a marker line. So a lost or reverted
// edit is a missing marker. A marker may go only by an explicit transition that supersedes it, which the driver records
// (Take theirs, a discard, a Restore, Delete page or Delete document, the other writer deleting a file it stored in).
// After every step: O2–O4, O6–O8; after the quiesce (everything delivered, conflicts resolved with Keep mine): O5, the
// surviving drafts equal HEAD, the markers, the intents and one document per create key.
import { DocSession, isDirty, type Doc, type Draft, type Outcome, type Req } from "../../src/web/doc-session.ts";
import { freeFile, splitFront } from "../../src/domain/doc-pages.ts";
import type { Docs, Result } from "./fake-docs.ts";
import { rng, type Rng } from "./doc-gen.ts";

export interface Net { id: number; req: Req; state: "queued" | "executed"; result?: Result; abandoned: boolean }
export type Fault = { step: number; check: string; detail: string };

const MARK = /(MINE|OTHER)#(?:s\d+-)?\d+/g;
const markers = (t: string) => new Set(t.match(MARK) ?? []);

/** A user edit: a new line with a marker (on line 1, next to the front matter, in the body or at the end), or a body line changed. Never removes a marker. */
export function userEdit(r: Rng, text: string, mark: string, where: "body" | "raw"): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(eol);
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const bodyStart = close >= 0 ? close + 1 : 0;
  const choice = where === "raw" ? r.pick(["front", "line1", "next", "body", "end"] as const) : r.pick(["next", "body", "body", "end", "replace"] as const);
  if (choice === "front" && close > 0) lines.splice(1 + r.int(close), 0, `note${mark.replace(/\D/g, "")}: ${mark}`);
  else if (choice === "line1" && close < 0) lines.splice(0, 0, `${mark} first line`);
  else if (choice === "next" || choice === "line1") lines.splice(bodyStart, 0, `${mark} next to the front matter`);
  else if (choice === "end") lines.splice(lines.length - (lines.at(-1) === "" ? 1 : 0), 0, `${mark} at the end`);
  else if (choice === "replace") {
    const candidates = lines.map((_, i) => i).filter((i) => i >= bodyStart && !/(MINE|OTHER)#/.test(lines[i]!) && lines[i] !== "---");
    if (candidates.length) lines[r.pick(candidates)] = `${mark} replaced a line`;
    else lines.splice(bodyStart, 0, `${mark} replaced nothing`);
  } else lines.splice(bodyStart + r.int(Math.max(1, lines.length - bodyStart)), 0, `${mark} in the body`);
  return lines.join(eol);
}

/** The other writer's edit: a marker line in the body, or a new title. Never removes a marker. */
function otherEdit(r: Rng, text: string, mark: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(eol);
  const close = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  const t = close > 0 ? lines.findIndex((l, i) => i < close && l.startsWith("title:")) : -1;
  // A new title carries no marker (the user's own title intent may replace it later, as it should).
  if (t > 0 && r.chance(0.25)) lines[t] = `title: Maya ${mark.replace(/\D/g, "")}`;
  // Often right next to the front matter, where the user types too: the edits collide.
  else lines.splice((close >= 0 ? close + 1 : 0) + (r.chance(0.4) ? 0 : r.int(Math.max(1, lines.length - close - 1))), 0, `${mark} by maya`);
  return lines.join(eol);
}

export class World {
  s: DocSession;
  net: Net[] = [];
  faults: Fault[] = [];
  step = 0;
  #nid = 0;
  #mark = 0;
  /** Markers accepted into the session, and the ones an explicit transition superseded. */
  mine = new Set<string>();
  /** The draft each user marker was typed into, and each draft's last path (gate #13: a marker must stay at home). */
  home = new Map<string, Draft>();
  #lastPath = new WeakMap<Draft, string>();
  others = new Set<string>();
  gone = new Set<string>();
  /** Where each draft's base revision was last (O3: it never decreases). */
  #baseRev = new WeakMap<Draft, number>();
  /** The documents a current-epoch deletion was delivered for (O7). */
  #deletedSeen = new WeakSet<Doc>();
  #conflicted = new WeakSet<Draft>();
  #orphanText = new WeakMap<Draft, string>();
  #recoveryFront = new WeakMap<Draft, string>();
  active: { doc: Doc; file: string } | null = null;
  history: ({ id: string } | { path: string })[] = [];
  lockedEditsRefused = 0;
  /** What each step did, for the replayable trace. */
  log: string[] = [];
  say(x: string) { this.log.push(`${this.step}: ${x}`); }
  constructor(public srv: Docs, public prefix = "", public seedDocs: string[]) {
    let t = 0;
    this.s = new DocSession(() => ++t);
  }

  mark(kind: "MINE" | "OTHER") { return `${kind}#${this.prefix}${++this.#mark}`; }
  fault(check: string, detail: string) { this.faults.push({ step: this.step, check, detail }); }

  // ---- the network ----

  pump() {
    for (const req of this.s.pump()) {
      if (req.kind === "op") {
        // O4: when the verb goes, every input accepted before the lock was flushed (no draft of it is dirty).
        const dirty = this.s.draftsOf(req.docKey).filter((d) => !d.orphan && isDirty(d));
        if (dirty.length) this.fault("O4", `verb sent with ${dirty.map((d) => d.key).join(", ")} dirty`);
      }
      this.net.push({ id: ++this.#nid, req, state: "queued", abandoned: false });
    }
  }

  async execute(n: Net) {
    const save = n.req.kind === "save" ? n.req : null;
    const before = save?.body["doc_id"] ? await this.srv.head() : null;
    n.result = await this.srv.call(this.#route(n.req), this.#body(n.req));
    n.state = "executed";
    // O6: a save bound to a document and file landed on that file.
    if (before && save && "ok" in n.result && !n.result.ok.replayed) {
      const id = save.body["doc_id"] as string, path = save.body["path"] as string;
      const holder = [...before].find(([p, t]) => (p === path || (p.endsWith("/index.md") && path.startsWith(p.slice(0, -8)))) && new RegExp(`^id: ${id}\\r?$`, "m").test(t.split(/\r?\n---/)[0] ?? ""));
      if (!holder) this.fault("O6", `save to ${path} committed though ${id} did not hold it`);
    }
    if (n.abandoned) this.net = this.net.filter((x) => x !== n);
  }

  #route(r: Req): string {
    switch (r.kind) {
      case "save": return "docs.write";
      case "create": return "docs.create";
      case "meta": return "docs.meta";
      case "rename": return "docs.pages";
      case "receipt": return "docs.receipt";
      case "read": return "docs.document";
      case "op": return r.route;
    }
  }
  #body(r: Req): Record<string, any> {
    if (r.kind === "receipt") return { write_id: r.writeId };
    if (r.kind === "read") return r.by;
    return r.body;
  }

  /** Deliver an executed answer, or lose it (the client sees an uncertain outcome). */
  /** Each draft's text before a transition, so an orphan or recovery it creates is held to those bytes (gate 8 #5). */
  #before = new Map<Draft, string>();
  #snapshot() {
    this.#before = new Map([...this.s.drafts.values()].map((d) => [d, d.text]));
  }
  /** After a transition: a draft newly orphaned keeps exactly its text; a new recovery holds its front matter. */
  #expectRetained() {
    for (const d of this.s.drafts.values()) {
      const was = this.#before.get(d);
      if (was === undefined) continue;
      if (d.orphan && !this.#orphanText.has(d)) {
        if (d.text !== was) this.fault("O1", `${d.key}: orphaned with other bytes than it had`);
        this.#orphanText.set(d, was);
      }
      if (d.recovery && !this.#recoveryFront.has(d)) {
        if (d.recovery.front !== splitFront(was).front) this.fault("O1", `${d.key}: recovery holds other front matter than it had`);
        this.#recoveryFront.set(d, d.recovery.front);
      }
    }
  }

  deliver(n: Net, lost = false) {
    this.#snapshot();
    try {
      this.#deliver(n, lost);
    } finally {
      this.#expectRetained();
    }
  }

  #deliver(n: Net, lost: boolean) {
    this.net = this.net.filter((x) => x !== n);
    if (n.abandoned) return;
    const out: Outcome<any> = lost || !n.result ? { uncertain: "network" } : "ok" in n.result ? { ok: n.result.ok } : { refused: n.result.refused };
    const r = n.req;
    const doc = "docKey" in r ? this.s.doc(r.docKey) : undefined;
    switch (r.kind) {
      case "save": case "create": case "meta": case "rename": {
        this.count("uncertain" in out ? `${r.kind}:uncertain` : "ok" in out ? `${r.kind}:${out.ok.merged ? "merged" : out.ok.replayed ? "replayed" : "ok"}` : `${r.kind}:${out.refused.code}`);
        const d = this.s.draft(r.ticket.key);
        const docOf = d && this.s.doc(d.docKey);
        if ("refused" in out && out.refused.code === "page_deleted" && out.refused["document_deleted"] && docOf) this.#deletedSeen.add(docOf);
        return this.s.deliver(r.ticket, out);
      }
      case "receipt":
        this.count("uncertain" in out ? "receipt:uncertain" : "ok" in out ? "receipt:committed" : `receipt:${out.refused.code}`);
        return this.s.deliverReceipt(r.ticket, out);
      case "op":
        this.count("uncertain" in out ? "op:uncertain" : "ok" in out ? `op:${r.route}:${(r.body["op"] as { kind?: string } | undefined)?.kind ?? ""}` : `op:${out.refused.code}`);
        if ("ok" in out) {
          if (doc && this.s.answerOp(r.docKey, r.opId, out.ok)) this.#opLanded(doc, r, out.ok);
        } else this.s.failOp(r.docKey, r.opId, "refused" in out ? out.refused.code : "timeout");
        return;
      case "read":
        if ("ok" in out) {
          if (doc?.id && out.ok.id !== doc.id && r.epoch >= doc.epoch && !doc.lock) this.#deletedSeen.add(doc);
          this.s.liveRead(r.docKey, r.epoch, out.ok);
        }
        else if ("refused" in out) {
          const gone = out.refused.code === "deleted" || (out.refused.code === "not_found" && "path" in r.by && !doc?.id && !out.refused["moved_to"]);
          if (gone && doc && r.epoch >= doc.epoch && !doc.lock) this.#deletedSeen.add(doc);
          this.s.readFailed(r.docKey, r.epoch, out.refused);
        }
    }
  }

  /** A user's Delete document seen by its own answer (O7). Markers it and the other ops superseded are found in the log. */
  #opLanded(doc: Doc, r: Extract<Req, { kind: "op" }>, _a: any) {
    if (r.route === "docs.delete") this.#deletedSeen.add(doc);
  }

  // ---- steps ----

  async userStep(r: Rng) {
    const s = this.s;
    const kind = r.pick(["edit", "edit", "edit", "raw", "save", "save", "title", "tag", "rename", "op", "switch", "navigate", "back", "discard", "new", "resolve", "orphan", "read"] as const);
    this.say(`user ${kind} on ${this.active?.doc.key ?? "-"}:${this.active?.file ?? ""}`);
    if (!this.active || !s.doc(this.active.doc.key)) {
      if (kind !== "new") return this.#openSome(r);
    }
    const a = this.active;
    const doc = a?.doc;
    const key = doc && this.#fileKey(doc, a!.file);
    const draft = key ? s.draft(key) : undefined;
    switch (kind) {
      case "edit": case "raw": {
        if (!draft) return;
        const mark = this.mark("MINE");
        const next = userEdit(r, draft.text, mark, kind === "raw" ? "raw" : "body");
        const locked = !!doc!.lock;
        const ok = kind === "raw" ? s.edit(draft.key, next) : s.editBody(draft.key, splitFront(next).body);
        if (locked && ok) this.fault("O4", `edit accepted on locked ${doc!.key}`);
        if (locked && !ok) this.lockedEditsRefused++;
        if (ok) {
          const now = s.draft(draft.key)?.text ?? "";
          for (const m of markers(now)) if (m.startsWith("MINE") && !this.mine.has(m)) {
            this.mine.add(m);
            this.home.set(m, draft);
            if (splitFront(now).front.includes(m)) this.#front.add(m);
          }
        }
        if (ok && r.chance(0.6)) s.requestSave(draft.key);
        return;
      }
      case "save": if (draft) s.requestSave(draft.key); return;
      case "title": if (doc) s.typeHeader(doc.key, { title: `Title ${this.step}` }), r.chance(0.8) && s.commitHeader(doc.key); return;
      case "tag": if (doc) s.addIntent(doc.key, r.chance(0.7) ? { kind: "tag-add", value: r.pick(["garden", "maturity:draft", "planner"]) } : { kind: "tag-remove", value: r.pick(["garden", "maturity:draft"]) }); return;
      case "rename": {
        const page = doc?.folder ? r.pick(flat(doc.pages)) : null;
        if (page && doc) { s.typeHeader(doc.key, { rename: `Page ${this.step}`, file: page.file }); if (r.chance(0.8)) s.commitHeader(doc.key); }
        return;
      }
      case "op": return this.#op(r, doc!);
      case "switch": {
        if (!doc) return;
        if (draft) s.requestSave(draft.key);
        const files = s.draftsOf(doc.key).map((d) => d.file);
        if (files.length) this.active = { doc, file: r.pick(files) };
        return;
      }
      case "navigate": if (doc) { s.leave(doc.key); this.active = null; return this.#openSome(r); } return;
      case "back": {
        const t = this.history.at(-2);
        if (doc && t) { s.leave(doc.key); this.#open(t); }
        return;
      }
      case "discard": {
        if (!doc) return;
        // A confirmed leave discards exactly the conflicted, orphaned and untitled drafts: their markers go with them.
        for (const d of s.draftsOf(doc.key)) if (d.conflict || d.orphan || doc.isNew) for (const m of markers(d.text + (d.recovery?.front ?? ""))) this.gone.add(m);
        s.leave(doc.key, { discard: true });
        this.active = null;
        return;
      }
      case "new": {
        const k = s.openNew();
        const d = s.draft(k)!;
        const mark = this.mark("MINE");
        s.editBody(k, `${mark} a new document\n`);
        this.mine.add(mark);
        this.home.set(mark, d);
        // Titled under the seed's prefix on a shared repo, so its slug is the seed's.
        if (this.prefix || r.chance(0.5)) s.addIntent(k, { kind: "title", value: `${this.prefix}New ${this.step}` });
        s.requestSave(d.key);
        this.active = { doc: s.doc(k)!, file: d.file };
        return;
      }
      case "resolve": {
        const c = [...s.drafts.values()].filter((d) => d.conflict);
        if (!c.length) return;
        const d = r.pick(c);
        if (r.chance(0.7)) this.keepMine(d);
        else {
          for (const m of markers(d.text)) if (!markers(d.conflict!.theirs).has(m)) this.gone.add(m);
          s.resolveConflict(d.key, "theirs");
        }
        return;
      }
      case "orphan": {
        const o = [...s.drafts.values()].filter((d) => d.orphan || d.recovery);
        if (!o.length) return;
        const d = r.pick(o);
        if (d.recovery) {
          for (const m of markers(d.recovery.front)) this.gone.add(m);
          if (r.chance(0.5)) s.applyRecovery(d.key);
          else s.discardOrphan(d.key);
        } else if (r.chance(0.5)) {
          for (const m of markers(d.text)) this.gone.add(m);
          s.discardOrphan(d.key);
        } else {
          // Save as a new document: its whole text goes along, front matter too (gate 3 #6).
          const moved = s.orphanToNew(d.key);
          const to = moved ? s.draftsOf(moved)[0] : undefined;
          if (to) for (const m of markers(d.text)) if (this.home.get(m) === d) this.home.set(m, to);
        }
        return;
      }
      case "read": {
        const req = doc && s.read(doc.key);
        if (req) this.net.push({ id: ++this.#nid, req, state: "queued", abandoned: false });
        return;
      }
    }
  }

  keepMine(d: Draft) {
    for (const m of markers(d.conflict!.theirs)) if (!markers(d.text).has(m)) this.gone.add(m);
    this.s.resolveConflict(d.key, "mine");
  }

  #fileKey(doc: Doc, file: string): string | undefined {
    return this.s.draftFor(doc.key, file)?.key;
  }

  #op(r: Rng, doc: Doc) {
    const pages = flat(doc.pages);
    const kind = r.pick(["add", "add", "move", "delete-page", "restore", "delete-document"] as const);
    let intent: Parameters<DocSession["startOp"]>[1];
    switch (kind) {
      case "add": intent = { kind: "add", title: `Added ${this.step}`, ...(doc.folder && pages.length && r.chance(0.3) ? { after: r.pick(pages).file } : {}) }; break;
      case "move": if (pages.length < 2) return; intent = { kind: "move", file: pages[0]!.file, to: { after: pages.at(-1)!.file } }; break;
      case "delete-page": if (!doc.folder || pages.length < 2) return; intent = { kind: "delete-page", file: r.pick(pages).file }; break;
      case "restore": {
        const d = r.pick(this.s.draftsOf(doc.key).filter((x) => !x.orphan));
        if (!d || d.base.rev < 2) return;
        intent = { kind: "restore", file: d.file, rev: 1 + r.int(d.base.rev - 1) };
        break;
      }
      case "delete-document": if (r.chance(0.5)) return; intent = { kind: "delete-document" }; break;
    }
    this.s.startOp(doc.key, intent);
  }

  #openSome(r: Rng) {
    const t = r.pick(this.seedDocs);
    return this.#open(t.startsWith("doc_") ? { id: t } : { path: t });
  }
  #open(t: { id: string } | { path: string }) {
    const k = this.s.open(t);
    this.history.push(t);
    this.active = { doc: this.s.doc(k)!, file: "" };
    const d = this.s.draftsOf(k)[0];
    if (d) this.active.file = d.file;
  }

  async otherStep(r: Rng) {
    const head = await this.srv.head();
    await this.#otherStep(r, head);
    // Whatever files the other writer's step deleted, the markers stored in them are superseded by that delete.
    const after = await this.srv.head();
    for (const [p, t] of head) if (!after.has(p)) for (const m of markers(t)) this.gone.add(m);
  }

  async #otherStep(r: Rng, head: Map<string, string>) {
    const paths = [...head.keys()].filter((p) => p.startsWith(`docs/${this.prefix}`) && p.endsWith(".md"));
    if (!paths.length) return;
    // Half the time the file the user has open.
    const mine = this.active ? this.s.draftFor(this.active.doc.key, this.active.file)?.path : null;
    const p = mine && head.has(mine) && r.chance(0.5) ? mine : r.pick(paths);
    const kind = r.pick(["edit", "edit", "edit", "edit", "edit", "edit", "convert", "delete-page", "delete-doc", "reuse", "add-page", "move", "move-folder"] as const);
    this.say(`other ${kind} ${p}`);
    // Markers stored in a file the other writer deletes are superseded by that delete.
    const lose = (ps: string[]) => { for (const x of ps) for (const m of markers(head.get(x) ?? "")) this.gone.add(m); };
    switch (kind) {
      case "edit": {
        const mark = this.mark("OTHER");
        let marked = false;
        const rev = await this.srv.other.edit(p, (t) => { const next = otherEdit(r, t, mark); marked = next.includes(mark); return next; });
        if (rev !== null && marked) this.others.add(mark);
        return;
      }
      case "convert": if (!p.endsWith("/index.md")) await this.srv.other.convert(p); return;
      // A single file renamed in one commit, its ID kept (docs.batch, mue sync): the session follows it by ID (gate 19).
      case "move": if (!p.endsWith("/index.md")) await this.srv.other.move(p, p.replace(/(-moved)*\.md$/, "-moved.md")); return;
      // A multi-page document's whole folder moved in one commit (gate 21 #2).
      case "move-folder": {
        const idx = paths.find((x) => x.endsWith("/index.md"));
        if (idx) await this.srv.other.moveFolder(idx.slice(0, -9), `${idx.slice(0, -9)}-moved`);
        return;
      }
      case "delete-page": {
        const idx = paths.find((x) => x.endsWith("/index.md"));
        if (!idx) return;
        const pages = paths.filter((x) => x.startsWith(idx.slice(0, -8)) && x !== idx);
        if (pages.length < 2) return;
        const victim = r.pick(pages);
        lose(paths.filter((x) => x === victim || x.startsWith(victim.slice(0, -3) + "/")));
        await this.srv.other.deletePage(idx, victim.slice(idx.length - 8));
        return;
      }
      case "delete-doc": {
        if (r.chance(0.6)) return;
        const folder = p.endsWith("/index.md") ? p.slice(0, -8) : null;
        lose(folder ? paths.filter((x) => x.startsWith(folder)) : [p]);
        await this.srv.other.deleteDoc(p);
        return;
      }
      case "reuse": {
        if (p.endsWith("/index.md")) return;
        lose([p]);
        await this.srv.other.reuse(p, `A new file at the old path ${this.mark("OTHER")}.\n`);
        return;
      }
      case "add-page": {
        const idx = paths.find((x) => x.endsWith("/index.md"));
        if (idx) await this.srv.other.addPage(idx, `Maya ${this.step}`);
        return;
      }
    }
  }

  async netStep(r: Rng) {
    if (!this.net.length) return;
    const n = r.pick(this.net);
    const what = r.next();
    this.say(`net ${n.state === "queued" ? (what < 0.08 && !n.abandoned ? "timeout" : "execute") : what < 0.08 ? "lose" : "deliver"} #${n.id} ${n.req.kind}${"ticket" in n.req ? ` ${n.req.ticket.key}` : ""}${n.result ? ` → ${"ok" in n.result ? "ok" : n.result.refused.code}` : ""}`);
    if (n.state === "queued") {
      if (what < 0.08 && !n.abandoned) {
        // Timed out before it ran: the client gives up (uncertain); the request may still run later, unanswered.
        n.abandoned = true;
        this.deliverUncertain(n);
      } else await this.execute(n);
    } else this.deliver(n, what < 0.08);
  }

  /** Time passes: the store's autosave (1.5 s after the last edit) comes due for every dirty draft. */
  autosave() {
    for (const d of this.s.drafts.values()) if (isDirty(d) && d.wantSave === null && !d.ticket && !d.conflict && !d.orphan) this.s.requestSave(d.key);
  }

  deliverUncertain(n: Net) {
    const { result: _r, ...rest } = n;
    this.deliver({ ...rest, abandoned: false } as Net, true);
    n.abandoned = true;
    if (!this.net.includes(n)) this.net.push(n);
  }

  // ---- checks ----

  /** How often each path of the state model was taken, so a passing run is not a vacuous one. */
  seen: Record<string, number> = {};
  count(k: string) { this.seen[k] = (this.seen[k] ?? 0) + 1; }

  async check() {
    const s = this.s;
    // O1: nothing the user typed is lost or moved at any step: each accepted marker is in the draft it was typed into
    // (its text, its recovery), or stored at that draft's last path.
    const head = await this.srv.head();
    for (const d of s.drafts.values()) if (d.path) { this.#lastPath.set(d, d.path); if (!this.#paths.has(d)) this.#paths.set(d, new Set()); this.#paths.get(d)!.add(d.path); }
    for (const m of this.mine) {
      if (this.gone.has(m) || this.#atHome(m, head)) continue;
      if (!(await this.#supersededInLog(m))) this.fault("O1", `${m} is not in its draft nor stored at its path`);
    }
    for (const d of s.drafts.values()) {
      const doc = s.doc(d.docKey);
      // O3: base.rev never decreases, and base.text is what the server stored at base.rev.
      const was = this.#baseRev.get(d) ?? 0;
      if (d.base.rev < was) this.fault("O3", `${d.key} base went back from r${was} to r${d.base.rev}`);
      this.#baseRev.set(d, d.base.rev);
      if (d.path && d.base.rev > 0) {
        const at = await this.srv.textAt(d.path, d.base.rev);
        if (at !== d.base.text && !d.orphan) this.fault("O3", `${d.key} base at r${d.base.rev} is not what ${d.path} held then`);
      }
      // O2: dirty is computed; a clean draft with nothing in flight is its base.
      if (!isDirty(d) && d.text !== d.base.text) this.fault("O2", d.key);
      // O1, exact (gate 7 #4): an orphan's text and a recovery's front matter are kept byte for byte from the moment
      // they appear until an explicit recovery or discard.
      if (d.orphan) {
        this.count("orphan");
        const was = this.#orphanText.get(d);
        if (was === undefined) this.#orphanText.set(d, d.text);
        else if (was !== d.text) this.fault("O1", `${d.key}: the orphan's text changed`);
      }
      if (d.recovery) {
        this.count("recovery");
        const was = this.#recoveryFront.get(d);
        if (was === undefined) this.#recoveryFront.set(d, d.recovery.front);
        else if (was !== d.recovery.front) this.fault("O1", `${d.key}: the recovery's front matter changed`);
      } else this.#recoveryFront.delete(d);
      if (doc?.lock) this.count(`lock:${doc.lock.phase}`);
      // O8: a conflict is set only when someone else's change, or the user's own competing intent, is in between.
      if (d.conflict && !this.#conflicted.has(d)) {
        this.count("conflict");
        this.#conflicted.add(d);
        const log = await this.srv.log();
        const c = d.conflict;
        const between = log.filter((x) => x.rev > c.ancestorRev && x.rev <= c.theirsRev && (x.author !== "me" || x.kind === "meta" || x.kind === "rename" || x.kind === "restore"));
        if (!between.length && c.theirs !== c.ancestor) this.fault("O8", `${d.key} conflicted with only its own writes between r${c.ancestorRev} and r${c.theirsRev}`);
      } else if (!d.conflict) this.#conflicted.delete(d);
      // O7: "Deleted document" only after a current-epoch deletion was delivered.
      if (doc?.deleted && !this.#deletedSeen.has(doc)) this.fault("O7", `${doc.key} shows deleted with no deletion delivered`);
    }
  }

  async quiesce() {
    // Deliver everything; then the live update every open document gets (a read), and settle again.
    let reads = 0;
    for (let round = 0; round < 600; round++) {
      // Conflicts resolved with Keep mine; an unread receipt asked again (the store retries it, as Mod-S does).
      for (const d of [...this.s.drafts.values()]) {
        if (d.conflict) this.keepMine(d);
        if (d.receiptError) this.s.requestSave(d.key);
      }
      this.autosave();
      this.pump();
      if (!this.net.length) {
        this.pump();
        if (!this.net.length && reads < 2) {
          reads++;
          for (const doc of this.s.docs.values()) {
            const req = this.s.read(doc.key);
            if (req) this.net.push({ id: ++this.#nid, req, state: "queued", abandoned: false });
          }
        }
        if (!this.net.length) return true;
      }
      const n = this.net[0]!;
      this.say(`quiesce ${n.state === "queued" ? "execute" : "deliver"} #${n.id} ${n.req.kind}${n.result ? ` → ${"ok" in n.result ? "ok" : n.result.refused.code}` : ""}`);
      if (n.state === "queued") await this.execute(n);
      else this.deliver(n);
    }
    this.fault("O5", `the session did not settle: ${this.net.map((n) => n.req.kind).join(", ")}; locks: ${[...this.s.docs.values()].filter((d) => d.lock).map((d) => `${d.key}:${d.lock!.phase}`).join(", ")}`);
    return false;
  }

  /** A user marker is in the draft it was typed into, or stored at that draft's last path. */
  #atHome(m: string, head: Map<string, string>): boolean {
    const d = this.home.get(m);
    if (!d) return false;
    // In the region it was typed in (gate 2 #7): a body line stays in a body, a front matter line in front matter (a
    // recovery's, or a converted file's manifest).
    const front = this.#front.has(m);
    const has = (t: string | undefined) => !!t && (front ? splitFront(t).front : splitFront(t).body).includes(m);
    const alive = this.s.drafts.get(d.key) === d;
    if (alive && (has(d.text) || (front && (d.recovery?.front ?? "").includes(m)))) return true;
    for (const q of [...(this.#paths.get(d) ?? []), ...(d.path ? [d.path] : [])]) {
      const stem = q.slice(0, -3);
      const at = [q, front ? `${stem}/index.md` : `${stem}/${freeFile(new Set(), q.split("/").pop()!.slice(0, -3))}`];
      if (at.some((x) => has(head.get(x)))) return true;
    }
    return false;
  }
  /** Markers typed inside the front matter. */
  #front = new Set<string>();
  #paths = new WeakMap<Draft, Set<string>>();

  /**
   * Superseded only by a user Restore, Delete page or Delete document whose commit came after the marker was stored in
   * that file (the oracle finds where and when in the log).
   */
  async #supersededInLog(m: string): Promise<boolean> {
    const replacing = new Set(["restore", "delete-page", "delete-document"]);
    let stored = false;
    for (const c of await this.srv.log()) {
      for (const p of c.paths) {
        if (!stored && (await this.srv.textAt(p, c.rev))?.includes(m)) stored = true;
        if (stored && c.author === "me" && replacing.has(c.kind) && (await this.srv.textAt(p, c.rev - 1))?.includes(m)) return true;
      }
    }
    return false;
  }

  async final() {
    const s = this.s;
    if ([...s.docs.values()].some((d) => d.lock)) this.fault("O5", "a lock is still held after the quiesce");
    const head = await this.srv.head();
    const all = [...head.values()].join("\n");
    const kept = [...s.drafts.values()].map((d) => d.text + (d.recovery?.front ?? "")).join("\n");
    for (const d of s.drafts.values()) {
      // Shown as failed (a certain refusal such as doc_id_taken): unsaved on purpose, still the draft.
      if (d.orphan || d.readOnly || d.failed || !d.path) continue;
      // A draft in metadata recovery: its body is stored (its front matter is the recovery's to apply or discard).
      const same = d.recovery ? splitFront(head.get(d.path) ?? "").body === splitFront(d.text).body : head.get(d.path) === d.text;
      if (!same) this.fault("Q1", `${d.key}: HEAD of ${d.path} is not the session's text`);
    }
    for (const m of [...this.others, ...this.mine]) {
      if (this.gone.has(m) || (m.startsWith("MINE") ? this.#atHome(m, head) : all.includes(m))) continue;
      if (!(await this.#supersededInLog(m))) this.fault(m.startsWith("MINE") ? "Q2" : "Q3", `${m} (${m.startsWith("MINE") ? "the user's" : "another writer's"}) was reverted or never stored`);
    }
    if (s.intents.some((i) => i.state === "pending" || i.state === "inflight" || i.state === "carried")) this.fault("Q4", `intents left: ${s.intents.filter((i) => i.state !== "failed").map((i) => `${i.kind}:${i.state}`).join(", ")}`);
    for (const [k, n] of this.srv.createdPerKey()) if (n > 1) this.fault("Q5", `${n} documents for create key ${k}`);
  }
}

const flat = (t: { file: string; pages: any[] }[]): { file: string; pages: any[] }[] => t.flatMap((p) => [p, ...flat(p.pages)]);

/** One seed: `steps` steps (each with its own generator, so a trace replays), then the quiesce and the final checks. */
export async function runSeed(make: () => Promise<{ srv: Docs; docs: string[]; prefix?: string }>, seed: number, steps: number, keep?: Set<number>) {
  const { srv, docs, prefix } = await make();
  const w = new World(srv, prefix ?? "", docs);
  const trace: string[] = [];
  for (let i = 0; i < steps; i++) {
    if (keep && !keep.has(i)) continue;
    w.step = i;
    const r = rng(seed * 1000 + i);
    const roll = r.next();
    const who = roll < 0.45 ? "user" : roll < 0.6 ? "other" : "net";
    trace.push(`${i}:${who}`);
    if (who === "user") await w.userStep(r);
    else if (who === "other") await w.otherStep(r);
    else {
      for (let k = 0; k < 1 + r.int(3); k++) await w.netStep(r);
      if (r.chance(0.3)) { w.say("autosave"); w.autosave(); }
    }
    w.pump();
    if (process.env["MUE_MODEL_KEYS"]) w.say(`keys ${[...w.s.docs.values()].map((d) => `${d.key}@${d.path}`).join(" ")} | ${[...w.s.drafts.values()].map((d) => `${d.key}${d.ticket ? `[${d.ticket.kind}]` : ""}${d.resend ? "[resend]" : ""}`).join(" ")}`);
    await w.check();
    if (w.faults.length) break;
  }
  if (!w.faults.length) {
    w.step = steps;
    if (await w.quiesce()) await w.final();
  }
  return { faults: w.faults, trace, world: w };
}

/** Drop every step the failure does not need: the minimized, replayable trace. */
export async function minimize(make: () => Promise<{ srv: Docs; docs: string[]; prefix?: string }>, seed: number, steps: number) {
  let keep = new Set(Array.from({ length: steps }, (_, i) => i));
  const first = await runSeed(make, seed, steps, keep);
  const check = first.faults[0]?.check;
  if (!check) return null;
  for (const i of [...keep]) {
    const trial = new Set([...keep].filter((x) => x !== i));
    const r = await runSeed(make, seed, steps, trial);
    if (r.faults[0]?.check === check) keep = trial;
  }
  const last = await runSeed(make, seed, steps, keep);
  return { seed, steps: [...keep], fault: last.faults[0], log: last.world.log };
}
