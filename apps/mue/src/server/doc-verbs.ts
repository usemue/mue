// The Docs workspace's compound and metadata operations as server verbs (ADR 0015, I4): each is an intent anchored on
// file names, computed from the stored, unfiltered state at HEAD inside the repo's writer queue, committed once, and
// answered with the document as it is now and the exact bytes it stored per file. The web sends only intent: it never
// renders front matter or builds a `pages:` tree. The CLI reaches every one of them (`mue doc-page`, `mue doc-meta`).
import type { Actor } from "../domain/access.ts";
import { canReadPath } from "../domain/access.ts";
import {
  addEntry, flatFiles, freeFile, lineEnding, moveEntry, pageEntries, pageStem, parseDoc, editTags, frontAnnotated, removeEntry, setFront, setPages, slugify, splitFront, type MoveTo, type PageEntry,
} from "../domain/doc-pages.ts";
import { newId } from "../domain/ids.ts";
import { conflict, invalid, notFound, Problem } from "../domain/problem.ts";
import { active, activeFor } from "./config.ts";
import {
  authorOf, documentOf, giveId, holdersOf, idOf, isDocumentIndex, laneAnswer, logContent, mayRead, mayWrite, pageShared, planHooks, ownersOf, readDocument, readerOf, sensitiveClaim, setFrontOf, workspace,
} from "./content.ts";
import type { Ctx } from "./context.ts";
import { receipt, recordReceipt, writeIdOf, writeTrailer } from "./doc-receipts.ts";
import { safePath, type Repo } from "./git.ts";

/**
 * Which document a verb acts on: its `doc_` ID, or, for a file that has none yet, its path (the verb mints the ID). A
 * path target names the revision its writer read (`base_rev`): a file deleted, or deleted and made again, at that path
 * since is another file, refused `page_deleted` (gate #4), as a save's `expect_no_id` is.
 */
export type DocTarget = { id?: string | null; path?: string | null; base_rev?: string | null };

/** The document as a verb finds it at HEAD: its index.md (a multi-page document) or its one file. */
interface Found { path: string; folder: string | null; text: string; id: string | null; files: string[]; tree: PageEntry[] }

const deleted = (id: string, extra: Record<string, unknown> = {}) => new Problem(404, "deleted", `the document ${id} was deleted`, { id, ...extra });

/** Option B, rule 6: front matter the server cannot edit exactly. */
const annotated = (path: string) => conflict("front_matter_annotated", `${path}: its front matter has YAML a title, tag or page change could not write back exactly (comments, anchors, aliases, numbers or styles YAML would reformat, tags that are not a list): edit it in Raw`, { path });

/** The document `t` names at HEAD. Inside the writer queue. */
async function find(ctx: Ctx, actor: Actor, repo: Repo, t: DocTarget): Promise<Found> {
  let path: string;
  if (t.id) {
    const holders = await holdersOf(ctx, repo, t.id);
    const snap = await active(ctx);
    const readable = holders.filter((h) => canReadPath(snap, actor, "workspace", h));
    // A document the reader may not read is missing to them, like a deleted one.
    if (!readable.length) throw deleted(t.id);
    // The refusal counts every holder; what it says names only those the reader may read.
    if (holders.length > 1) throw new Problem(409, "doc_id_ambiguous", `more than one file holds the document ID ${t.id}: open it by path`, { id: t.id, paths: readable });
    path = holders[0]!;
  } else if (t.path) {
    const asked = safePath(t.path.replace(/\/+$/, ""));
    // The path asked for first: whether a hidden path is some document's page is not the reader's to learn.
    await mayRead(ctx, actor, asked.endsWith(".md") ? asked : `${asked}/index.md`);
    const read = (p: string) => repo.read(p);
    path = asked.endsWith(".md") ? (isDocumentIndex(asked, await read(asked)) ? asked : (await documentOf(asked, read)) ?? asked) : `${asked}/index.md`;
  } else throw invalid("missing_field", "name the document by id, or by path for a file with no ID", { missing: ["id"] });
  await mayRead(ctx, actor, path);
  const text = await repo.read(path);
  if (text === null) throw notFound("document");
  if (!t.id && t.base_rev && (await repo.addedOrDeletedSince(path, t.base_rev))) {
    throw new Problem(409, "page_deleted", `${path} is another file now: it was deleted or made again since ${t.base_rev}`, { path });
  }
  const d = parseDoc(path, text);
  if (isDocumentIndex(path, text)) {
    const tree = pageEntries(d.meta);
    return { path, folder: path.slice(0, -"/index.md".length), text, id: d.id, files: flatFiles(tree), tree };
  }
  return { path, folder: null, text, id: d.id, files: [path.split("/").pop()!], tree: [] };
}

/** A file of the document, relative to its folder (or the single file's name), as a repo path. */
const pathOf = (f: Found, file: string) => (f.folder ? `${f.folder}/${file}` : f.path);

/**
 * Expected state (I4): every file a verb deletes or replaces carries the revision its writer last read. A file changed
 * since refuses `stale_base`, with its current text, revision and author; unrelated commits never block a verb.
 */
/**
 * `seen`: the revisions the client showed each file at when the user chose the op (before its flush). The file must be
 * the same one since then too: a page deleted and made again while the op flushed is another page, even when the
 * flush refreshed the client's base to it (gate 6 #1).
 */
async function checkBases(repo: Repo, f: Found, bases: Record<string, unknown> | undefined, files: string[], seen?: Record<string, unknown>): Promise<void> {
  const head = await repo.head();
  for (const file of files) {
    const base = bases?.[file];
    if (base === undefined || base === null || base === "") throw invalid("base_required", `pass the revision you read of ${file} (bases)`, { file });
    const path = pathOf(f, file);
    const rev = /^\d+$/.test(String(base)) ? `r${base}` : String(base);
    const [was, now] = await Promise.all([repo.read(path, rev), repo.read(path)]);
    // The document must have been where it is now at that base (and when the op was chosen): a manifest moved since
    // names other files at these paths (gate 32 #1).
    await refuseMovedSince(repo, f, rev);
    // Deleted and made again since, even with the same bytes, it is another file (gate 4 #1).
    if (was !== null && now !== null && (await repo.addedOrDeletedSince(path, rev))) throw new Problem(409, "page_deleted", `${file} was deleted and made again since ${base}`, { path, file });
    const at = seen?.[file];
    if (at !== undefined && at !== null && at !== "") {
      const since = /^\d+$/.test(String(at)) ? `r${at}` : String(at);
      await refuseMovedSince(repo, f, since);
      if ((await repo.read(path, since)) !== null && (await repo.addedOrDeletedSince(path, since))) throw new Problem(409, "page_deleted", `${file} was deleted and made again since you chose this`, { path, file });
    }
    if (was !== now) {
      throw conflict("stale_base", `${file} changed since ${base}`, { path, file, current: now ?? "", ...(await repo.lastRevAuthor(path, head)) });
    }
  }
}

/**
 * Option B, rule 2: a change made from a revision at which the document's file (its manifest, or its single file) was
 * somewhere else is refused (`document_moved`), never applied where the document is now: the same names there may be
 * other files. The client reads it again and the user retries.
 */
async function refuseMovedSince(repo: Repo, f: Found, rev: string): Promise<void> {
  if (!f.id) return;
  const then = await repo.read(f.path, rev).catch(() => null);
  if (then !== null && isDocumentIndex(f.path, then) === !!f.folder && parseDoc(f.path, then).id === f.id) return;
  throw new Problem(409, "document_moved", `this document is not where it was at ${rev}: it moved since. Read it again`, { path: f.path });
}

/**
 * The oldest revision a verb's input names (its base, its files' bases, what it saw): where its writer read it. A
 * commit SHA counts as its revision (gate 35 #6); one that names no revision is refused, never ignored.
 */
async function baseOfInput(repo: Repo, input: { base_rev?: string | null; bases?: Record<string, unknown>; seen?: Record<string, unknown> }): Promise<string | null> {
  const revs: number[] = [];
  for (const v of [input.base_rev, ...Object.values(input.bases ?? {}), ...Object.values(input.seen ?? {})]) {
    if (v === undefined || v === null || v === "" || v === "HEAD") continue;
    const n = typeof v === "number" ? v : /^r?(\d+)$/.exec(String(v))?.[1];
    // A revision this workspace never had is refused too, never read as a move (gate 37 #12).
    if (n !== undefined) {
      if (!(await repo.resolve(`r${n}`).then(() => true, () => false))) throw invalid("base_unknown", `r${n} names no revision of this workspace`);
      revs.push(Number(n));
      continue;
    }
    const rev = await repo.revOf(await repo.resolve(String(v)).catch(() => "")).catch(() => null);
    if (rev === null) throw invalid("base_unknown", `${String(v)} names no revision of this workspace`);
    revs.push(rev);
  }
  return revs.length ? `r${Math.min(...revs)}` : null;
}

/**
 * The writer may write every path; deleting a page they cannot read is `hidden_pages` (ADR 0015), naming no page, as
 * the manifest guard words it.
 */
function writer(ctx: Ctx, actor: Actor) {
  return async (paths: string[], deletes: string[] = []) => {
    const snap = await activeFor(ctx, actor);
    if (deletes.some((p) => !canReadPath(snap, actor, "workspace", p))) {
      throw new Problem(403, "hidden_pages", "this document has pages you cannot read; only someone who reads every page may delete them");
    }
    const sensitive = await sensitiveClaim(ctx, snap, actor);
    for (const p of paths) mayWrite(snap, actor, p, sensitive);
    return snap;
  };
}

/** A refusal carries the document as it is now (I4), so the client re-renders from what is stored. */
async function withPayload<T>(ctx: Ctx, actor: Actor, at: () => string | null, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const path = at();
    if (e instanceof Problem && path && e.status !== 404 && e.code !== "doc_id_ambiguous") {
      const document = await readDocument(ctx, actor, path).catch(() => null);
      if (document) Object.assign(e.extra, { document });
    }
    throw e;
  }
}

const refuseProblemFront = (path: string, text: string) => {
  const problem = parseDoc(path, text).problem;
  if (problem) throw invalid("front_matter_invalid", `${path}: ${problem}; fix it in Raw first`, { path });
};

/** 409 `page_added` when a delete would remove a file its writer had not seen when they chose it (`seen`). */
function refuseUnseen(files: string[], seen: Record<string, unknown> | undefined): void {
  if (!seen) return;
  const unseen = files.filter((f) => !(f in seen));
  if (unseen.length) throw conflict("page_added", `pages were added since you chose this: ${unseen.join(", ")}`, { files: unseen });
}

/** 409 `title_changed` when the file's title (and its tags, with `tags`) at HEAD is not what it was at `base`. */
async function refuseChangedTitle(repo: Repo, path: string, base: string, tags: boolean, title = true): Promise<void> {
  // A base from before a conversion: the manifest's title was the single file's then (gate 3 #3).
  const single = path.endsWith("/index.md") ? `${path.slice(0, -"/index.md".length)}.md` : null;
  const there = await repo.read(path, base).catch(() => null);
  const [wasPath, was] = there !== null || !single ? [path, there] : [single, await repo.read(single, base).catch(() => null)];
  const now = await repo.read(path);
  if (now === null) return;
  // Not there at the base (another writer moved the file, keeping its ID): the title the user saw cannot be checked,
  // so it is refused rather than written over theirs (gate 19 #3).
  // Or another document was there (gate 20 #4): what the user saw cannot be checked against it either.
  if (was === null || parseDoc(wasPath, was).id !== parseDoc(path, now).id) throw conflict("title_changed", `${path} was not this document at ${base}: its title there cannot be checked; read it again`, { path, current: { title: parseDoc(path, now).title, tags: parseDoc(path, now).tags }, ...(await repo.lastRevAuthor(path, await repo.head())) });
  // A tag change checks only that it is the same file (gate 20 #5): tags merge, titles do not.
  if (!title) return;
  // The titles as a reader saw them: a single file's from its own path (its name when it has none), a manifest's
  // from its folder's name when it has none (gate 4 #7).
  const shown = (p: string, t: string) => (isDocumentIndex(p, t) && typeof parseDoc(p, t).meta["title"] !== "string" ? p.split("/").at(-2)! : parseDoc(p, t).title);
  const [a, b] = [parseDoc(wasPath, was), parseDoc(path, now)];
  if (shown(wasPath, was) !== shown(path, now) || (tags && JSON.stringify(a.tags) !== JSON.stringify(b.tags))) {
    throw conflict("title_changed", `the title of ${path} changed since ${base}: now “${shown(path, now)}”`, { path, current: { title: shown(path, now), tags: b.tags }, ...(await repo.lastRevAuthor(path, await repo.head())) });
  }
}

// ---- docs.create --------------------------------------------------------------------------------

/**
 * A New document's first save (I4, I6): `create_key` is the create's write ID, so a key the server has committed
 * answers that document's receipt and never makes a second one. The path is a free slug of the title under docs/.
 * `body` is the draft's text: front matter typed in Raw is kept, with the ID, title and tags set.
 */
export async function createDocument(ctx: Ctx, actor: Actor, input: { create_key: string; title?: string; body?: string; tags?: string[]; remove_tags?: string[] }) {
  const key = writeIdOf(input.create_key);
  if (!key) throw invalid("missing_field", "a create needs its create_key", { missing: ["create_key"] });
  const repo = await workspace(ctx);
  const may = writer(ctx, actor);
  await may(["docs/new.md"]);
  return repo.exclusive(async () => {
    const prior = await receipt(ctx, actor, key);
    if (prior) return { ...prior, document: await readDocument(ctx, actor, prior.path).catch(() => null) };
    const body = input.body ?? "";
    refuseProblemFront("docs/new.md", body);
    // The header's title and tags are not applied to front matter typed in Raw with YAML comments, anchors or aliases
    // (option B, rule 6): the create is refused, the draft kept.
    if ((input.title?.trim() || input.tags?.length || input.remove_tags?.length) && frontAnnotated(body)) throw annotated("docs/new.md");
    const title = input.title?.trim() ?? "";
    const stem = `docs/${slugify(title) || "untitled"}`;
    let path = `${stem}.md`;
    // Free: no file there, no folder of that name (with or without .md), and not a page another manifest lists, even
    // a missing one (gate 31 #1, #5).
    const taken = async (p: string) => (await repo.read(p)) !== null || (await repo.list(`${p.slice(0, -3)}/`)).length > 0 || (await repo.list(`${p}/`)).length > 0 || (await documentOf(p, (q) => repo.read(q))) !== null;
    for (let n = 2; await taken(path); n++) path = `${stem}-${n}.md`;
    const snap = await may([path]);
    // Front matter that is YAML but not key: value lines (a scalar, a list) has no place for the ID: refused with a code,
    // the draft stays editable (gate 16 #3).
    // The header's tags are added to (and removed from) those the body's front matter has, typed in Raw: never a
    // replacement of them (gate 30 #6).
    const drop = new Set(input.remove_tags ?? []);
    const tags = input.tags?.length || drop.size ? [...new Set([...parseDoc("docs/new.md", body).tags, ...(input.tags ?? [])])].filter((t) => !drop.has(t)) : null;
    const text = setFrontOf("docs/new.md", body, { id: newId("doc"), ...(title ? { title } : {}), ...(tags ? { tags: tags.length ? tags : undefined } : {}) });
    const c = await repo.writeNow({ [path]: text }, authorOf(snap, actor), `Create ${path}${writeTrailer(key, null, path, actor.memberId)}`, null, planHooks(ctx, repo, actor));
    await logContent(ctx, actor, path, c.rev);
    const answer = await laneAnswer(repo, path, c, null, key);
    await recordReceipt(ctx, actor, key, answer);
    return { ...answer, document: await readDocument(ctx, actor, path) };
  });
}

// ---- docs.meta ----------------------------------------------------------------------------------

/**
 * A document's title and tags (I4): an intent applied to the front matter at HEAD (index.md, or the single file),
 * every other byte kept. Front matter that does not parse is refused (`front_matter_invalid`). A lane write: its
 * `write_id` has a receipt.
 */
export async function setMeta(ctx: Ctx, actor: Actor, input: DocTarget & { title?: string | null; add_tags?: string[] | undefined; remove_tags?: string[] | undefined; front?: string | null; write_id?: string }) {
  const repo = await workspace(ctx);
  const may = writer(ctx, actor);
  let at: string | null = null;
  return repo.exclusive(() => withPayload(ctx, actor, () => at, async () => {
    const prior = await receipt(ctx, actor, input.write_id);
    if (prior) return { ...prior, document: await readDocument(ctx, actor, prior.path).catch(() => null) };
    const f = await find(ctx, actor, repo, input);
    at = f.path;
    const snap = await may([f.path]);
    refuseProblemFront(f.path, f.text);
    // A title or tag change on annotated front matter is refused (option B, rule 6): edit it in Raw.
    if ((typeof input.title === "string" || typeof input.front === "string" || input.add_tags?.length || input.remove_tags?.length) && frontAnnotated(f.text)) throw annotated(f.path);
    const d = parseDoc(f.path, f.text);
    // A title from before the document moved is refused (option B, rule 2); tag deltas apply wherever it is.
    // A base this workspace never had is refused as such, here too (gate 38 #9).
    if (input.base_rev) await baseOfInput(repo, { base_rev: input.base_rev });
    if (input.id && input.base_rev && (typeof input.title === "string" || typeof input.front === "string")) await refuseMovedSince(repo, f, input.base_rev);
    // A title (or recovery's title and tags) is set over the one its writer read: another writer's change since is
    // refused, never overwritten (gate 2 #8). Tag adds and removes are deltas and need no base.
    if (input.base_rev && (typeof input.title === "string" || typeof input.front === "string")) await refuseChangedTitle(repo, f.path, input.base_rev, typeof input.front === "string");
    // A tag delta follows the ID (option B, rule 2): from before a move, it applies where the document is now, with no
    // check against the path it was at (gate 35 #10).
    else if (input.base_rev && (input.add_tags?.length || input.remove_tags?.length) && !(input.id && (await refuseMovedSince(repo, f, input.base_rev).then(() => false, () => true)))) await refuseChangedTitle(repo, f.path, input.base_rev, false, false);
    const set: Record<string, unknown> = {};
    if (!d.id) set["id"] = newId("doc");
    if (typeof input.title === "string") set["title"] = input.title.trim() || undefined;
    // Metadata recovery's Apply (gate #10): the title and tags that front matter, as the server reads it, holds.
    if (typeof input.front === "string") {
      const r = parseDoc(f.path, input.front.endsWith("\n") ? input.front : `${input.front}\n`);
      if (r.problem) throw invalid("front_matter_invalid", `the front matter to apply: ${r.problem}`);
      // As that front matter has them: a title or tags removed there are removed (gate 5 #4).
      set["title"] = typeof r.meta["title"] === "string" ? r.meta["title"] : undefined;
      set["tags"] = Array.isArray(r.meta["tags"]) ? r.tags : undefined;
    }
    const withSet = Object.keys(set).length ? setFrontOf(f.path, f.text, set) : f.text;
    // Tag deltas edit the list in place: comments on the tags already there stay (gate 36 #5).
    const text = input.add_tags?.length || input.remove_tags?.length ? editTags(withSet, d.tags, input.add_tags ?? [], input.remove_tags ?? []) : withSet;
    const c = await repo.writeNow({ [f.path]: text }, authorOf(snap, actor), `Edit the title and tags of ${f.path}${writeTrailer(input.write_id, null, f.path, actor.memberId)}`, null, planHooks(ctx, repo, actor));
    await logContent(ctx, actor, f.path, c.rev);
    const answer = await laneAnswer(repo, f.path, c, null, input.write_id);
    await recordReceipt(ctx, actor, input.write_id, answer);
    return { ...answer, document: await readDocument(ctx, actor, f.path) };
  }));
}

// ---- docs.pages ---------------------------------------------------------------------------------

export type PageOp =
  | { op: "add"; title: string; body?: string; parent?: string | null; after?: string | null }
  | { op: "rename"; file: string; title: string }
  | ({ op: "move"; file: string } & MoveTo)
  | { op: "delete"; file: string };

const anchorGone = (file: string) => conflict("anchor_gone", `${file} is no longer a page of this document`, { file });

/**
 * 409 `page_shared` when a file to delete is a page another manifest than `index` lists too (gate 18 #3, 19 #1). Every
 * owner refuses; the refusal names only those the writer may read.
 */
async function refuseShared(ctx: Ctx, actor: Actor, repo: Repo, index: string, paths: string[]): Promise<void> {
  const can = await readerOf(ctx, actor);
  for (const p of paths) {
    const owners = (await ownersOf(p, (q) => repo.read(q))).filter((o) => o !== index);
    if (owners.length) throw pageShared(p, [index, ...owners], can);
  }
}

/** A page the writer saw (`seen`), deleted and made again since under the same name: another page (gate 16 #4). */
async function refuseReplaced(repo: Repo, f: Found, files: (string | null | undefined)[], seen: Record<string, unknown> | undefined): Promise<void> {
  if (!seen) return;
  for (const file of files) {
    const rev = file ? seen[file] : undefined;
    // A revision as a number, `r<n>` or a commit SHA (the CLI's --base: gate 36 #7, #9).
    const at = typeof rev === "number" ? `r${rev}` : typeof rev === "string" && rev ? (/^\d+$/.test(rev) ? `r${rev}` : rev) : null;
    if (!file || !at || file === "index.md") continue;
    if (await repo.addedOrDeletedSince(pathOf(f, file), at)) throw anchorGone(file);
  }
}

/**
 * A page-list change (I4): add (on a single file, the conversion), rename, move or delete a page. Anchors are page
 * files, re-applied to index.md at HEAD; a move or add refuses only when an anchor is gone. Deleting a page and the
 * conversion carry the base revision of what they delete or replace (`bases`). A rename is a lane write (`write_id`).
 */
export async function changePages(ctx: Ctx, actor: Actor, input: DocTarget & { change: PageOp; bases?: Record<string, unknown>; seen?: Record<string, unknown>; scope?: string[]; write_id?: string; message?: string }) {
  const repo = await workspace(ctx);
  const may = writer(ctx, actor);
  let at: string | null = null;
  const op = input.change;
  return repo.exclusive(() => withPayload(ctx, actor, () => at, async () => {
    if (op.op === "rename") {
      const prior = await receipt(ctx, actor, input.write_id);
      if (prior) return { ...prior, document: await readDocument(ctx, actor, prior.path).catch(() => null) };
    }
    const f = await find(ctx, actor, repo, input);
    at = f.path;
    // By ID, from before the document moved: refused (option B, rule 2).
    const base = input.id ? await baseOfInput(repo, input) : null;
    if (base) await refuseMovedSince(repo, f, base);
    // Front matter with YAML comments, anchors or aliases is not rewritten by a page op (option B, rules 1 and 6).
    if (op.op !== "rename" && frontAnnotated(f.text)) throw annotated(f.path);
    if (op.op === "add" && !f.folder) return convert(ctx, actor, repo, f, op, input.bases, input.seen);
    if (!f.folder) throw invalid("not_multi_page", `${f.path} is a single file: only Add page applies (it becomes a multi-page document)`);
    const index = f.path;
    const write = async (changes: Record<string, string | null>, message: string, laneFile?: string) => {
      const snap = await may(Object.keys(changes), Object.keys(changes).filter((p) => changes[p] === null));
      const c = await repo.writeNow(changes, authorOf(snap, actor), (input.message ?? message) + (laneFile ? writeTrailer(input.write_id, null, laneFile, actor.memberId) : ""), null, planHooks(ctx, repo, actor));
      await logContent(ctx, actor, index, c.rev);
      const lane = laneFile ? await laneAnswer(repo, laneFile, c, null, input.write_id) : null;
      if (lane) await recordReceipt(ctx, actor, input.write_id, lane);
      // A lane write (rename) answers like docs.write (`stored` is that file's bytes); the others, per file.
      return { ...(lane ?? { rev: c.rev, stored: c.stored }), document: await readDocument(ctx, actor, index) };
    };
    refuseProblemFront(index, f.text);
    switch (op.op) {
      case "add": {
        if (op.parent && !f.files.includes(op.parent)) throw anchorGone(op.parent);
        if (op.after && !f.files.includes(op.after)) throw anchorGone(op.after);
        await refuseReplaced(repo, f, [op.parent, op.after], input.seen);
        // Every file there and every folder on the way to one (`log.md/notes.md` takes `log.md`: gate 32 #15).
        const taken = new Set([...f.files, ...(await repo.list(`${f.folder}/`)).flatMap((p) => { const rel = p.slice(f.folder!.length + 1).split("/"); return rel.map((_, i) => rel.slice(0, i + 1).join("/")); })]);
        const file = freeFile(taken, pageStem(op.title, op.parent));
        const tree = addEntry(f.tree, file, { parent: op.parent ?? null, after: op.after ?? null })!;
        const r = await write({ [index]: setPages(f.text, tree), [pathOf(f, file)]: pageText(op.title, op.body) }, `Add page ${file} to ${index}`);
        return { ...r, file, path: pathOf(f, file) };
      }
      case "rename": {
        if (!f.files.includes(op.file)) throw anchorGone(op.file);
        const path = pathOf(f, op.file);
        // A page the writer may not read is missing to them: checked before its text, title or front matter is read.
        await mayRead(ctx, actor, path);
        const text = await repo.read(path);
        if (text === null) throw anchorGone(op.file);
        refuseProblemFront(path, text);
        // A rename writes the page's own front matter (option B, rule 6).
        if (frontAnnotated(text)) throw annotated(path);
        if (input.base_rev && (await repo.addedOrDeletedSince(path, input.base_rev))) throw new Problem(409, "page_deleted", `${op.file} was deleted and made again since ${input.base_rev}`, { path, file: op.file });
        if (input.base_rev) await refuseChangedTitle(repo, path, input.base_rev, false);
        return write({ [path]: setFrontOf(path, text, { title: op.title.trim() || undefined }) }, `Rename ${path}`, path);
      }
      case "move": {
        const tree = moveEntry(f.tree, op.file, op);
        if (tree === null) throw anchorGone(f.files.includes(op.file) ? ("before" in op ? op.before : "after" in op ? op.after : op.into) : op.file);
        await refuseReplaced(repo, f, [op.file, "before" in op ? op.before : "after" in op ? op.after : op.into], input.seen);
        if (tree === "noop") return { rev: (await repo.revOf(await repo.head())) ?? 0, stored: {}, document: await readDocument(ctx, actor, index) };
        return write({ [index]: setPages(f.text, tree) }, `Move ${op.file} in ${index}`);
      }
      case "delete": {
        const { tree, removed } = removeEntry(f.tree, op.file);
        if (!removed.length) throw anchorGone(op.file);
        await may([], removed.map((x) => pathOf(f, x)));
        // Every file it deletes, the page and each subpage at HEAD, at the base its writer read (gate #5): a subpage
        // another writer added since was never seen, so the delete is refused (base_required) rather than take it.
        // Only what the user saw when choosing the delete (gate 7 #1): a subpage added since is refused, never deleted.
        // The subtree the user chose (`scope`), else every file they saw: a page moved or added under it since is
        // refused, never deleted (gate 7 #1, gate 8 #1).
        refuseUnseen(removed, input.scope ? Object.fromEntries(input.scope.map((x) => [x, 1])) : input.seen);
        await checkBases(repo, f, input.bases, removed, input.seen);
        // A page another document lists too is not this one's to delete (gate 18 #3).
        await refuseShared(ctx, actor, repo, index, removed.map((x) => pathOf(f, x)));
        const changes: Record<string, string | null> = { [index]: setPages(f.text, tree) };
        for (const file of removed) changes[pathOf(f, file)] = null;
        return { ...(await write(changes, `Delete page ${op.file} from ${index}`)), removed };
      }
    }
  }));
}

/** A new page's file: its title in front matter, then the body region of `body` (a page never takes a file's front matter). */
const pageText = (title: string, body = "") => {
  const b = splitFront(body).body;
  // A CRLF file's pages stay CRLF (I9): the new front matter takes the body's line ending.
  const front = setFront("", { title: title.trim() || "Untitled" });
  return (lineEnding(b) === "\r\n" ? front.replace(/\n/g, "\r\n") : front) + b;
};

/**
 * Add page on a single file (ADR 0015): one revision makes `docs/x.md` the folder `docs/x/`. Its index.md takes the old
 * front matter (the same `doc_` ID, minted now when it had none) plus `pages:`, the old body becomes the first page
 * (`x.md`, titled as the document), then the new page. Refused outside docs/ and while a path rule names the file.
 */
async function convert(ctx: Ctx, actor: Actor, repo: Repo, f: Found, op: Extract<PageOp, { op: "add" }>, bases?: Record<string, unknown>, seen?: Record<string, unknown>) {
  const snap = await active(ctx);
  if (!f.path.startsWith("docs/")) throw invalid("convert_outside_docs", `${f.path} is not under docs/: only a document there becomes a multi-page document`);
  if (snap.pathRules.some((r) => r.repo === "workspace" && r.path === f.path)) {
    throw conflict("path_rule_names_file", `a path rule names ${f.path}: moving it into ${f.path.slice(0, -3)}/ would leave that rule behind`, { hint: `Ask an admin to change the rule to workspace:${f.path.slice(0, -3)}/ first (taxonomy/tags.yaml).` });
  }
  const name = f.path.split("/").pop()!;
  await checkBases(repo, f, bases, [name], seen);
  refuseProblemFront(f.path, f.text);
  const folder = f.path.slice(0, -3);
  if ((await repo.list(`${folder}/`)).length) throw conflict("folder_exists", `${folder}/ already has files: move them before this document gets pages`);
  // A file where the folder would go (gate 30 #1).
  if ((await repo.read(folder)) !== null) throw conflict("folder_exists", `${folder} is a file: rename it before this document gets pages`);
  const d = parseDoc(f.path, f.text);
  const first = freeFile(new Set(), name.slice(0, -3));
  const file = freeFile(new Set([first]), slugify(op.title) || "page");
  const index = `${folder}/index.md`;
  const changes: Record<string, string | null> = {
    [f.path]: null,
    [index]: setFront(splitFront(f.text).front, { id: d.id ?? newId("doc"), title: d.title, pages: [{ file: first }, { file }] }),
    [`${folder}/${first}`]: pageText(d.title, f.text),
    [`${folder}/${file}`]: pageText(op.title, op.body),
  };
  const w = await writer(ctx, actor)(Object.keys(changes));
  const c = await repo.writeNow(changes, authorOf(w, actor), `Make ${f.path} a multi-page document (${folder}/)`, null, planHooks(ctx, repo, actor));
  await logContent(ctx, actor, index, c.rev);
  return {
    rev: c.rev, stored: c.stored, file, path: `${folder}/${file}`,
    // The old file's draft and tickets re-key to the page that holds its body (I6).
    converted: { from: f.path, to: `${folder}/${first}`, file: first, index },
    document: await readDocument(ctx, actor, index),
  };
}

// ---- docs.restore and docs.delete by ID ---------------------------------------------------------

/** Restore one file of a document (by ID) to revision `rev`: an intentional replacement, with its base (I5). */
export async function restoreFile(ctx: Ctx, actor: Actor, input: DocTarget & { file?: string | null; rev: string; bases?: Record<string, unknown>; seen?: Record<string, unknown> }) {
  const repo = await workspace(ctx);
  const may = writer(ctx, actor);
  let at: string | null = null;
  return repo.exclusive(() => withPayload(ctx, actor, () => at, async () => {
    const f = await find(ctx, actor, repo, input);
    at = f.path;
    const file = input.file ?? f.files[0]!;
    if (!f.files.includes(file) && !(f.folder && file === "index.md")) throw anchorGone(file);
    const path = file === "index.md" ? f.path : pathOf(f, file);
    // A page the writer may not read is missing to them: checked before any revision of it is read.
    await mayRead(ctx, actor, path);
    const old = await repo.read(path, input.rev);
    if (old === null) throw new Problem(404, "not_found", `${file} has no text at ${input.rev}`);
    await checkBases(repo, f, input.bases, [file], input.seen);
    const snap = await may([path]);
    const page = f.folder !== null && file !== "index.md";
    // The document's effective ID now (gate 11 #1): the indexed one while its front matter does not parse.
    const id = page ? null : await idOf(ctx, repo, path, f.text);
    // The restored file keeps the document's ID, whatever it was at that revision.
    // Front matter that did not parse then is restored as it was (gate 10 #5): the projection keeps the ID.
    const text = page || !path.endsWith(".md") || parseDoc(path, old).problem ? old : parseDoc(path, old).id === id || !id ? old : giveId(path, old, id);
    const c = await repo.writeNow({ [path]: text }, authorOf(snap, actor), `Restore ${path} to ${input.rev}`, null, planHooks(ctx, repo, actor, { restore: true }));
    await logContent(ctx, actor, path, c.rev);
    return { ...(await laneAnswer(repo, path, c)), document: await readDocument(ctx, actor, f.path) };
  }));
}

/** Delete a whole document by ID: its index.md and every page in one revision, each file at its base (I4). */
export async function deleteDocument(ctx: Ctx, actor: Actor, input: { id: string; bases?: Record<string, unknown>; seen?: Record<string, unknown> }) {
  const repo = await workspace(ctx);
  const may = writer(ctx, actor);
  let at: string | null = null;
  return repo.exclusive(() => withPayload(ctx, actor, () => at, async () => {
    const f = await find(ctx, actor, repo, { id: input.id });
    at = f.path;
    const paths = f.folder ? [f.path, ...f.files.map((x) => pathOf(f, x))] : [f.path];
    await may(paths, paths);
    refuseUnseen(f.folder ? ["index.md", ...f.files] : f.files, input.seen);
    await checkBases(repo, f, input.bases, f.folder ? ["index.md", ...f.files] : f.files, input.seen);
    if (f.folder) await refuseShared(ctx, actor, repo, f.path, paths.slice(1));
    const snap = await may(paths, paths);
    const c = await repo.writeNow(Object.fromEntries(paths.map((p) => [p, null])), authorOf(snap, actor), `Delete ${f.folder ?? f.path}`, null, planHooks(ctx, repo, actor));
    await logContent(ctx, actor, f.path, c.rev);
    return { rev: c.rev, id: input.id, deleted: paths, stored: c.stored };
  }));
}

// ---- docs.document by ID ------------------------------------------------------------------------

/**
 * `docs.document?id=` (I6): resolved inside the writer queue, after any commit in flight and its projection, and after
 * the startup reindex (`workspace` waits for it). Two files holding the ID answer `doc_id_ambiguous` (open it by path);
 * none answers 404 `deleted`, with the deleting revision when the client names the path it last had (`hint`).
 */
export async function readDocumentById(ctx: Ctx, actor: Actor, id: string, hint?: string | null, rev?: string | null) {
  // An ID names a document now, not where it was then: a past revision is read by path, never silently at HEAD
  // (gate 30 #11).
  if (rev && rev !== "HEAD") throw invalid("rev_needs_path", "a past revision of a document is read by its path (mue doc-pages <path> --rev r<n>)");
  const repo = await workspace(ctx);
  return repo.exclusive(async () => {
    try {
      return await readDocument(ctx, actor, (await find(ctx, actor, repo, { id })).path);
    } catch (e) {
      // The revision the deletion was seen at: a client orders it against what it read since (gate 22 #3).
      if (e instanceof Problem && e.code === "deleted") Object.assign(e.extra, { at_rev: await repo.revOf(await repo.head()) });
      if (e instanceof Problem && e.code === "deleted" && hint) {
        const at = safePath(hint);
        if (canReadPath(await active(ctx), actor, "workspace", at)) {
          const gone = await repo.deletion(at).catch(() => null);
          if (gone) Object.assign(e.extra, { deleted: { rev: gone.rev, author: gone.author } });
        }
      }
      throw e;
    }
  });
}
