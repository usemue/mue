// Documents, projects and learnings in the content repo. Git holds the text;
// doc_index (search) and tasks (runtime status) are projections refreshed inside the repo's writer
// queue from the committed SHA, so they apply in commit order.
import { isMap, parseDocument, parse as parseYaml, stringify as toYaml } from "yaml";
import { adminActor, adminInOwnSession, admissionOf, can, can as canIn, canEditPath, canWriteDoc, canReadPath, directsLead, fullReader, hasNarrowing, hiddenPaths, LEAD_CHANNEL_NEEDED, LEAD_CHANNEL_NEEDED_UI, isAdmin, leadAssignment, manages, mayVouch, ownAgentPerson, ownerAssignment, ownSession, planReadable, refuse, unadmitted, vouched, type Actor } from "../domain/access.ts";
import { changedFields, fromKind, instanceFields, KIND_KEYS, liveKind, parentsOf, projectRow, rowField, withWholeRun, type InstanceBlock, type KindKey, type ProjectFileFields, type ProjectRow } from "../domain/kinds.ts";
import { leadChannel, parseDuration, PROJECT_SLUG, resolveChannelRef, type Channel, type Snapshot } from "../domain/config.ts";
import { newId, sha256 } from "../domain/ids.ts";
import { conflict, forbidden, invalid, notFound, Problem } from "../domain/problem.ts";
import { active, activeFor, stillActs } from "./config.ts";
import type { Ctx } from "./context.ts";
import { tx, type Sql, type Tx } from "./db.ts";
import { emit } from "./events.ts";
import { mergeText, Repo, safePath, type LastChange, type WriteHooks } from "./git.ts";
import { passes, selection } from "../domain/doc-tags.ts";
import { flatFiles, flatten, freeFile, insertId, pageEntries, pagesProblem, parseDoc, renderDoc, setFront, splitFront, type PageEntry, type PageNode } from "../domain/doc-pages.ts";
import { mergeDoc } from "../domain/line-merge.ts";
import { receipt, recordReceipt, writeTrailer, type LaneAnswer } from "./doc-receipts.ts";

import { projectThreads } from "./tags.ts";
import { templateUsage } from "./leads-admin.ts";
import { type LeadRun, readLeadRun, sameLeadRun, serverRun } from "../domain/runs.ts";
import { leadRuntime } from "./runners/state.ts";
import { claimChannel, LEAD_REVOKED, leadRun, leadRunProblem, leadRunState, leadWakeState, namedLead, ownRun, type OwnRun, sensitiveLead, trustedIds, wrapperFor } from "./leadlane.ts";
import { FEED_EVERY, FEED_FLOOR_MS, feedInterval } from "./leadfeed.ts";
import { hostByPolicy } from "./hosting.ts";
import { ensureOwnAgent } from "./own-agents.ts";
import { createRoot, createThread, defaultOwner, endClaim, follow, handProject, mayTalkToLead, projectFallbackOwner, refuseOthersAgent, reply, replyIn, talksToLead, type ThreadRow } from "./work.ts";
import { scrubForClaim } from "./secrets.ts";

const repos = new WeakMap<Ctx, Promise<Repo>>();

/** The workspace repo; one instance (one writer queue) per server, created once. */
export function workspace(ctx: Ctx): Promise<Repo> {
  let r = repos.get(ctx);
  if (!r) {
    r = (async () => {
      const repo = new Repo("workspace", `${ctx.dataDir}/repos/workspace`, ctx.sql);
      await repo.ensure();
      // After a restart the projections catch up with whatever the last commit holds, and rows for files it no longer
      // has go (their IDs retired when nothing else holds them). The same catch-up runs, in the queue, before the next
      // operation after a commit whose reindex failed on a running server (gate 31 #2).
      const catchUp = async () => {
        const head = await repo.head(), all = await repo.list("");
        await reindex(ctx, repo, head, all);
        await reconcileIndex(ctx, repo, head, all);
      };
      await repo.exclusive(catchUp);
      repo.recover = catchUp;
      await repo.exclusive(() => identifyDocuments(ctx, repo));
      await repo.exclusive(() => retireDeleted(ctx, repo));
      return repo;
    })();
    repos.set(ctx, r);
    r.catch(() => repos.delete(ctx));
  }
  return r;
}

/**
 * Every document under `docs/` has its own `doc_` ID (ADR 0015, I6): run at startup, in the writer queue, after the
 * reindex. A file with no ID (from before IDs, a seed, a copy made by hand) gets one inserted as its first key; of
 * files holding one ID, the first by path keeps it and each other gets a new one. One commit, by the server, only when
 * something changes. Pages (no ID by design) and front matter that does not parse are left alone; files outside
 * `docs/` are never touched (a lead's notes are vouched by their last writer).
 */
export async function identifyDocuments(ctx: Ctx, repo: Repo): Promise<string[]> {
  const paths = (await repo.list("docs/")).filter((p) => p.endsWith(".md")).sort();
  const head = await repo.head();
  const read = readerAt(repo, head, await repo.readMany(paths, head));
  const docs: { path: string; text: string; id: string | null }[] = [];
  for (const path of paths) {
    const text = await read(path);
    if (text === null || (await documentOf(path, read))) continue;
    const d = parseDoc(path, text);
    if (d.problem) continue;
    docs.push({ path, text, id: d.id });
  }
  // IDs held outside docs/ (learnings, projects) count as taken: a docs/ copy of one gets a new ID.
  const outside = new Set((await ctx.sql<{ doc_id: string }[]>`
    select doc_id from doc_index where repo = ${repo.name} and doc_id is not null and document is null and path not like 'docs/%'`).map((r) => r.doc_id));
  const seen = new Set<string>(outside);
  const changes: Record<string, string> = {};
  for (const d of docs) {
    if (d.id && !seen.has(d.id)) { seen.add(d.id); continue; }
    const id = newId("doc");
    seen.add(id);
    // withId's own repair: an `id: 42` is replaced, never a second `id:` key (gate 3 #4).
    changes[d.path] = giveId(d.path, d.text, id);
  }
  if (!Object.keys(changes).length) return [];
  await repo.writeNow(changes, { handle: "mue", id: null }, "Give every document under docs/ its own ID", null, { committed: (sha, paths) => reindex(ctx, repo, sha, paths) });
  return Object.keys(changes);
}

// ---- front matter -----------------------------------------------------------------------------

/**
 * setFront, refused with a code where the front matter is YAML but not key: value lines (a scalar, a list): there is no
 * place to set a key, and a server error would leave the write resent forever (gate 16 #3, gate 17 #2).
 */
export function setFrontOf(path: string, text: string, set: Record<string, unknown>): string {
  const refused = () => invalid("front_matter_invalid", `${path}: the front matter is not key: value lines; fix it in Raw first`, { path });
  // Clearing a key on a list would be a silent no-op: the root is checked first (gate 18 #6).
  const front = splitFront(text).front;
  const root = front ? parseDocument(front.replace(/^---\r?\n/, "").replace(/---(?:\r?\n)?$/, "")).contents : null;
  if (root && !isMap(root)) throw refused();
  try {
    return setFront(text, set);
  } catch {
    throw refused();
  }
}

/**
 * The manifests that list `path` as a page: each ancestor folder's index.md that is a document index. More than one is
 * a page two documents show, which a delete from one would take from the other (gate 18 #3).
 */
export async function ownersOf(path: string, read: (p: string) => Promise<string | null>): Promise<string[]> {
  const parts = path.split("/");
  const out: string[] = [];
  for (let i = parts.length - 1; i >= 1; i--) {
    const folder = parts.slice(0, i).join("/");
    const index = `${folder}/index.md`;
    if (index === path) continue;
    const t = await read(index);
    if (!isDocumentIndex(index, t)) continue;
    if (flatFiles(pageEntries(parseDoc(index, t!).meta)).includes(path.slice(folder.length + 1))) out.push(index);
  }
  return out;
}

/**
 * 409 `page_shared`: `path` is a page of every manifest in `owners`, more than one (gate 18 #3). Every owner refuses;
 * the explanation names only the owners the writer reads (`can`), and how many others there are not at all (learning
 * 2026-11-24, "Security diagnostics"). The one builder for this code (Docs' page verbs and the ordinary writes).
 */
export function pageShared(path: string, owners: string[], can: (p: string) => boolean): Problem {
  const named = owners.filter(can);
  const by = named.length < owners.length ? [...named, "another document"] : named;
  return conflict("page_shared", `${path} is listed by ${by.join(" and ")}: a page belongs to one document`, { path, owners: named });
}

/** 409 `page_shared` when a manifest this write leaves lists a page another manifest lists too (gate 18 #3). */
async function checkOwners(repo: Repo, final: Readonly<Record<string, string | null>>, can: (p: string) => boolean): Promise<void> {
  const read = async (p: string) => (p in final ? final[p] ?? null : repo.read(p));
  for (const [path, text] of Object.entries(final)) {
    if (text === null || !isDocumentIndex(path, text)) continue;
    const folder = path.slice(0, -"index.md".length);
    for (const f of flatFiles(pageEntries(parseDoc(path, text).meta))) {
      const owners = await ownersOf(folder + f, read);
      if (owners.length > 1) throw pageShared(folder + f, owners, can);
    }
  }
}

/**
 * The text a `.md` write stores (ADR 0015, I2): the bytes as written, except that a document gets its `doc_` ID
 * inserted or repaired (a new one, or the one it had when a write leaves it out), and the CLI's explicit `title`/`tags`
 * re-render the front matter. A page of a multi-page document (`page`) is not a document: it gets no ID. Front matter
 * that does not parse is stored as written, so Raw can save a repair in progress; it gets its ID once it parses.
 */
export function withId(path: string, text: string, existingId: string | null, title?: string, tags?: string[], page = false): string {
  if (!path.endsWith(".md")) return text;
  const d = parseDoc(path, text);
  if (d.problem) return text;
  if (page) return title ? setFrontOf(path, text, { title }) : text;
  if (existingId && d.id && d.id !== existingId) throw invalid("doc_id", `the document ID of ${path} is ${existingId}; it cannot change`);
  const id = existingId ?? d.id ?? newId("doc");
  if (title || tags) return setFrontOf(path, text, { id, ...(title ? { title } : {}), ...(tags ? { tags } : {}) });
  if (d.id === id) return text;
  return giveId(path, text, id);
}

/**
 * The file with `id` as its document ID: a missing `id:` is inserted as the first key; one that is not text (`id: 42`)
 * is repaired in place. Front matter that is not a map (a lone scalar or list) cannot take a key: it is replaced by one
 * that holds the ID. The result always reads back with that ID.
 */
export function giveId(path: string, text: string, id: string): string {
  const d = parseDoc(path, text);
  const inserted = "id" in d.meta ? setFront(text, { id }) : insertId(text, id);
  return parseDoc(path, inserted).id === id ? inserted : renderDoc({ ...d.meta, id }, splitFront(text).body);
}

/** Documents under `docs/` merge a stale base region by region (mergeDoc), the same function the web's session uses. */
export const docMerge = (path: string) => (path.startsWith("docs/") && path.endsWith(".md") ? mergeDoc : undefined);

// ---- multi-page documents -----------------------------------------------------------------------
// A multi-page document is a folder: `<folder>/index.md` holds only front matter (id, title, tags, and `pages:`, a tree
// of `{ file, pages? }` with paths relative to the folder) and each page is its own `.md` with only `title:`. Anything
// else is a single-file document (one page).

export const isDocumentIndex = (path: string, text: string | null) => path.endsWith("/index.md") && text !== null && Array.isArray(parseDoc(path, text).meta["pages"]);

/**
 * A document's index.md as a write leaves it, checked before the commit (the server guards the manifest, not the web):
 * its `pages:` is a tree the server can walk (pagesProblem), and the writer keeps every listed page it cannot read. A
 * tree written from a partial reader's view, or deleting the document, would drop those pages from it (or orphan them),
 * so it is refused; the message names none of them.
 */
async function checkManifest(ctx: Ctx, actor: Actor, repo: Repo, path: string, text: string | null): Promise<void> {
  if (!path.endsWith("/index.md")) return;
  const meta = text === null ? null : parseDoc(path, text).meta;
  if (meta && "pages" in meta) {
    const problem = pagesProblem(meta["pages"]);
    if (problem) throw invalid("pages_invalid", `${path}: ${problem}`);
  }
  const before = await repo.read(path);
  if (!isDocumentIndex(path, before)) return;
  const snap = await active(ctx);
  const folder = path.slice(0, -"index.md".length);
  const hidden = flatFiles(pageEntries(parseDoc(path, before!).meta)).filter((f) => !canReadPath(snap, actor, "workspace", folder + f));
  const kept = new Set(meta && isDocumentIndex(path, text) ? flatFiles(pageEntries(meta)) : []);
  if (hidden.some((f) => !kept.has(f))) {
    throw new Problem(403, "hidden_pages", text === null
      ? `${path}: this document has pages you cannot read; only someone who reads every page may delete it`
      : `${path}: this document has pages you cannot read; its page list must keep them`);
  }
}

/** The index.md of the document `path` is a page of (the nearest folder whose `pages:` lists it), or null. */
export async function documentOf(path: string, read: (p: string) => Promise<string | null>): Promise<string | null> {
  if (!path.endsWith(".md") || path.endsWith("/index.md") || path === "index.md") return null;
  const parts = path.split("/");
  for (let i = parts.length - 1; i >= 1; i--) {
    const index = `${parts.slice(0, i).join("/")}/index.md`;
    const text = await read(index);
    if (isDocumentIndex(index, text) && flatFiles(pageEntries(parseDoc(index, text!).meta)).includes(parts.slice(i).join("/"))) return index;
  }
  return null;
}

/**
 * The files a changeset unlists from a manifest while they stay (not deleted, gate 12 #2): standalone documents now,
 * each given the ID a document has (the effective one it had, else a new one), in the same commit. Edits `changes`.
 */
async function identifyPromoted(ctx: Ctx, repo: Repo, changes: Record<string, string | null>): Promise<void> {
  const readFinal = (p: string) => (p in changes ? Promise.resolve(changes[p] ?? null) : repo.read(p));
  const candidates = new Set<string>();
  for (const [path, text] of Object.entries(changes)) {
    if (text !== null && path.endsWith(".md")) candidates.add(path);
    if (!path.endsWith("/index.md")) continue;
    const before = await repo.read(path);
    if (isDocumentIndex(path, before)) for (const f of flatFiles(pageEntries(parseDoc(path, before!).meta))) candidates.add(path.slice(0, -"index.md".length) + f);
  }
  for (const path of candidates) {
    const text = await readFinal(path);
    if (text === null || !path.endsWith(".md") || (await documentOf(path, readFinal))) continue;
    const d = parseDoc(path, text);
    if (d.problem || d.id) continue;
    const current = await repo.read(path);
    changes[path] = giveId(path, text, (current !== null ? await idOf(ctx, repo, path, current) : null) ?? newId("doc"));
  }
}

/**
 * One document, one `doc_` ID (I6): a write refuses (409 `doc_id_taken`) only when it introduces a duplicate, that is,
 * when it adds or changes a file's ID to one another file holds, at HEAD or elsewhere in the same commit. Files whose
 * pair (path, ID) is unchanged stay writable, so duplicates from before this check never block a save. A conversion's
 * move (the single file deleted, its index.md added with the ID, in one commit) holds the ID once.
 */
/**
 * Retired IDs (decision after gate round 27): an ID that no file under docs/ holds after commit `sha` is retired; one a
 * file holds again (only Restore may write it) is not.
 */
async function retire(sql: Tx, repo: Repo, rev: number | null, held: { doc_id: string; path: string }[], paths: string[], restored = false): Promise<void> {
  // Any path a by-ID read resolves (docs/, learnings/, ...), not docs/ alone (gate 28 #3).
  if (held.length) {
    await sql`
      insert into doc_ids_retired (repo, doc_id, path, retired_rev)
      select ${repo.name}, h.doc_id, h.path, ${rev}::int from unnest(${held.map((h) => h.doc_id)}::text[], ${held.map((h) => h.path)}::text[]) h (doc_id, path)
      where not exists (select 1 from doc_index i where i.repo = ${repo.name} and i.doc_id = h.doc_id and i.document is null)
      on conflict do nothing`;
  }
  // A Restore's commit: every ID a document holds after it is back (a page it restored holds none; a file a restored
  // manifest unlists does). Only Restore clears retirement, in its own reindex (gate 28 #3, gate 29 #2, #4).
  if (restored) {
    await sql`delete from doc_ids_retired where repo = ${repo.name} and doc_id in (
      select doc_id from doc_index where repo = ${repo.name} and path = any(${paths}) and doc_id is not null and document is null)`;
  }
}

/**
 * At startup, after the reindex of HEAD: index rows for paths HEAD no longer has (a crash between a commit and its
 * reindex) are dropped, and an ID none of the rows left holds is retired (gate 29 #1).
 */
export async function reconcileIndex(ctx: Ctx, repo: Repo, sha: string, headPaths: string[]): Promise<void> {
  const rev = await repo.revOf(sha);
  await tx(ctx.sql, async (t) => {
    const stale = await t<{ doc_id: string | null; path: string }[]>`
      select doc_id, path from doc_index where repo = ${repo.name} and not (path = any(${headPaths}))`;
    if (stale.length) {
      await t`delete from doc_index where repo = ${repo.name} and not (path = any(${headPaths}))`;
      await retire(t, repo, rev, stale.filter((x): x is { doc_id: string; path: string } => x.doc_id !== null), []);
    }
    // Only Restore writes a retired ID (every other write is refused doc_id_retired), so a document holding one at HEAD
    // is a Restore whose reindex never ran (a crash between its commit and its reindex): its ID is back (gate 30 #9).
    await t`delete from doc_ids_retired where repo = ${repo.name} and doc_id in (
      select doc_id from doc_index where repo = ${repo.name} and doc_id is not null and document is null)`;
  });
}

/** Once, at startup: the IDs of documents deleted before retirement existed, from the history (their last text). */
export async function retireDeleted(ctx: Ctx, repo: Repo): Promise<void> {
  const [done] = await ctx.sql`select 1 from doc_ids_retired where repo = ${repo.name} and doc_id = '*history*'`;
  if (done) return;
  for (const d of await repo.deletionsUnder(null)) {
    if (!d.path.endsWith(".md")) continue;
    const text = await repo.read(d.path, d.parent).catch(() => null);
    const id = text === null ? null : parseDoc(d.path, text).id;
    if (!id) continue;
    const [h] = await ctx.sql`select 1 from doc_index where repo = ${repo.name} and doc_id = ${id} and document is null`;
    if (!h) await ctx.sql`insert into doc_ids_retired (repo, doc_id, path, retired_rev) values (${repo.name}, ${id}, ${d.path}, ${await repo.revOf(d.sha)}) on conflict do nothing`;
  }
  await ctx.sql`insert into doc_ids_retired (repo, doc_id, path, retired_rev) values (${repo.name}, '*history*', '', null) on conflict do nothing`;
}

async function checkDocIds(ctx: Ctx, repo: Repo, final: Readonly<Record<string, string | null>>, can: (p: string) => boolean, restoring = false): Promise<void> {
  const read = async (p: string) => (p in final ? final[p] ?? null : repo.read(p));
  // The effective ID, as the projection will hold it: front matter that does not parse keeps its indexed ID (gate 9 #1).
  const idAt = async (p: string, text: string | null) => (text === null || !p.endsWith(".md") || (await documentOf(p, read)) ? null : idOf(ctx, repo, p, text));
  const ids = new Map<string, string>();
  for (const [path, text] of Object.entries(final)) {
    const id = await idAt(path, text);
    if (id) ids.set(path, id);
  }
  // A page the manifest no longer lists, and whose file stays, is a standalone document now: its ID is introduced
  // by this commit (gate 7 #3).
  for (const [path, text] of Object.entries(final)) {
    if (!path.endsWith("/index.md")) continue;
    const before = await repo.read(path);
    if (!isDocumentIndex(path, before)) continue;
    const folder = path.slice(0, -"index.md".length);
    const after = text !== null && isDocumentIndex(path, text) ? new Set(flatFiles(pageEntries(parseDoc(path, text).meta))) : new Set<string>();
    for (const f of flatFiles(pageEntries(parseDoc(path, before!).meta))) {
      const p = folder + f;
      if (after.has(f) || p in final) continue;
      const t = await repo.read(p);
      // The effective ID, as the projection will hold it (gate 29 #3): a promoted file with broken YAML keeps its own.
      const id = t === null || (await documentOf(p, read)) ? null : await idOf(ctx, repo, p, t);
      if (id) ids.set(p, id);
    }
  }
  // A retired ID (its document was deleted) comes back only by Restore: any other write giving it to a file, a page it
  // promotes too (gate 28 #2), anywhere in the repo (gate 28 #3), is refused.
  if (!restoring) {
    for (const [path, id] of ids) {
      const [r] = await ctx.sql<{ path: string }[]>`select path from doc_ids_retired where repo = ${repo.name} and doc_id = ${id}`;
      if (!r) continue;
      // The deleted document's last path is named only to a writer who reads it now (hidden = missing, ADR 0015).
      const was = can(r.path) ? r.path : null;
      throw conflict("doc_id_retired", `${path}: the document ID ${id} belonged to ${was ?? "a document"}, which was deleted. Restore that document, or drop the id line and the server gives this file a new one`, { path, id, ...(was ? { was } : {}) });
    }
  }
  for (const [path, id] of ids) {
    // An unchanged (path, ID) pair stays writable, judged at HEAD by HEAD's own manifests (gate 8 #2: a page this
    // commit unlists held no ID of its own at HEAD); a promoted page not in the commit is always checked.
    const atHeadId = async (p: string) => {
      const t = await repo.read(p);
      return t === null || (await documentOf(p, (q) => repo.read(q))) ? null : parseDoc(p, t).id;
    };
    if (path in final && (await atHeadId(path)) === id) continue;
    const inCommit = [...ids].find(([p, other]) => p !== path && other === id);
    const atHead = (await ctx.sql<{ path: string }[]>`
      select path from doc_index where repo = ${repo.name} and doc_id = ${id} and document is null and path <> ${path}`).map((r) => r.path).filter((p) => !(p in final));
    if (inCommit || atHead.length) {
      throw conflict("doc_id_taken", `${path}: the document ID ${id} belongs to another document; give this file its own ID (or none, and the server makes one)`, { path, id });
    }
  }
}

// ---- plans --------------------------------------------------------------------------------------

interface TaskDecl { key: string; title: string; after: string[]; notes: string }
/**
 * `projects/<slug>/project.yaml` (ADR 0009): a goal and a lead, and `lead_channel` where its lead thread lives (else the
 * installation's `leads:`); `channel` (and `tasks.yaml`) only for a project with a plan.
 */
interface ProjectDecl {
  title?: string; channel?: string;
  goal?: string; lead?: string; lead_template?: string; lead_prompt?: string; lead_model?: string; lead_effort?: string; lead_channel?: string;
  /** The lead's whole run (`LeadRunSpec`, ADR 0023), in place of `lead_model` and `lead_effort`. */
  lead_run?: unknown;
  feed_every?: string;
  /** One slug or a list (ADR 0025), stored as one ordered list. */
  parent?: string | string[];
  /** A kind's own list of the projects its instances may follow (ADR 0025); never copied into an instance. */
  departments?: string[];
  /** A kind's settings for its instances, in place of its own (ADR 0009, I-5); never copied into an instance as a block. */
  instances?: InstanceBlock;
  /** Not file fields (ADR 0009, I-1, I-4): the server holds them. A legacy `owner:` line is inert; the others are refused. */
  owner?: unknown; kind?: unknown; concluded?: unknown;
}
const LEAD_KEYS = ["goal", "lead", "lead_template", "lead_prompt", "lead_model", "lead_effort", "lead_channel", "feed_every"] as const;
const textList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

export function parseProject(text: string): ProjectDecl {
  const v = parseYaml(text);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("project.yaml must be a map (title, goal, lead, …)");
  const o = v as Record<string, unknown>;
  for (const k of LEAD_KEYS) if (k in o && typeof o[k] !== "string") throw new Error(`${k} must be text`);
  if ("parent" in o && typeof o["parent"] !== "string" && !textList(o["parent"])) throw new Error("parent must be a project slug or a list of them");
  if ("lead_run" in o) readLeadRun(o["lead_run"], "lead_run");
  if ("departments" in o && !textList(o["departments"])) throw new Error("departments must be a list of project slugs");
  if ("instances" in o) checkInstanceBlock(o["instances"]);
  return v as ProjectDecl;
}

/** The shape of a kind's `instances:` block: a key it does not know is refused, never passed over. */
function checkInstanceBlock(v: unknown): void {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`instances must be a map of ${KIND_KEYS.join(", ")}`);
  for (const [k, x] of Object.entries(v)) {
    if (!(KIND_KEYS as readonly string[]).includes(k)) throw new Error(`instances.${k} is not a key an instance takes from its kind (${KIND_KEYS.join(", ")})`);
    if (k === "lead_run") readLeadRun(x, "instances.lead_run");
    else if (typeof x !== "string" || !x.trim()) throw new Error(`instances.${k} must be text`);
  }
}

/**
 * A declared lead channel (ADR 0009), as the writer of `project.yaml` sees it, or why it cannot be one: it must
 * exist (one the writer cannot read does not, to them), not be an experiment router, and the writer must be allowed to
 * post in it. That is how a department keeps its lead channel to itself.
 */
function declaredLeadChannel(snap: Snapshot, actor: Actor, ref: string): Channel | PlanRefusal {
  const id = resolveChannelRef(snap, "", ref);
  const ch = id ? snap.channels.get(id) : undefined;
  if (!ch || !can(snap, actor, "read", ch)) return new PlanRefusal(`lead_channel '${ref}' is not a channel: name one by its current path`, "lead_channel_unknown", `#${ref} is not a channel you can see: choose another lead channel.`);
  if (ch.experiment) return new PlanRefusal(`lead_channel '${ref}' is an experiment router: name an ordinary channel`, "lead_channel_router", `#${ref} is an experiment router: choose an ordinary channel.`);
  if (!can(snap, actor, "post", ch)) {
    return new PlanRefusal(`you may not post in ${ch.path}, so you cannot make it this project's lead channel`, "lead_channel_no_post", `You may not post in #${ch.path}, so it cannot be this project's lead channel. An admin of that channel can grant you post.`);
  }
  return ch;
}

/**
 * The installation's `leads:` channel as a lead's channel: whoever makes a lead there must
 * read and post in it, as in a declared `lead_channel:`. Null when they may; a channel they cannot read is not named.
 */
function defaultLeadChannelProblem(snap: Snapshot, actor: Actor, ch: Channel): PlanRefusal | null {
  if (can(snap, actor, "read", ch) && can(snap, actor, "post", ch)) return null;
  const name = can(snap, actor, "read", ch) ? ch.path : snap.installation.leads ?? ch.path;
  return new PlanRefusal(
    `you may not read and post in the installation's leads channel ${name} (leads: in ops/installation.yaml), so you cannot make a lead there: name a lead_channel: you may post in`,
    "leads_no_post", `You may not post in the installation's leads channel #${name}, so you cannot make a lead there. Choose another lead channel, or ask an admin of that channel.`,
  );
}

/**
 * A refused `project.yaml`: the CLI's text (it may name files and keys), a stable `reason` and the editor's
 * wording, by role and naming no file. The write's `plan_invalid` problem carries all three.
 */
class PlanRefusal extends Error {
  constructor(text: string, readonly reason: string, readonly ui: string) {
    super(text);
  }
}

/**
 * What a write of project.yaml was checked against for its lead thread (ADR 0009), so that its sync does that
 * and nothing else: `to`, the declared `lead_channel:` by the channel ID the check resolved (null when none is declared:
 * the installation's `leads:` as the sync finds it); `from`, the lead thread and the channel it was in when the check
 * authorised a change of `lead_channel:` to move it (null: no move was authorised); `actor`, the writer, whose authority
 * over both channels the sync checks again before it moves the thread.
 */
interface LeadCheck { actor: Actor; to: string | null; from: { thread: string; channel: string } | null }

/** A project as the server holds it (ADR 0009, I-0): its authority and lifecycle facts, and its projected fields. */
export interface StoredProject extends ProjectRow {
  id: string; owner_id: string | null; kind: boolean; kind_of: string | null; concluded_at: Date | null; retired: boolean;
  title: string; goal: string | null; channel_path: string | null; head_sha: string | null; lead_thread_id: string | null;
}

/** A project's row (any state: live, concluded or retired), or null: there is no such project. */
export async function storedProject(q: Sql | Tx, slug: string, lock: "share" | "update" | null = null): Promise<StoredProject | null> {
  const [r] = await q<StoredProject[]>`
    select id, owner_id, kind, kind_of, concluded_at, retired, title, goal, channel_path, head_sha, lead_thread_id,
           lead_id, lead_template, lead_channel, lead_prompt, lead_model, lead_effort, lead_run, feed_every, parent_slugs
    from projects where repo = 'workspace' and slug = ${slug} ${lock === "share" ? q`for share` : lock === "update" ? q`for update` : q``}`;
  return r ?? null;
}

/** Whether an actor holds a project's ownership (I-3): its stored owner, someone above them in People, or an admin. */
export const holdsProject = (snap: Snapshot, actor: Actor, ownerId: string | null): boolean =>
  adminActor(snap, actor) || (!!ownerId && (ownerId === actor.memberId || manages(snap, actor.memberId, ownerId)));

/** What `createProject` hands the one write that creates its project, never a raw write: its owner and its kind. */
interface Creation { slug: string; ownerId: string; kindOf: string | null }

/** `mue kind-apply`'s one write of a live instance, never a raw write: the fields it takes from its kind again (I-5). */
interface Reapply { slug: string; fields: readonly KindKey[] }
interface WriteOpts { restore?: boolean; create?: Creation; reapply?: Reapply }

const ownerInFile = () => new PlanRefusal("the owner is not a file field: use mue project-transfer <slug> --to <handle>", "owner_in_file",
  "The owner is not set in the project's file: use Transfer owner.");
const KIND_LABELS: Record<string, string> = { lead_id: "lead", lead_template: "lead_template", lead_channel: "lead_channel", lead_prompt: "lead_prompt", lead_model: "lead_model", lead_effort: "lead_effort", lead_run: "lead_run", feed_every: "feed_every", parent_slugs: "parent" };

/** Two YAML values, as parsed, are the same: strictly, never coerced (`@bea` is not `bea`, `7` is not `"7"`). */
const sameValue = (a: unknown, b: unknown) => a === b || (typeof a === "object" && typeof b === "object" && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));

const parsedOr = (text: string | null): ProjectDecl | null => {
  if (text === null) return null;
  try {
    return parseProject(text);
  } catch {
    return null;
  }
};

/**
 * The channel a kind's instances talk in (ADR 0009, I-5): the one its `instances:` block names, else the one its own
 * lead thread is in. Who may post there starts an instance, and saves the settings it starts with. `decl` is the kind's
 * project.yaml at HEAD.
 */
async function instanceLane(q: Sql | Tx, snap: Snapshot, slug: string, own: string | null, decl: ProjectDecl | null): Promise<Channel | undefined> {
  const named = decl?.instances?.lead_channel;
  if (named !== undefined && named !== own) return leadChannel(snap, named);
  const [lt] = await q<{ channel_id: string }[]>`select channel_id from threads where lead_of = ${slug}`;
  return lt ? snap.channels.get(lt.channel_id) : leadChannel(snap, own);
}

/**
 * `instanceLane` of a kind by its slug, for whoever asks to start one from outside (a chat connector). `lost`: its
 * `instances:` block names a channel, and that leads nowhere now.
 */
export async function kindLane(ctx: Ctx, snap: Snapshot, slug: string): Promise<{ lane: Channel | undefined; lost: boolean }> {
  const row = await storedProject(ctx.sql, slug);
  if (!row) return { lane: undefined, lost: false };
  const decl = parsedOr(await (await workspace(ctx)).read(`projects/${slug}/project.yaml`));
  const lane = await instanceLane(ctx.sql, snap, slug, row.lead_channel, decl);
  return { lane, lost: !lane && decl?.instances?.lead_channel !== undefined };
}

/**
 * Why a kind's lead settings are refused, or null: its own top-level ones, or those its instances take. Their channel is
 * one the actor may post in, their template exists, and (`assigns`) the actor may assign that lead there (I2), judged
 * against the project's owner. `missing` words a template that is not there.
 */
function leadSettingsProblem(snap: Snapshot, actor: Actor, f: ProjectFileFields, ownerId: string | null, assigns: boolean, missing = templateMissing): PlanRefusal | null {
  const ch = f.lead_channel !== undefined ? declaredLeadChannel(snap, actor, f.lead_channel) : leadChannel(snap, null);
  if (ch instanceof PlanRefusal) return ch;
  if (!ch) return new PlanRefusal(LEAD_CHANNEL_NEEDED, "lead_channel_needed", LEAD_CHANNEL_NEEDED_UI);
  if (f.lead_channel === undefined) {
    const p = defaultLeadChannelProblem(snap, actor, ch);
    if (p) return p;
  }
  const template = f.lead_template ?? "default";
  if (!snap.leadTemplates.has(template)) return missing(template);
  const r = f.lead !== undefined && assigns ? leadAssignment(snap, actor, { lead: f.lead, ownerId }, ch) : null;
  return r && new PlanRefusal(r.text, r.code, r.ui);
}

/**
 * The checks of a kind's `instances:` block (ADR 0009, I-5): those its keys would get at the top level, assigning its
 * lead included (I2: a new lead, channel or run), since whoever may post in its channel starts projects with that lead.
 * Taking the block out changes what instances take as much as writing it does, so it is judged alike. `prev` is the file
 * they took it from until now (null: none, or not known). Null: nothing refuses it.
 */
function instancesProblem(snap: Snapshot, actor: Actor, decl: ProjectDecl, ownerId: string | null, prev: ProjectDecl | null): PlanRefusal | null {
  if (decl.instances === undefined && prev?.instances === undefined) return null;
  // Taken out of a project without a lead: it starts no instances, and becoming a kind needs one, checked then.
  if (decl.instances === undefined && decl.lead === undefined) return null;
  const f = instanceFields(decl);
  const next = projectRow(snap, f), before = prev && projectRow(snap, instanceFields(prev));
  if (before && !changedFields(before, next).length) return null;
  const bad = (r: { message: string; reason: string; ui: string }) => new PlanRefusal(`instances: ${r.message}`, r.reason, `For its instances: ${r.ui}`);
  const twice = runTwice(f), feed = feedProblem(f.feed_every);
  if (twice) return bad(twice);
  if (feed) return bad(feed);
  const p = leadSettingsProblem(snap, actor, f, ownerId, !before || reassigns(snap, before, next));
  return p && bad(p);
}

/**
 * Whether a change assigns the lead again (I2): another lead, another lead channel (who may post there talks to the lead)
 * or another whole run (`lead_run`, else its template's `run`: it picks the provider and workspace on the agent's
 * machine, ADR 0023).
 */
function reassigns(snap: Snapshot, before: ProjectRow, next: ProjectRow): boolean {
  const run = (p: ProjectRow) => p.lead_run ?? snap.leadTemplates.get(p.lead_template ?? "default")?.run;
  return next.lead_id !== before.lead_id || next.lead_channel !== before.lead_channel || !sameLeadRun(run(next), run(before));
}

const runTwice = (f: Pick<ProjectDecl, "lead_run" | "lead_model" | "lead_effort">): PlanRefusal | null =>
  f.lead_run !== undefined && (f.lead_model !== undefined || f.lead_effort !== undefined)
    ? new PlanRefusal("lead_run names the lead's model and effort: take lead_model and lead_effort out", "lead_run_twice", "The whole run already names a model and an effort: clear the Model and Effort fields, or the run.") : null;
const templateMissing = (template: string) => new PlanRefusal(`lead template '${template}' does not exist (policies/leads/${template}.md in the configuration)`, "template_missing", `The lead template “${template}” does not exist: choose another. Administrators manage lead templates.`);
/** Why a `feed_every:` is refused, or null. */
function feedProblem(every: string | undefined): PlanRefusal | null {
  if (every === undefined) return null;
  const ms = feedInterval(every);
  if (ms === null) return new PlanRefusal(`feed_every '${every}' is not a duration (use 5m, 1h, 1d)`, "feed_every_invalid", `“${every}” is not a feed interval: use a duration such as 5m, 1h or 1d.`);
  // Each digest can wake the lead, a model run: no faster than once a minute.
  return ms < FEED_FLOOR_MS ? new PlanRefusal(`feed_every '${every}' is shorter than 1m`, "feed_every_too_short", "The feed interval is at least 1m: each digest can wake the lead.") : null;
}

/**
 * Whether a kind starts an instance now (ADR 0009, I-5): it is live (a kind, not concluded, not retired), its instances'
 * lead channel is there, and it is vouched: its project.yaml was last written by someone that lead trusts (I4), which for a
 * kind led by people's own agents (ADR 0027) is an installation admin: what it says runs on every such person's machine.
 * `live` is the refusal when it is not live.
 */
async function kindStarts(ctx: Ctx, repo: Repo, snap: Snapshot, actor: Actor, kind: StoredProject | null, slug: string, live: "not_a_kind" | "kind_not_live"): Promise<Channel> {
  if (!kind || !liveKind(kind)) {
    throw new PlanRefusal(`project ${slug} is not a live kind (a kind, not concluded, not retired): it starts no instances`, live,
      live === "not_a_kind" ? "This project does not start instances." : "What started this project no longer starts instances, so it cannot come back.");
  }
  const decl = parsedOr(await repo.read(`projects/${slug}/project.yaml`));
  const lane = await instanceLane(ctx.sql, snap, slug, kind.lead_channel, decl);
  if (!lane) {
    const named = decl?.instances?.lead_channel;
    // Its file's words, only for who may read the file.
    const shown = named !== undefined && planReadable(snap, actor, slug) ? named : null;
    throw new PlanRefusal(`${named === undefined ? `project ${slug}'s lead channel` : `the channel project ${slug}'s instances: block names as lead_channel${shown === null ? "" : ` ('${shown}')`}`} is not an ordinary channel now, so its instances have nowhere to talk: set another in its project.yaml`, "kind_channel_unknown",
      `The channel where this kind's instances talk${shown === null ? "" : ` (#${shown})`} is not available any more. Someone who may edit the kind must choose another.`);
  }
  const writer = await repo.lastWriter(`projects/${slug}/project.yaml`, await repo.head());
  if (ownAgentKind(snap, slug) && !(writer?.author_id && isAdmin(snap, writer.author_id) && snap.members.get(writer.author_id)?.kind === "human")) {
    throw new PlanRefusal(`project ${slug}'s project.yaml was last saved by someone who is not an installation admin, and its instances run on people's own machines: an admin reads it and saves it again first`, "kind_unvouched",
      "This kind's assistants run on people's own machines, so an administrator must have saved its settings last. Ask one to check them and save them again.");
  }
  if (!writer?.author_id || !(await trustedIds(ctx.sql, snap, lane, null)).has(writer.author_id)) {
    throw new PlanRefusal(`project ${slug}'s project.yaml was last saved by someone its instances' lead does not take direction from: someone who may post in ${can(snap, actor, "read", lane) ? lane.path : "its instances' lead channel"}, where they talk, saves it again first`, "kind_unvouched",
      `This kind's settings were last saved by someone its instances' lead does not take direction from. Someone who may post ${can(snap, actor, "read", lane) ? `in #${lane.path}, where its instances talk,` : "where its instances talk"} must save it again.`);
  }
  return lane;
}

/** Whether a kind's instances are led by their owners' own agents (ADR 0027, `own_agents:` in ops/installation.yaml). */
export const ownAgentKind = (snap: Snapshot, kind: string): boolean => snap.installation.own_agents?.kinds.includes(kind) ?? false;

/**
 * Whether `actor` starts an instance of a kind now (`kindStarts`), at `slug` or any new path: refused where its settings
 * would reach people its path hides them from, and to whoever may not talk to its instances' lead. Its lead channel.
 */
async function instanceStart(ctx: Ctx, repo: Repo, snap: Snapshot, actor: Actor, kind: string, slug?: string): Promise<Channel> {
  const lane = await kindStarts(ctx, repo, snap, actor, await storedProject(ctx.sql, kind), kind, "not_a_kind");
  if (kindRestricted(snap, kind, slug)) throw kindRestrictedProblem(kind, slug ?? "<slug>");
  if (!mayTalkToLead(snap, actor, lane)) {
    throw new PlanRefusal(`you may not post in ${can(snap, actor, "read", lane) ? lane.path : "this kind's instances' lead channel"}, where the lead of ${kind}'s instances talks: you cannot start an instance of it`, "kind_no_post",
      "You may not post where the lead of this kind's instances talks, so you cannot start one. An admin of that channel can grant it.");
  }
  return lane;
}

/**
 * Whether a kind's settings would reach members its path hides them from (ADR 0009, I-5): some member may read the
 * instance's path but not the kind's. An instance is readable as its own path, and its file carries its kind's slug
 * (as `parent:`) and settings, so such a kind starts no instance there. `slug` is the instance's; without one, a new
 * project's path no rule names, which every rule on the way to any other new path narrows further (the offer).
 */
function kindRestricted(snap: Snapshot, kind: string, slug?: string): boolean {
  let at = slug ?? "new-instance";
  while (!slug && snap.pathRules.some((r) => r.repo === "workspace" && r.path.startsWith(`projects/${at}/`))) at = `${at}-x`;
  return [...snap.members.keys()].some((id) => {
    const m: Actor = { memberId: id, sessionKind: "system" };
    return planReadable(snap, m, at) && !planReadable(snap, m, kind);
  });
}

/** 409 `kind_restricted`: `kindRestricted` refuses this instance (or this kind as a parent). */
const kindRestrictedProblem = (kind: string, slug: string) =>
  conflict("kind_restricted", `project ${kind} is hidden from members who may read projects/${slug}/: an instance's project.yaml carries its kind's slug and settings, so ${kind} starts none where more members read`, {
    ui: `This kind is hidden from some people who could read ${slug}, so it cannot start a project there. Start it under a short name whose path is no wider than the kind's (mue project-new <slug> --kind ${kind} --goal @request.md), or have an administrator widen who may read the kind.`,
  });

/**
 * The checks a project.yaml needs against the configuration, the other projects and the project's own row, when it is
 * written. A project is its row (ADR 0009, I-0): any write of a slug that has one is an edit against that row, a
 * recreate after a delete and a restore included; only a slug with no row is created. The owner, whether it is a kind,
 * the kind it is an instance of and whether it is concluded are the row's, never the file's (I-1, I-4, I-5).
 * - A declared lead channel is one the writer may post in (on every write, so one that no longer resolves refuses the
 *   next edit); the lead is a member, its template exists and there is a lead channel for its thread.
 * - An instance's inherited settings never change (`kind_field`, compared through `projectRow`); one that comes back
 *   needs its kind live and vouched. Otherwise the lead is assigned (I2) when the write creates the project or its
 *   projected lead or lead channel differ from the row, or it takes a kind as a new parent, against the stored owner.
 * - Each parent (ADR 0025: `parent:` is one slug or a list) is another project, named once, and following parents from
 *   any of them never comes back to this one. Projects are read as the write would leave them (`read`), so one batch can
 *   neither commit a cycle nor fail to create a parent with its child. A parent the writer cannot read is missing to
 *   them. No write adds a second kind. One the row already names is refused for neither: what became of it since (made a
 *   kind, deleted) never blocks an edit. An instance keeps its kind among them.
 */
async function checkProject(ctx: Ctx, repo: Repo, actor: Actor, slug: string, decl: ProjectDecl, read: (path: string) => Promise<string | null>, before: string | null, opts: WriteOpts): Promise<LeadCheck> {
  const snap = await active(ctx);
  const checked: LeadCheck = { actor, to: null, from: null };
  // Not file fields: only their verbs change them (I-4, I-5).
  if ("kind" in decl) throw new PlanRefusal(`kind: is not a file field: a project becomes a kind with mue project-edit ${slug} --kind`, "kind_in_file", "Whether a project is a kind is not set in its file: use Make kind.");
  if ("concluded" in decl) throw new PlanRefusal(`concluded: is not a file field: use mue project-conclude ${slug} (and mue project-reopen)`, "concluded_in_file", "A project is concluded with Conclude, not in its file.");
  const row = await storedProject(ctx.sql, slug);
  const creation = opts.create?.slug === slug ? opts.create : null;
  // A legacy `owner:` line is inert (I-1): kept as it is, removed, or tolerated by a recreate or restore of a project
  // the server holds; never added or changed, and never on a new project, so it is never silently ignored. Guidance
  // only: nothing reads it.
  if ("owner" in decl) {
    const prev = parsedOr(before);
    const kept = prev !== null && "owner" in prev && sameValue(prev.owner, decl.owner);
    if (row === null || (before !== null && !opts.restore && !kept)) throw ownerInFile();
  }
  const refused = runTwice(decl) ?? feedProblem(decl.feed_every);
  if (refused) throw refused;
  if (decl.lead_channel !== undefined) {
    const ch = declaredLeadChannel(snap, actor, decl.lead_channel);
    if (ch instanceof PlanRefusal) throw ch;
    checked.to = ch.id;
  }
  // An existing lead thread moves only when `lead_channel:` changes (see syncProject): that needs authority over the
  // channel it is in now as well, whatever the write does to `lead:`. Unchanged, it must still name that channel.
  const [lt] = await ctx.sql<{ id: string; channel_id: string }[]>`select id, channel_id from threads where lead_of = ${slug}`;
  if (lt) {
    const now = snap.channels.get(lt.channel_id);
    if ((row?.lead_channel ?? null) !== (decl.lead_channel ?? null)) {
      if (!now || !can(snap, actor, "read", now) || !can(snap, actor, "post", now)) {
        throw new PlanRefusal("you may not read and post in the channel this project's lead thread is in, so you cannot change its lead_channel: (that moves the thread)", "lead_move_from",
          "You may not read and post in the channel this project's lead thread is in, so you cannot change its lead channel: that moves the thread. An admin of that channel can.");
      }
      // And over the channel it goes to: removing `lead_channel:` sends it to the installation's `leads:`. A destination
      // the writer cannot read is not named; one that does not resolve leaves the thread where it is (moveLeadThread).
      const to = leadChannel(snap, decl.lead_channel);
      if (to && to.id !== lt.channel_id && (!can(snap, actor, "read", to) || !can(snap, actor, "post", to))) {
        throw new PlanRefusal("you may not read and post in the installation's leads channel (leads: in ops/installation.yaml), so you cannot remove lead_channel: (that moves this project's lead thread there)", "lead_move_to_default",
          "You may not read and post in the installation's leads channel, so you cannot clear this project's lead channel: that moves its lead thread there. An admin of that channel can.");
      }
      checked.from = { thread: lt.id, channel: lt.channel_id };
    } else if (decl.lead_channel !== undefined && leadChannel(snap, decl.lead_channel)?.id !== lt.channel_id) {
      throw new PlanRefusal(`lead_channel '${decl.lead_channel}' no longer names the channel this project's lead thread is in (it was moved or replaced): name that channel by its current path`, "lead_channel_moved",
        `#${decl.lead_channel} no longer names the channel this project's lead thread is in (it was moved or replaced): choose that channel again.`);
    }
  }
  if (decl.lead !== undefined) {
    if (!snap.byHandle.has(decl.lead.replace(/^@/, ""))) throw new PlanRefusal(`lead '${decl.lead}' is not a member`, "lead_not_member", `${decl.lead} is not a member.`);
    if (!leadChannel(snap, decl.lead_channel)) throw new PlanRefusal(LEAD_CHANNEL_NEEDED, "lead_channel_needed", LEAD_CHANNEL_NEEDED_UI);
  }
  const next = projectRow(snap, decl);
  // A retired project written back other than as it was hands it to nobody new (O2-5): only who holds it changes it so.
  // A restore, or an identical write-back, grants nothing, so anyone who may edit it does that.
  if (row && before === null && !opts.restore) {
    const same = !changedFields(row, next).length && row.title === (decl.title ?? slug) && (row.goal ?? null) === (decl.goal ?? null) && (row.channel_path ?? null) === (decl.channel ?? null);
    if (!same && !holdsProject(snap, actor, row.owner_id)) {
      throw conflict("project_exists", `project ${slug} exists (it is retired): only its owner, someone above them or an admin writes it back changed; anyone who may edit it restores it as it was`, {
        try: `mue doc-log projects/${slug}/project.yaml`, ui: "This project exists, retired. Its owner can bring it back changed; anyone may restore it as it was.",
      });
    }
  }
  if (row?.kind_of) {
    // An instance (I-5): what it took from its kind is fixed at creation, whoever writes it. Its parents may change
    // (it follows departments, ADR 0025), but its kind stays among them.
    // The one exception is an admin's `kind-apply`, for the fields it names, checked as that lead's assignment.
    const reapply = opts.reapply?.slug === slug ? opts.reapply : null;
    const changed = changedFields(row, next).filter((k) => k !== "parent_slugs" && !reapply?.fields.some((x) => rowField(x) === k));
    if (!next.parent_slugs.includes(row.kind_of)) {
      throw new PlanRefusal(`project ${slug} is an instance of ${planReadable(snap, actor, row.kind_of) ? row.kind_of : "a kind"}: it keeps its kind among its parents`, "kind_parent",
        "This project was started from a kind: it keeps that kind among its parents.");
    }
    if (changed.length) {
      throw new PlanRefusal(`project ${slug} is an instance of ${planReadable(snap, actor, row.kind_of) ? row.kind_of : "a kind"}: what it took from its kind (${changed.map((k) => KIND_LABELS[k]).join(", ")}) is fixed; conclude it and start a new one to change that`, "kind_field",
        "This project was started from a kind: its lead and run settings are its kind's and cannot change. Conclude it and start a new one instead.");
    }
    if (reapply) {
      const problem = leadAssignment(snap, actor, { lead: decl.lead ?? "", ownerId: row.owner_id }, leadChannel(snap, decl.lead_channel));
      if (problem) throw new PlanRefusal(problem.text, problem.code, problem.ui);
      if (kindRestricted(snap, row.kind_of, slug)) throw kindRestrictedProblem(row.kind_of, slug);
    }
    // Brought back (a recreate or a restore): only while its kind still starts instances.
    if (before === null || opts.restore) await kindStarts(ctx, repo, snap, actor, await storedProject(ctx.sql, row.kind_of), row.kind_of, "kind_not_live");
  } else if (creation?.kindOf) {
    // A new instance: its kind's lead, without the lead check (I2's one exemption, given only by createProject): the
    // creator talks to that lead, and the kind is live and vouched.
    const lane = await instanceStart(ctx, repo, snap, actor, creation.kindOf, slug);
    // A person's own agent (ADR 0027) is not the kind's lead: it leads only for them, where it may read and post.
    if (ownAgentPerson(snap, next.lead_id) !== null) {
      const problem = leadAssignment(snap, { memberId: creation.ownerId, sessionKind: "system" }, { lead: decl.lead!, ownerId: creation.ownerId }, lane);
      if (problem) throw new PlanRefusal(problem.text, problem.code, problem.ui);
    }
  } else {
    if (row?.kind && decl.lead === undefined) throw new PlanRefusal(`project ${slug} is a kind: its instances run with its lead, so it keeps one`, "kind_needs_lead", "A kind needs a lead: its instances run with it.");
    // Who may assign this lead (I2): when the write creates the project, assigns it again (`reassigns`), or names a kind as
    // a new parent (taking that kind's lead), judged against the owner the server holds.
    const newKinds: string[] = [];
    for (const p of next.parent_slugs) if (!(row?.parent_slugs ?? []).includes(p) && (await storedProject(ctx.sql, p))?.kind) newKinds.push(p);
    const parentKind = newKinds.length > 0;
    // A kind named as a new parent puts its slug in this file, readable as this project's path: as for an instance.
    // A parent the writer cannot read is refused below as unknown, so this says nothing about it.
    for (const k of newKinds) if (planReadable(snap, actor, k) && kindRestricted(snap, k, slug)) throw kindRestrictedProblem(k, slug);
    if (decl.lead !== undefined && (row === null || reassigns(snap, row, next) || parentKind)) {
      const ch = leadChannel(snap, decl.lead_channel)!;
      // A lead in the installation's leads channel: its writer must read and post there too, as the declared lead
      // channel's check above does on every write.
      if (decl.lead_channel === undefined) {
        const refused = defaultLeadChannelProblem(snap, actor, ch);
        if (refused) throw refused;
      }
      const problem = leadAssignment(snap, actor, { lead: decl.lead, ownerId: creation?.ownerId ?? row?.owner_id ?? actor.memberId }, ch);
      if (problem) throw new PlanRefusal(problem.text, problem.code, problem.ui);
    }
  }
  const template = decl.lead_template ?? (decl.lead !== undefined ? "default" : undefined);
  if (template !== undefined && !snap.leadTemplates.has(template)) {
    throw templateMissing(template);
  }
  // A kind's `instances:` block, whenever it, taking it out or a key it falls back on changes what the next instance
  // takes. A deleted file brought back is compared with its text as last held: the commit before the one that deleted it.
  const held = async () => {
    const at = `projects/${slug}/project.yaml`;
    const [, last] = await repo.log(at, 2);
    return last ? repo.read(at, last.sha) : null;
  };
  const prev = parsedOr(before === null && row ? await held() : before);
  const problem = instancesProblem(snap, actor, decl, creation?.ownerId ?? row?.owner_id ?? actor.memberId, prev);
  if (problem) throw problem;
  // A kind's `departments:` (ADR 0025) name other projects, by slug: what a follow may add is checked when it is asked.
  for (const d of decl.departments ?? []) {
    if (!PROJECT_SLUG.test(d) || d === slug) throw new PlanRefusal(`departments: '${d}' must be another project's slug`, "department_invalid", `“${d}” is not another project's short name.`);
  }
  // Every parent (ADR 0025): a project the writer may read (or one the row already names), not this one, named once; and
  // no write adds a second kind.
  const parents = next.parent_slugs;
  const kept = (p: string) => (row?.parent_slugs ?? []).includes(p);
  if (parents.length) {
    // A project's parents as this write leaves it: undefined when there is no such project.
    const parentsAt = async (at: string): Promise<string[] | undefined> => {
      const text = await read(`projects/${at}/project.yaml`);
      if (text === null) return undefined;
      try {
        return parentsOf(parseProject(text).parent);
      } catch {
        return [];
      }
    };
    for (const p of parents) {
      if (!PROJECT_SLUG.test(p)) throw new PlanRefusal(`parent '${p}' must be a project slug`, "parent_unknown", `“${p}” is not a project.`);
      if (p === slug) throw new PlanRefusal("a project cannot be its own parent", "parent_self", "A project cannot be its own parent.");
      if (!kept(p) && (!planReadable(snap, actor, p) || (await parentsAt(p)) === undefined)) throw new PlanRefusal(`parent '${p}' is not a project`, "parent_unknown", `“${p}” is not a project.`);
    }
    const twice = parents.find((p, i) => parents.indexOf(p) !== i);
    if (twice) throw new PlanRefusal(`parent '${twice}' is named twice`, "parent_twice", `${twice} is named twice as a parent.`);
    const kinds: string[] = [];
    for (const p of parents) if ((await storedProject(ctx.sql, p))?.kind) kinds.push(p);
    if (kinds.length > 1 && !kinds.every(kept)) {
      const shown = kinds.map((k) => (planReadable(snap, actor, k) ? k : "…")).join(", ");
      throw new PlanRefusal(`at most one parent is a kind: ${shown} are kinds`, "parent_kinds", `At most one parent can be a kind (${shown} are): choose one.`);
    }
    // Following parents from any of them never comes back here (a directed acyclic graph): depth first, each project
    // walked once.
    const walked = new Set<string>();
    const walk = async (at: string, path: string[]): Promise<void> => {
      if (at === slug) {
        const shown = [slug, ...path].map((s) => (planReadable(snap, actor, s) ? s : "…")).join(" → ");
        throw new PlanRefusal(`parent '${path[0]}' makes a cycle (${shown})`, "parent_cycle", `${path[0]} would make a cycle of parents (${shown}): choose another parent.`);
      }
      if (walked.has(at)) return;
      walked.add(at);
      for (const up of (await parentsAt(at)) ?? []) await walk(up, [...path, up]);
    };
    for (const p of parents) await walk(p, [p]);
  }
  return checked;
}

/** A kind's instances, whoever may read them: concluded ones counted, retired ones left out (`kindKept`, `can.kind`). */
async function kindInstances(q: Sql | Tx, slug: string): Promise<number> {
  const [r] = await q<{ n: number }[]>`select count(*)::int n from projects where repo = 'workspace' and kind_of = ${slug} and not retired`;
  return r?.n ?? 0;
}

/**
 * A kind keeps its file while it has instances, concluded ones too (ADR 0009, I-5): what they took from it stays
 * explained. Counted by `kind_of`, retired instances left out. A kind is retired by concluding it.
 */
async function kindKept(q: Sql | Tx, slug: string, what: string): Promise<void> {
  const [r] = await q<{ kind: boolean; concluded: boolean }[]>`
    select kind, concluded_at is not null concluded from projects where repo = 'workspace' and slug = ${slug}`;
  if (!r?.kind) return;
  const n = await kindInstances(q, slug);
  if (n === 0) return;
  throw new PlanRefusal(`project ${slug} is a kind with ${n} instance(s), so ${what}${r.concluded ? " (it is concluded: it starts no new ones)" : "; conclude it to stop it starting new ones"}`, "kind_has_instances",
    r.concluded ? "This kind has instances, so it stays a kind. It is concluded: it starts no new ones." : "This kind has instances, so it stays a kind. Conclude it to stop it starting new ones.");
}

/**
 * A new project's row, made before its first commit (ADR 0009, I-2) once every check has passed, so a project always
 * has an owner: the creator or the checked `--owner` (createProject), else the raw writer, an enabled member; and the
 * kind it is an instance of, only from createProject, while that kind is live. Retired until its sync fills it in.
 */
async function makeRows(ctx: Ctx, repo: Repo, actor: Actor, final: Readonly<Record<string, string | null>>, create?: Creation): Promise<string[]> {
  const slugs = Object.entries(final).flatMap(([p, t]) => {
    const m = /^projects\/([^/]+)\/project\.yaml$/.exec(p);
    return m && t !== null ? [m[1]!] : [];
  });
  if (!slugs.length) return [];
  return tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    const made: string[] = [];
    for (const slug of slugs) {
      const [has] = await t`select 1 from projects where repo = ${repo.name} and slug = ${slug}`;
      if (has) continue;
      const c = create?.slug === slug ? create : null;
      const ownerId = c?.ownerId ?? actor.memberId;
      await enabledOwner(t, snap, ownerId);
      if (c?.kindOf) {
        const [k] = await t<{ kind: boolean; concluded_at: Date | null; retired: boolean }[]>`
          select kind, concluded_at, retired from projects where repo = 'workspace' and slug = ${c.kindOf} for share`;
        if (!liveKind(k)) throw conflict("not_a_kind", `project ${c.kindOf} is not a live kind: it starts no instances`, { ui: "This project does not start instances." });
      }
      const id = newId("pj");
      await t`insert into projects (id, repo, slug, title, owner_id, kind_of, retired) values (${id}, ${repo.name}, ${slug}, ${slug}, ${ownerId}, ${c?.kindOf ?? null}, true)`;
      made.push(id);
    }
    return made;
  });
}

/** A project's owner is an enabled member (I-2, I-3): in the active configuration and not suspended. */
async function enabledOwner(q: Sql | Tx, snap: Snapshot, id: string): Promise<void> {
  const m = snap.members.get(id);
  if (!m) throw invalid("owner_not_member", `@${id} is not a member: a project's owner is one`, { ui: "A project's owner must be a member." });
  const [r] = await q<{ disabled_at: Date | null }[]>`select disabled_at from members where id = ${id}`;
  if (r?.disabled_at) throw conflict("owner_suspended", `@${m.handle} is suspended: a project's owner is an enabled member`, { ui: `@${m.handle} is suspended, so they cannot own a project.` });
}

/** Shape, unique keys, known `after` references and no cycles: checked before a plan is committed. */
export function parseTasks(text: string): TaskDecl[] {
  const v = parseYaml(text) as { tasks?: unknown } | null;
  if (!v || !Array.isArray(v.tasks)) throw new Error("tasks.yaml must be `tasks: [ {key, title, after?, notes?} ]`");
  const out: TaskDecl[] = [];
  for (const [i, t] of v.tasks.entries()) {
    const o = t as Record<string, unknown>;
    if (!o || typeof o !== "object" || typeof o["key"] !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(o["key"]) || typeof o["title"] !== "string") {
      throw new Error(`task #${i + 1} needs a key (lower-case word) and a title`);
    }
    out.push({ key: o["key"], title: o["title"], after: Array.isArray(o["after"]) ? o["after"].map(String) : [], notes: typeof o["notes"] === "string" ? o["notes"] : "" });
  }
  const keys = new Set<string>();
  for (const t of out) {
    if (keys.has(t.key)) throw new Error(`duplicate task key '${t.key}'`);
    keys.add(t.key);
  }
  for (const t of out) for (const a of t.after) if (!keys.has(a)) throw new Error(`task '${t.key}' is after unknown task '${a}'`);
  const state = new Map<string, number>();
  const by = new Map(out.map((t) => [t.key, t]));
  const cyclic = (k: string): boolean => {
    if (state.get(k) === 2) return false;
    if (state.get(k) === 1) return true;
    state.set(k, 1);
    const r = by.get(k)!.after.some(cyclic);
    state.set(k, 2);
    return r;
  };
  if (out.some((t) => cyclic(t.key))) throw new Error("tasks depend on each other in a cycle");
  return out;
}

/**
 * A lead's inputs (ADR 0009, `vouched`): a write vouches for `projects/<slug>/project.yaml` or `lead.md` only when
 * it replaces the whole file its writer saw. Appends, patches and merges from a stale base are refused on them; a full
 * write based on HEAD, or a restore, is not.
 */
const wholeFileRequired = (path: string) => conflict("whole_file_required", `${path} is only replaced whole: its last writer vouches for a lead's input`, {
  hint: "Reload it and write the whole file with the revision you read.", try: `mue doc-write ${path} --file <file> --base <rev>`,
});

export const planHooks = (ctx: Ctx, repo: Repo, actor: Actor, opts: WriteOpts = {}): WriteHooks => {
  // One write's checks, by project slug, handed from its validation to its sync (both in the writer queue).
  const checked = new Map<string, LeadCheck>();
  // The project rows `prepare` made for this write: deleted again if it fails before its commit.
  let made: string[] = [];
  return {
    wholeFile: vouched,
    merge: docMerge,
    // Page membership by the final, merged manifests (gate 11 #2, 12 #2): what a write unlists is a document now.
    finalize: (final) => identifyPromoted(ctx, repo, final),
    validateAll: async (final) => {
      // The commit is the writer's: they must be allowed to edit every file in it, not only those their request named
      // (a page `finalize` gives an ID when a manifest write unlists it). Refused before anything is staged.
      const snap = await activeFor(ctx, actor);
      const sensitive = await sensitiveClaim(ctx, snap, actor);
      for (const path of Object.keys(final)) mayWrite(snap, actor, path, sensitive);
      const can = await readerOf(ctx, actor);
      await checkDocIds(ctx, repo, final, can, opts.restore === true);
      await checkOwners(repo, final, can);
    },
    validate: async (path, text, read) => {
      // Front matter that does not parse is stored as written (Raw saves a repair in progress); docs.meta and a page
      // rename, which edit it, refuse it (front_matter_invalid).
      await checkManifest(ctx, actor, repo, path, text);
      const project = /^projects\/([^/]+)\/project\.yaml$/.exec(path);
      try {
        if (text === null) {
          if (project) await kindKept(ctx.sql, project[1]!, "its project.yaml stays");
          return;
        }
        if (project) checked.set(project[1]!, await checkProject(ctx, repo, actor, project[1]!, parseProject(text), read, await repo.read(path), opts));
        if (/^projects\/[^/]+\/tasks\.yaml$/.test(path)) parseTasks(text);
      } catch (e) {
        // A refusal with its own code (a retired project's slug, a configuration missing) is not a plan's.
        if (e instanceof Problem) throw e;
        throw invalid("plan_invalid", `${path}: ${(e as Error).message}`, e instanceof PlanRefusal ? { reason: e.reason, ui: e.ui } : {});
      }
    },
    prepare: async (final) => {
      made = await makeRows(ctx, repo, actor, final, opts.create);
    },
    abort: async () => {
      if (made.length) await ctx.sql`delete from projects where id = any(${made}) and head_sha is null`;
      made = [];
    },
    // Strict: a write's own projects that fail to sync fail the write (the repo goes stale and catches up next).
    committed: (sha, paths) => reindex(ctx, repo, sha, paths, checked, opts.restore === true, true),
  };
};

// ---- projections --------------------------------------------------------------------------------

/** Reads files at `sha`, each from git at most once and not at all when `texts` (`readMany`) already holds it. */
function readerAt(repo: Repo, sha: string, texts: ReadonlyMap<string, string>): (path: string) => Promise<string | null> {
  const read = new Map<string, Promise<string | null>>([...texts].map(([p, text]) => [p, Promise.resolve(text)]));
  return (p) => { let t = read.get(p); if (!t) read.set(p, (t = repo.read(p, sha))); return t; };
}

/** What doc_index holds for a path, its body as a hash. */
interface IndexedRow { path: string; doc_id: string | null; kind: string; title: string; tags: string[]; body_md5: string; document: string | null; author: string | null; last_rev: number | null; updated_at: Date }

/**
 * Refresh doc_index and project/task rows for `paths` from commit `sha`. Inside the writer queue. `strict` (a write's
 * own commit): a project that fails to sync fails the write, which leaves the repo stale for the next operation to catch
 * up. Otherwise (a restart's catch-up, a stale recovery) one project's failure is logged and the others carry on.
 */
async function reindex(ctx: Ctx, repo: Repo, sha: string, paths: string[], checked: ReadonlyMap<string, LeadCheck> = new Map(), restored = false, strict = false): Promise<void> {
  const projectSlugs = new Set<string>();
  // A changed index.md can make its folder's files pages of a document, or stop them being pages.
  const all = new Set(paths);
  for (const path of paths) if (path.endsWith("/index.md")) for (const f of await repo.list(path.slice(0, -"index.md".length), sha)) all.add(f);
  const texts = await repo.readMany([...all].filter((p) => p.endsWith(".md")), sha);
  const read = readerAt(repo, sha, texts);
  // The library's "Updated 3 h ago by @maya": the commit that last changed each file.
  const lasts = await repo.lastChanges([...texts.keys()], sha);
  // Read from git first, then written in one transaction: a crash leaves the index rows, and the retirement of an ID
  // their deletion frees, both done or both not (startup's reconcile then sees the stale row: gate 30 #3).
  const rows: ({ path: string; gone: true } | { path: string; gone: false; d: ReturnType<typeof parseDoc>; kind: string; document: string | null; last: LastChange | null; title: string })[] = [];
  for (const path of all) {
    const p = /^projects\/([a-z0-9][a-z0-9-]*)\//.exec(path);
    if (p) projectSlugs.add(p[1]!);
    if (!path.endsWith(".md")) continue;
    const text = await read(path);
    if (text === null) {
      rows.push({ path, gone: true });
      continue;
    }
    const d = parseDoc(path, text);
    const kind = path.startsWith("learnings/") ? "learning" : path.startsWith("projects/") ? "project" : "doc";
    const document = await documentOf(path, read);
    const last = lasts.get(path) ?? null;
    const title = shownTitleOf(path, text, d);
    rows.push({ path, gone: false, d, kind, document, last, title });
  }
  const rev = await repo.revOf(sha);
  await tx(ctx.sql, async (t) => {
    const indexed = new Map((await t<IndexedRow[]>`
      select path, doc_id, kind, title, tags, md5(body) body_md5, document, author, last_rev, updated_at
      from doc_index where repo = ${repo.name} and path = any(${[...all]})`).map((r) => [r.path, r]));
    for (const r of rows) {
      if (r.gone) {
        await t`delete from doc_index where repo = ${repo.name} and path = ${r.path}`;
        continue;
      }
      const { path, d, kind, document, last, title } = r;
      const doc_id = document ? null : d.id, tags = document ? [] : d.tags, body = d.body.slice(0, 200_000);
      // A restart finds nearly every row as it should be: writing it again would only rebuild its search vector.
      const was = indexed.get(path);
      if (was && last && (d.problem || was.doc_id === doc_id) && was.kind === kind && was.title === title && was.document === document
        && was.author === last.author && was.last_rev === last.rev && was.updated_at.getTime() === Date.parse(last.at)
        && JSON.stringify(was.tags) === JSON.stringify(tags) && was.body_md5 === new Bun.CryptoHasher("md5").update(body).digest("hex")) continue;
      await t`
        insert into doc_index (repo, path, doc_id, kind, title, tags, head_sha, body, document, author, last_rev, updated_at)
        values (${repo.name}, ${path}, ${doc_id}, ${kind}, ${title}, ${tags}, ${sha}, ${body}, ${document}, ${last?.author ?? null}, ${last?.rev ?? null}, ${last?.at ?? new Date().toISOString()})
        on conflict (repo, path) do update set
          -- Front matter that does not parse (a repair in progress, saved from Raw) keeps the file's ID (gate #9).
          doc_id = ${d.problem ? t`doc_index.doc_id` : t`excluded.doc_id`}, kind = excluded.kind, title = excluded.title, tags = excluded.tags,
          head_sha = excluded.head_sha, body = excluded.body, document = excluded.document, author = excluded.author, last_rev = excluded.last_rev, updated_at = excluded.updated_at`;
    }
    // The documents these paths held before this commit: an ID no file holds after it is retired (see retire).
    const held = [...indexed.values()].flatMap((r) => (r.doc_id !== null && r.document === null ? [{ doc_id: r.doc_id, path: r.path }] : []));
    await retire(t, repo, rev, held, [...all], restored);
  });
  for (const slug of projectSlugs) {
    if (strict) await syncProject(ctx, repo, slug, sha, checked.get(slug));
    else await syncProject(ctx, repo, slug, sha, checked.get(slug)).catch((e) => console.error(`project ${slug}:`, e instanceof Error ? e.message : e));
  }
}

/**
 * Re-read a project's plan files at `sha` into the projection; runtime task status is kept. `checked` is what the
 * write that committed `sha` was checked against (none on a restart, or a write that left project.yaml alone).
 */
async function syncProject(ctx: Ctx, repo: Repo, slug: string, sha: string, checked?: LeadCheck): Promise<void> {
  const yaml = await repo.read(`projects/${slug}/project.yaml`, sha);
  const tasksText = await repo.read(`projects/${slug}/tasks.yaml`, sha);
  const revoked = await tx(ctx.sql, async (t) => {
    // Under the shared config guard, before the project row: an activation that moves the leads channel either
    // lands first (the lead thread is made or moved to the new channel) or waits and moves the thread made here.
    const snap = await active(ctx, t, true);
    if (yaml === null) {
      // The declaration is gone: retire the project; nothing more is allocated from it, and its lead's wake ends. The
      // flip is an event in the same transaction: a chat connector's outbox judges a post by when it was written (ADR 0016).
      const [gone] = await t<{ id: string; retired: boolean }[]>`select id, retired from projects where repo = ${repo.name} and slug = ${slug}`;
      await t`update projects set retired = true, head_sha = ${sha} where repo = ${repo.name} and slug = ${slug}`;
      if (gone && !gone.retired) await emit(t, { kind: "project.retired", payload: { project_id: gone.id } });
      await t`update tasks set status = 'dropped', removed = true, updated_at = now()
              where status = 'todo' and project_id = (select id from projects where repo = ${repo.name} and slug = ${slug})`;
      return endLeadWakes(t, repo.name, slug, null);
    }
    const decl = parseProject(yaml);
    const tasks = tasksText ? parseTasks(tasksText) : [];
    // The fields as the write's check resolved them (I-7). The owner, kind, instance link and conclusion are the row's
    // and never read from the file (I-1, I-4, I-5): a file with no row (it arrived outside Mue's writes: a seed, a push)
    // gets the project fallback owner (a person where one exists) and is no instance.
    const f = projectRow(snap, decl);
    const leadId = f.lead_id;
    const [was] = await t<{ lead_id: string | null; lead_channel: string | null; retired: boolean; head_sha: string | null; kind_of: string | null; parent_slugs: string[] }[]>`select lead_id, lead_channel, retired, head_sha, kind_of, parent_slugs from projects where repo = ${repo.name} and slug = ${slug}`;
    const [p] = await t<{ id: string; title: string; owner_id: string | null; lead_thread_id: string | null }[]>`
      insert into projects (id, repo, slug, title, owner_id, channel_path, head_sha, retired, goal, lead_id, lead_template, lead_model, lead_effort, parent_slugs, lead_channel, feed_every, lead_prompt, lead_run)
      values (${newId("pj")}, ${repo.name}, ${slug}, ${decl.title ?? slug}, ${projectFallbackOwner(snap)}, ${decl.channel ?? null}, ${sha}, false,
              ${decl.goal ?? null}, ${leadId}, ${f.lead_template}, ${f.lead_model}, ${f.lead_effort}, ${f.parent_slugs}, ${f.lead_channel},
              ${f.feed_every}, ${f.lead_prompt}, ${f.lead_run ? t.json(f.lead_run as never) : null})
      on conflict (repo, slug) do update set title = excluded.title, channel_path = excluded.channel_path, head_sha = excluded.head_sha, retired = false,
        goal = excluded.goal, lead_id = excluded.lead_id, lead_template = excluded.lead_template, lead_model = excluded.lead_model, lead_effort = excluded.lead_effort, parent_slugs = excluded.parent_slugs,
        lead_channel = excluded.lead_channel, feed_every = excluded.feed_every, lead_prompt = excluded.lead_prompt, lead_run = excluded.lead_run
      returning id, title, owner_id, lead_thread_id`;
    // Restored only when it was really retired: a row a create reserved (retired, no commit yet) is being born.
    if (was?.retired && was.head_sha !== null) await emit(t, { kind: "project.restored", payload: { project_id: p!.id } });
    // The old lead's live wake is over: its run is cancelled now, and the new lead's first wake need not wait for it. A
    // fast path only: the heartbeat's admission check (I3) is the rule.
    const revoked = leadId === (was?.lead_id ?? null) ? 0 : await endLeadWakes(t, repo.name, slug, leadId);
    // The lead channel as the write was checked: a declared one is the channel the check resolved, not whatever
    // its path names now; without one, `leads:` as it is now (an activation after the write would move the thread
    // there too). A sync no write checked resolves the text.
    const lane = !checked ? leadChannel(snap, decl.lead_channel) : checked.to === null ? leadChannel(snap, null) : ordinary(snap.channels.get(checked.to));
    if (leadId && !p!.lead_thread_id) await ensureLeadThread(t, snap, { ...p!, slug, goal: decl.goal ?? null, lead_id: leadId, lead_template: decl.lead_template ?? "default", lead_channel: decl.lead_channel ?? null }, lane);
    // Only a change of `lead_channel:` in this commit moves the thread (checked when written); a sync or restart that
    // finds the same text never re-resolves it, so a new channel at a moved one's old path receives nothing.
    // The move is authorised and made under this one snapshot: the check at validation is an early refusal only,
    // so a writer who has lost read or post in either channel since then moves nothing.
    if ((was?.lead_channel ?? null) !== (decl.lead_channel ?? null)) {
      const from = checked?.from ?? null;
      const may = (ch: Channel | undefined) => !!ch && can(snap, checked!.actor, "read", ch) && can(snap, checked!.actor, "post", ch);
      if (from && lane && lane.id !== from.channel && !(may(snap.channels.get(from.channel)) && may(lane))) {
        console.error(`project ${slug}: its writer may no longer read and post in both ${from.channel} and ${lane.id}, so its lead thread stays where it is`);
      } else await moveLeadThread(t, slug, lane, from);
    }
    if (was?.kind_of) await emitFollows(t, { id: p!.id, slug, kind_of: was.kind_of }, was.parent_slugs, f.parent_slugs, checked?.actor.memberId ?? null);
    // A person who becomes the lead (or whose lead thread is made now) follows it, so its messages reach their inbox;
    // nothing runs for them.
    if (leadId && (leadId !== was?.lead_id || !p!.lead_thread_id) && snap.members.get(leadId)?.kind === "human") {
      const [th] = await t<{ id: string }[]>`select id from threads where lead_of = ${slug}`;
      if (th) await follow(t, leadId, th.id);
    }
    // Sent together, not each after the last one's answer (a connection new to this statement still takes them in turn).
    await Promise.all(tasks.map((task, i) => t`
        insert into tasks (id, project_id, key, title, ordinal, after, notes)
        values (${newId("tk")}, ${p!.id}, ${task.key}, ${task.title}, ${i}, ${task.after}, ${task.notes})
        on conflict (project_id, key) do update set title = excluded.title, ordinal = excluded.ordinal, after = excluded.after,
          notes = excluded.notes, removed = false, updated_at = now()`));
    // A task removed from the plan is dropped if it had not started; finished ones keep their status.
    await t`update tasks set removed = true, status = case when status = 'todo' then 'dropped' else status end, updated_at = now()
            where project_id = ${p!.id} and not removed and key <> all(${tasks.map((x) => x.key)})`;
    await emit(t, { kind: "project.synced", payload: { project_id: p!.id } });
    return revoked;
  });
  if (revoked) ctx.wake("ready");
}

/**
 * What an instance started and stopped following (ADR 0025), from its parents before and after a sync: one
 * `project.followed` or `project.unfollowed` each on its lead thread, whichever write changed them, in the transaction
 * that stores the new parents. The department's next digest reports it.
 */
async function emitFollows(t: Tx, p: { id: string; slug: string; kind_of: string }, before: string[], after: string[], actorId: string | null): Promise<void> {
  const changes = [
    ...before.filter((d) => !after.includes(d)).map((department) => ({ kind: "project.unfollowed", department })),
    ...after.filter((d) => !before.includes(d)).map((department) => ({ kind: "project.followed", department })),
  ].filter((c) => c.department !== p.kind_of);
  if (!changes.length) return;
  const [lt] = await t<{ id: string; lineage_id: string; channel_id: string }[]>`select id, lineage_id, channel_id from threads where lead_of = ${p.slug}`;
  for (const { kind, department } of changes) {
    await emit(t, { kind, thread_id: lt?.id ?? null, lineage_id: lt?.lineage_id ?? null, channel_id: lt?.channel_id ?? null, actor_id: actorId, payload: { project_id: p.id, department } });
  }
}

/** End the live lead wakes on a project's lead thread of any agent but `keep` (ADR 0009); returns how many. */
async function endLeadWakes(t: Tx, repo: string, slug: string, keep: string | null): Promise<number> {
  const live = await t<{ id: string }[]>`
    select c.id from claims c join projects p on p.lead_thread_id = c.thread_id
    where p.repo = ${repo} and p.slug = ${slug} and c.kind = 'lead' and c.status <> 'ended' and c.member_id is distinct from ${keep}
    order by c.id for update of c`;
  for (const c of live) await endClaim(t, c.id, LEAD_REVOKED);
  return live.length;
}

const ordinary = (ch: Channel | undefined) => (ch && !ch.experiment ? ch : undefined);

/**
 * A lead thread follows its project's lead channel (ADR 0009): when `lead_channel:` changes or is removed, the
 * project's lead thread moves to `to` (one `lead.moved` event), but only the move its write was checked for:
 * that thread, from the channel it was in then. One that has left it since (an activation moved it), or was never
 * checked (a restart), stays where it is; so does one whose lead channel does not resolve now. Its wakes need no
 * ending here: their trust record holds the channel, so admission ends them at the next heartbeat.
 */
async function moveLeadThread(t: Tx, slug: string, to: Channel | undefined, from: LeadCheck["from"]): Promise<void> {
  if (!to) return;
  const [m] = await t<{ id: string; lineage_id: string; from: string }[]>`
    update threads x set channel_id = ${to.id}, version = x.version + 1, updated_at = now()
    from threads o where x.id = o.id and x.lead_of = ${slug} and x.channel_id <> ${to.id}
      and x.id = ${from?.thread ?? null} and x.channel_id = ${from?.channel ?? null}
    returning x.id, x.lineage_id, o.channel_id "from"`;
  if (m) {
    await emit(t, { kind: "lead.moved", thread_id: m.id, lineage_id: m.lineage_id, channel_id: to.id, payload: { from: m.from } });
    return;
  }
  const [th] = await t<{ channel_id: string }[]>`select channel_id from threads where lead_of = ${slug}`;
  if (th && th.channel_id !== to.id) {
    console.error(`project ${slug}: its lead thread is in ${th.channel_id}, not where its write was checked to move it from (${from?.channel ?? "no check"}), so it stays there`);
  }
}

/**
 * The project's one lead thread (ADR 0009), made the first time the project has a lead and kept for life: a later
 * lead change or removal leaves it. It lives in the project's lead channel (its `lead_channel:`, else the installation's
 * `leads:`), in state `lead`, and opens with the goal and the lead template's title. Without one now, it waits for
 * the next sync.
 */
async function ensureLeadThread(t: Tx, snap: Snapshot, p: { id: string; slug: string; title: string; owner_id: string | null; goal: string | null; lead_id: string; lead_template: string; lead_channel: string | null }, channel: Channel | undefined): Promise<void> {
  const [existing] = await t<{ id: string }[]>`select id from threads where lead_of = ${p.slug}`;
  if (existing) {
    await t`update projects set lead_thread_id = ${existing.id} where id = ${p.id}`;
    return;
  }
  if (!channel) {
    console.error(`project ${p.slug}: no lead channel (${p.lead_channel ? `lead_channel '${p.lead_channel}' does not resolve` : "leads: in ops/installation.yaml"}), so its lead thread waits`);
    return;
  }
  const template = snap.leadTemplates.get(p.lead_template);
  const lead = snap.members.get(p.lead_id)?.handle ?? p.lead_id;
  const ownerId = p.owner_id ?? projectFallbackOwner(snap);
  const body = [
    `Lead thread of project \`${p.slug}\` (${p.title}). Lead: @${lead}. Template: **${template?.title ?? p.lead_template}** (\`${p.lead_template}\`).`,
    "", "## Goal", "", p.goal?.trim() || "(no goal written yet)",
  ].join("\n");
  const th = await createThread(t, {
    channel, snap, title: `Lead: ${p.title}`, body, author: { kind: "system", id: null }, trust: "trusted", ownerId, state: "lead", leadOf: p.slug,
  });
  await t`update projects set lead_thread_id = ${th.id} where id = ${p.id}`;
  if (ownerId && snap.members.get(ownerId)?.kind === "human") await follow(t, ownerId, th.id);
}

// ---- documents --------------------------------------------------------------------------------

export function authorOf(snap: Snapshot, actor: Actor) {
  const m = snap.members.get(actor.memberId);
  return { handle: m?.handle ?? "system", id: actor.memberId || null };
}

export function mayWrite(snap: Snapshot, actor: Actor, path: string, sensitive: string | null = null): void {
  if (actor.untrusted) throw forbidden("an untrusted claim cannot write content");
  // Sensitive-tree confinement is not built: their claims publish nothing to the shared workspace.
  if (sensitive) throw forbidden(sensitive);
  if (!snap.members.has(actor.memberId)) throw forbidden("members only");
  // Hidden = missing (invariant 17): an unreadable path is not found; a readable one may still refuse edits.
  if (!canReadPath(snap, actor, "workspace", path)) throw notFound("document");
  // `canWriteDoc` is what offers a write (a lead's notes, `can.edit`): this refuses exactly what it does.
  if (canWriteDoc(snap, actor, path)) return;
  if (!canEditPath(snap, actor, "workspace", path)) throw forbidden(`you may not edit ${path}`);
  // A lead trusts these files by their last writer (I4), and an owner or admin is trusted by role: a capped claim does
  // not act with that role, and its input may be anyone's who posts in its channel (ADR 0013): what is left is that.
  if (actor.leadSession) {
    const ch = snap.channels.get(actor.claimChannel ?? "");
    throw new Problem(403, "forbidden", `${path} vouches for a lead's input: an owner's or admin's lead writes it only in a wake admitted in a restricted channel; ${actor.claimChannel ? `${ch ? `#${ch.path}` : "this wake's channel"} is not restricted` : unadmitted(actor)}`, {
      hint: "This lead session acts as a member here. Post the text you want in the thread, and ask an admin to write the file.",
    });
  }
  throw new Problem(403, "forbidden", `${path} vouches for a lead's input: an owner's or admin's claim writes it only from a restricted channel`, {
    hint: "This claim acts as a member here. Post the text you want in the thread, and ask an admin to write the file.",
  });
}

/**
 * The caller's current read over workspace paths (hidden = missing: ADR 0015, invariant 17). A path a client names, or a
 * save binding or a receipt reaches, goes through it before anything reads the file; a refusal's decision stays
 * unfiltered, and its explanation (paths, IDs, titles, bytes, owners, counts) keeps only what this admits (learning
 * 2026-11-24, "Security diagnostics").
 */
export async function readerOf(ctx: Ctx, actor: Actor): Promise<(path: string) => boolean> {
  const snap = await active(ctx);
  return (path) => canReadPath(snap, actor, "workspace", safePath(path));
}

/** Read check for one path: unreadable paths look exactly like missing ones. */
export async function mayRead(ctx: Ctx, actor: Actor, path: string): Promise<void> {
  if (!(await readerOf(ctx, actor))(path)) throw notFound("document");
}

/**
 * Diffs and history: a partial reader names one file (never a folder, whose history would include
 * hidden descendants); full readers may ask for anything. A folder is one in any revision, not only at HEAD: a deleted
 * restricted folder's name no longer matches its `folder/` rule and is no tree at HEAD, yet its history holds every file.
 */
export async function mayReadHistory(ctx: Ctx, actor: Actor, path: string | null): Promise<void> {
  const snap = await active(ctx);
  if (fullReader(snap, actor, "workspace")) return;
  if (!path) throw forbidden("repository-wide history is for full readers while some folders are restricted; ask for one file");
  await mayRead(ctx, actor, path);
  const repo = await workspace(ctx);
  const file = safePath(path);
  const touched = await Bun.$`git --literal-pathspecs -C ${repo.dir} log --all --no-renames --name-only -z --format= -- ${file}`.quiet().text().catch(() => null);
  // Refused when git cannot say: the history may be a folder's.
  if (touched === null) throw forbidden("ask for one file: folder history may include restricted files");
  if (touched.split("\0").map((p) => p.replace(/^\n/, "")).some((p) => p && p !== file)) throw forbidden("ask for one file: folder history may include restricted files");
}

/**
 * Why this actor writes no workspace content, if it is a claim on a sensitive-tree thread: its claim token's or the
 * wake its request names (`Mue-Lead-Wake`). The session its agent's leads share (`leadSession`) is confined while that
 * agent leads any live project whose lead thread is seen in a sensitive channel, whether or not a wake is live, and
 * while any of its lead wakes is live there. That session is every lead's of the agent, and
 * the header is the client's to send or leave out, so the server cannot tell which lead asks. Null: it is not. Every
 * offer of a write asks this too, so it answers as the write.
 */
export async function sensitiveClaim(ctx: Ctx, snap: Snapshot, actor: Actor): Promise<string | null> {
  const named = actor.claimId ?? actor.leadWake;
  if (!named && !actor.leadSession) return null;
  // The channel each claim is seen through (a lead's is its thread's current one).
  const rows = await ctx.sql<{ id: string; channel_id: string; lead_of: string | null }[]>`
    select c.id, ${claimChannel(ctx.sql)} channel_id, t.lead_of from claims c join threads t on t.id = c.thread_id
    where c.id = ${named ?? null}
       ${actor.leadSession ? ctx.sql`or (c.member_id = ${actor.memberId} and c.kind = 'lead' and c.status <> 'ended')` : ctx.sql``}
    order by c.created_at, c.id`;
  const hit = rows.map((c) => ({ slug: c.lead_of, ch: snap.channels.get(c.channel_id) })).find((c) => c.ch?.sensitive);
  if (!actor.leadSession) return hit ? "claims in sensitive trees cannot write workspace content yet" : null;
  const lead = hit ?? (await sensitiveLead(ctx.sql, snap, actor.memberId));
  if (!lead) return null;
  const handle = snap.members.get(actor.memberId)?.handle ?? actor.memberId;
  const shown = namedLead(snap, actor, { slug: lead.slug, ch: lead.ch! });
  const what = !shown ? "a project in a sensitive channel" : shown.slug ? `${shown.slug} in sensitive #${shown.path}` : `in sensitive #${shown.path}`;
  return `@${handle} leads ${what}, and all its leads act with this session: it writes no workspace content while @${handle} leads there`;
}

/** Revision identities for a reader: commit SHAs name the whole repo, so partial readers get labels only. */
export function shaFor(snap: Snapshot, actor: Actor, sha: string): string | undefined {
  return fullReader(snap, actor, "workspace") ? sha : undefined;
}

/**
 * `tag`: one tag, or several separated by newlines, with the library's facet rule (AND across groups, OR within one;
 * `<group>:` is Not set, `untagged` no plain tag). A page of a multi-page document has no tags of its own, so a tag
 * filter lists documents only.
 */
export async function listDocs(ctx: Ctx, actor: Actor, q: { tag?: string; prefix?: string; kind?: string; q?: string }) {
  await workspace(ctx);
  const snap = await active(ctx);
  const hidden = hiddenPaths(snap, actor, "workspace");
  const sel = selection((q.tag ?? "").split("\n").map((t) => t.trim()).filter(Boolean), snap.docTags);
  // With a tag filter and a search, a multi-page document matches by any page it lets the reader read (its text is
  // on the pages, its tags on index.md), as in the library.
  const via = sel.size && q.q ? new Set((await ctx.sql<{ path: string; document: string | null }[]>`
    select path, document from doc_index
    where repo = 'workspace' and tsv @@ websearch_to_tsquery('simple', ${q.q}) ${hiddenFilter(ctx, hidden)}`)
    .filter((r) => canReadPath(snap, actor, "workspace", r.path)).map((r) => r.document ?? r.path)) : null;
  const rows = await ctx.sql<{ path: string; tags: string[]; document: string | null }[]>`
    select path, doc_id, kind, title, tags, document, author, updated_at from doc_index
    where repo = 'workspace'
      ${sel.size ? ctx.sql`and document is null` : ctx.sql``}
      ${q.prefix ? ctx.sql`and path like ${`${q.prefix.replace(/[%_]/g, "")}%`}` : ctx.sql``}
      ${q.kind ? ctx.sql`and kind = ${q.kind}` : ctx.sql``}
      ${via ? ctx.sql`and path = any(${[...via]})` : q.q ? ctx.sql`and tsv @@ websearch_to_tsquery('simple', ${q.q})` : ctx.sql``}
      -- Current policy filters inside the query, before ordering and limits (no oracle over hidden text).
      ${hiddenFilter(ctx, hidden)}
    order by updated_at desc ${sel.size ? ctx.sql`` : ctx.sql`limit 100`}`;
  return rows.filter((r) => canReadPath(snap, actor, "workspace", r.path) && passes(r.tags, sel)).slice(0, 100);
}

const hiddenFilter = (ctx: Ctx, hidden: { files: string[]; prefixes: string[] }) => ctx.sql`
  and path <> all(${hidden.files})
  and not (path like any(${hidden.prefixes.map((p) => `${p.replace(/[%_\\]/g, "\\$&")}%`)}))`;

/** A snippet as words to read: Markdown's markup (headings, emphasis, code ticks, table pipes, link targets) left out. */
const plainSnippet = (s: string) => s.replace(/\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/g, " ").replace(/(^|\s)\[[ xX]\] /g, "$1")
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[#>*_`|~]+|-{3,}/g, " ").replace(/\s+/g, " ").trim();

// Search snippets mark the matched words with these (never in Markdown text); the web shows them highlighted.
const MARK_START = "\u0002";
const MARK_END = "\u0003";

/**
 * The Docs library: every document the reader may see (a multi-page document once, by its index.md), with its page
 * count and its last change; the configuration's declared tag groups; and, with a search (`q`), the hits only, each
 * with a snippet from its best page (`hit.page` names a page of a multi-page document, never a path). Facet counts
 * and filters are the web's (`doc-tags.ts`), over these rows.
 */
export async function library(ctx: Ctx, actor: Actor, q: { q?: string }) {
  await workspace(ctx);
  const snap = await active(ctx);
  const hidden = hiddenPaths(snap, actor, "workspace");
  type Row = { path: string; doc_id: string | null; kind: string; title: string; tags: string[]; document: string | null; author: string | null; last_rev: number | null; updated_at: Date };
  const rows = (await ctx.sql<Row[]>`
    select path, doc_id, kind, title, tags, document, author, last_rev, updated_at from doc_index
    where repo = 'workspace' ${hiddenFilter(ctx, hidden)}`).filter((r) => canReadPath(snap, actor, "workspace", r.path));
  const pagesOf = new Map<string, Row[]>();
  for (const r of rows) if (r.document) pagesOf.set(r.document, [...(pagesOf.get(r.document) ?? []), r]);
  // Newest by revision (commit order); the second-precision commit time only when a row has none (a seed, recovery).
  const newer = (a: Row, b: Row) => (a.last_rev !== null && b.last_rev !== null ? a.last_rev - b.last_rev : +a.updated_at - +b.updated_at);
  let documents = rows.filter((r) => !r.document).map((r) => {
    const pages = pagesOf.get(r.path) ?? [];
    const last = [r, ...pages].reduce((a, b) => (newer(b, a) > 0 ? b : a));
    return { last, doc: { path: r.path, id: r.doc_id, kind: r.kind, title: r.title, tags: r.tags, pages: pages.length || 1, multi: pages.length > 0, updated_at: last.updated_at, author: last.author, hit: null as null | { page: string | null; snippet: string } } };
  }).sort((a, b) => newer(b.last, a.last)).map((x) => x.doc);
  const total = documents.length;
  if (q.q?.trim()) {
    const hits = await ctx.sql<{ path: string; document: string | null; title: string; snippet: string; rank: number }[]>`
      select path, document, title, ts_rank(tsv, query) rank,
        ts_headline('simple', body, query, ${`MaxWords=18, MinWords=8, MaxFragments=1, StartSel=${MARK_START}, StopSel=${MARK_END}`}) snippet
      from doc_index, websearch_to_tsquery('simple', ${q.q}) query
      where repo = 'workspace' and tsv @@ query ${hiddenFilter(ctx, hidden)}`;
    const best = new Map<string, (typeof hits)[number]>();
    for (const h of hits) {
      if (!canReadPath(snap, actor, "workspace", h.path)) continue;
      const key = h.document ?? h.path;
      if (!best.has(key) || best.get(key)!.rank < h.rank) best.set(key, h);
    }
    documents = documents.filter((d) => best.has(d.path)).map((d) => {
      const h = best.get(d.path)!;
      return { ...d, hit: { page: h.document ? h.title : null, snippet: plainSnippet(h.snippet) } };
    });
  }
  return { total, groups: snap.docTags, marks: [MARK_START, MARK_END], documents };
}

export type { PageNode };

/**
 * A document as the workspace opens it, at one revision: a multi-page document (any of its paths: the folder, its
 * index.md or a page) with its page tree and every page's text, or a single file as a one-page document. A page the
 * reader may not see is left out. `can.edit`: the reader may write every one of its files (what a page operation needs).
 */
export async function readDocument(ctx: Ctx, actor: Actor, rawPath: string, rev?: string | null) {
  const asked = safePath(rawPath.replace(/\/+$/, ""));
  // The path asked for first: whether a hidden path is some document's page is not the reader's to learn.
  await mayRead(ctx, actor, asked.endsWith(".md") ? asked : `${asked}/index.md`);
  const repo = await workspace(ctx);
  const sha = await repo.resolve(rev);
  const read = (p: string) => repo.read(p, sha);
  const snap = await activeFor(ctx, actor);
  let index = asked.endsWith(".md") ? (isDocumentIndex(asked, await read(asked)) ? asked : await documentOf(asked, read)) : `${asked}/index.md`;
  if (index && !isDocumentIndex(index, await read(index))) index = null;
  const path = index ?? asked;
  await mayRead(ctx, actor, path);
  const text = await read(path);
  if (text === null) throw await missing(ctx, actor, repo, path, rev);
  const d = parseDoc(path, text);
  const sensitive = await sensitiveClaim(ctx, snap, actor);
  const writable = (p: string) => { try { mayWrite(snap, actor, p, sensitive); return true; } catch { return false; } };
  const folder = index ? index.slice(0, -"/index.md".length) : null;
  const nodes = async (tree: PageEntry[]): Promise<PageNode[]> => (await Promise.all(tree.map(async (e) => {
    const p = `${folder}/${e.file}`;
    if (!canReadPath(snap, actor, "workspace", p)) return null;
    const t = await read(p);
    return { path: p, file: e.file, title: t !== null ? parseDoc(p, t).title : e.file.split("/").pop()!.replace(/\.md$/, ""), missing: t === null, text: t, pages: await nodes(e.pages ?? []) };
  }))).filter((n): n is PageNode => n !== null);
  const pages = index ? await nodes(pageEntries(d.meta)) : [{ path, file: path.split("/").pop()!, title: d.title, missing: false, text, pages: [] }];
  const edit = [path, ...flatten(pages).map((n) => n.path)].every(writable);
  // The files of the document this reader may read: what `updated` and a page operation are judged on.
  const listed = index ? flatFiles(pageEntries(d.meta)).map((f) => `${folder}/${f}`) : [];
  const readable = listed.filter((p) => canReadPath(snap, actor, "workspace", p));
  // A document that was a single file first: the revision that made it a folder, and where its earlier history is.
  const made = index ? await repo.creation(index) : null;
  const was = made?.deleted.find((p) => p === `${folder}.md`);
  // While its front matter does not parse, a document keeps the ID the projection holds for it (gate 2 #2). An ID two
  // files hold (outside docs/, where the backfill does not reach) names neither: read by path, it opens with no ID, so
  // read-only (gate 35 #2).
  const ownId = d.problem ? await idOf(ctx, repo, path, text) : d.id;
  const id = ownId && !rev && (await holdersOf(ctx, repo, ownId)).length > 1 ? null : ownId;
  return {
    path, folder, rev: await repo.revOf(sha), sha: shaFor(snap, actor, sha), text, id,
    title: index && typeof d.meta["title"] !== "string" ? folder!.split("/").pop()! : d.title, tags: d.tags, meta: d.meta, pages,
    // `restructure`: change the page list (add, move, delete a page) or delete the whole document. Not while a listed
    // page is hidden from this reader (the server refuses a page list that drops it), and a single file becomes a
    // folder only under docs/.
    can: { edit, restructure: edit && readable.length === listed.length && (index !== null || path.startsWith("docs/")) },
    // "Updated 3 h ago by @maya": the last commit to the document's files this reader may read (the library's rule).
    updated: await repo.lastChange([path, ...readable], sha),
    // `page`: the first page that holds the old file's body, while it is the same page since the conversion (gate 3 #2).
    // `since`: the revision the converted file was last made at; a draft read before it read another file (gate 26 #2).
    became: was ? { rev: await repo.revOf(made!.sha), from: was, since: await (async () => { const a = await repo.lastAdded(was, made!.sha); return a ? repo.revOf(a) : null; })(), page: await (async () => {
      const first = freeFile(new Set(), was.split("/").pop()!.slice(0, -3));
      return (await repo.changesSince(`${folder}/${first}`, made!.sha)).length ? null : first;
    })() } : null,
    // Two files hold its ID (from before v2): a client keys it by path (I6).
    ambiguous: d.id ? Number((await ctx.sql<{ n: string }[]>`select count(*) n from doc_index where repo = ${repo.name} and doc_id = ${d.id} and document is null`)[0]?.n ?? 0) > 1 : false,
  };
}

/**
 * A document's history: for a multi-page document, every commit that touched a file in its folder (newest first, at
 * most `limit`), each with the files it touched there; for a single file, that file's log. A partial reader sees only
 * the commits whose touched files it may all read.
 */
export async function documentLog(ctx: Ctx, actor: Actor, rawPath: string, limit = 30) {
  const asked = safePath(rawPath.replace(/\/+$/, ""));
  await mayRead(ctx, actor, asked);
  const repo = await workspace(ctx);
  const read = (p: string) => repo.read(p);
  // A document's folder names its index.md (gate 31 #10), as docs.document reads it.
  const folderIndex = asked.endsWith(".md") ? null : `${asked}/index.md`;
  const index = isDocumentIndex(asked, await read(asked)) ? asked : folderIndex && isDocumentIndex(folderIndex, await read(folderIndex)) ? folderIndex : await documentOf(asked, read);
  if (!index) {
    await mayReadHistory(ctx, actor, asked);
    return (await repo.log(asked, limit)).map((r) => ({ ...r, paths: [asked] }));
  }
  await mayRead(ctx, actor, index);
  const snap = await active(ctx);
  return (await repo.logFiles(index.slice(0, -"index.md".length), limit)).filter((r) => r.paths.every((p) => canReadPath(snap, actor, "workspace", p)));
}

/** RepoView tree: every path the reader may read, with the SHA of the blob at HEAD. */
export async function tree(ctx: Ctx, actor: Actor, prefix: string) {
  const repo = await workspace(ctx);
  const snap = await active(ctx);
  const head = await repo.head();
  // NUL-delimited: Git never quotes the names, so path rules see the real paths.
  const out = await Bun.$`git -C ${repo.dir} ls-tree -r -z HEAD`.quiet().text();
  const files = out.split("\0").filter(Boolean).map((l) => {
    const tab = l.indexOf("\t");
    return { path: l.slice(tab + 1), blob: l.slice(0, tab).split(" ")[2]! };
  }).filter((f) => f.path.startsWith(prefix) && canReadPath(snap, actor, "workspace", f.path));
  return { rev: await repo.revOf(head), sha: shaFor(snap, actor, head), files: files.map((f) => ({ path: f.path })) };
}

export async function readDoc(ctx: Ctx, actor: Actor, path: string, rev?: string | null) {
  await mayRead(ctx, actor, path);
  const repo = await workspace(ctx);
  const sha = await repo.resolve(rev);
  const text = await repo.read(path, sha);
  if (text === null) throw await missing(ctx, actor, repo, safePath(path), rev);
  // What the viewer may do with it, by the check deleteDoc makes; the web only renders it.
  const mayDelete = await (async () => {
    const snap = await activeFor(ctx, actor);
    mayWrite(snap, actor, safePath(path), await sensitiveClaim(ctx, snap, actor));
    return true;
  })().catch(() => false);
  return { path: safePath(path), rev: await repo.revOf(sha), sha: shaFor(await active(ctx), actor, sha), text, ...parseDoc(path, text), can: { delete: mayDelete } };
}

/**
 * The files that hold document `id` at HEAD (I6): a single file, or a multi-page document's index.md, whose front matter
 * carries it. Read from doc_index, then verified against HEAD's text. Inside the writer queue, so it follows every
 * commit before it.
 */
export async function holdersOf(ctx: Ctx, repo: Repo, id: string): Promise<string[]> {
  const rows = await ctx.sql<{ path: string }[]>`select path from doc_index where repo = ${repo.name} and doc_id = ${id} and document is null order by path`;
  const read = (p: string) => repo.read(p);
  const out: string[] = [];
  for (const { path } of rows) {
    const t = await read(path);
    // Unparseable front matter (a repair in progress) holds the ID the projection kept for it (gate #9).
    const d = t === null ? null : parseDoc(path, t);
    if (d && (d.id === id || d.problem) && !(await documentOf(path, read))) out.push(path);
  }
  return out;
}

/**
 * Where a legacy single file went when another writer made it a multi-page document (Add page): its index.md, the
 * page that holds its old body and the document's ID. Null when it was not converted.
 */
export async function movedTo(repo: Repo, path: string, base?: string | null): Promise<{ path: string; index: string; file: string; id: string | null } | null> {
  if (!path.endsWith(".md")) return null;
  const index = `${path.slice(0, -3)}/index.md`;
  let conversion: string;
  if (base) {
    // The file the writer read is the one converted: the first add or delete of its path since its base is the
    // conversion (gate #1). The path may have been used again after it (gate 9 #5): the body is still on the page.
    const first = (await repo.changesSince(path, base))[0];
    if (!first) return null;
    const f = await repo.commitFiles(first);
    if (!f.deleted.includes(path) || !f.added.includes(index)) return null;
    conversion = first;
  } else {
    const gone = await repo.deletion(path);
    if (!gone?.added.includes(index) || (await repo.read(path)) !== null) return null;
    conversion = gone.sha;
  }
  const text = await repo.read(index);
  if (!isDocumentIndex(index, text)) return null;
  // The conversion's first page holds the old body: the file's name, or `index-2.md` for an `index.md` (gate #2), and
  // the same page since the conversion: deleted and made again under that name, it is another page (gate 3 #2).
  const file = freeFile(new Set(), path.split("/").pop()!.slice(0, -3));
  if (!flatFiles(pageEntries(parseDoc(index, text!).meta)).includes(file)) return null;
  if ((await repo.changesSince(`${path.slice(0, -3)}/${file}`, conversion)).length) return null;
  return { index, file, path: `${path.slice(0, -3)}/${file}`, id: parseDoc(index, text!).id };
}

/**
 * A document read by path that is not there: 404, with `moved_to` when another writer made the legacy file a
 * multi-page document (I6), so a client re-keys instead of showing "Deleted document". Only for a reader of the new path.
 */
async function missing(ctx: Ctx, actor: Actor, repo: Repo, path: string, rev?: string | null): Promise<Problem> {
  const moved = rev ? null : await movedTo(repo, path).catch(() => null);
  if (moved && canReadPath(await active(ctx), actor, "workspace", moved.index)) return new Problem(404, "not_found", "document not found", { moved_to: moved });
  return notFound("document");
}

/** A file's ID: its front matter's, or, while that does not parse, the one the projection kept for it (gate #9). */
export async function idOf(ctx: Ctx, repo: Repo, path: string, text: string): Promise<string | null> {
  const d = parseDoc(path, text);
  if (!d.problem) return d.id;
  const [r] = await ctx.sql<{ doc_id: string | null }[]>`select doc_id from doc_index where repo = ${repo.name} and path = ${path}`;
  return r?.doc_id ?? null;
}

/** What a web save is bound to (I6): the document's ID (or that the legacy file has none yet) and its file. */
export interface SaveBinding { doc_id: string; file: string }

const pageDeleted = (path: string, extra: Record<string, unknown> = {}) => new Problem(409, "page_deleted", `${path} is gone: another writer deleted it`, { path, ...extra });
const targetMoved = (path: string, to: { path: string; file: string; id: string | null }) => new Problem(409, "target_moved", `${path} is now ${to.path}`, { path, moved_to: to });

/**
 * A web save lands on the file it was made for, or is refused (I6): `path` still holds that document's `file`. With
 * `doc_id`, the document is found by its ID (a single file, or a page its index.md lists); when that is now another path
 * (a conversion), `target_moved` names it; when the file or the document is gone, or the file was deleted and made
 * again since `base`, `page_deleted`. The web saves only documents with an ID (every `docs/` file has one: see
 * identifyDocuments); the CLI writes by path.
 */
/**
 * A multi-page document's folder moved in one commit, its ID kept (gate 21 #2): `path`, a page of the old folder, is
 * the same page in `holder`'s folder when that commit deleted the old manifest (which held the ID at `base`) and the old
 * page, and added the new page, which has not been deleted or made again since.
 */
async function folderMoved(repo: Repo, path: string, bind: SaveBinding, base: string | null, holder: string): Promise<{ path: string; file: string; id: string } | null> {
  if (!base || !path.endsWith(`/${bind.file}`)) return null;
  const oldIndex = `${path.slice(0, -bind.file.length - 1)}/index.md`;
  const was = await repo.read(oldIndex, base).catch(() => null);
  if (!isDocumentIndex(oldIndex, was) || parseDoc(oldIndex, was!).id !== bind.doc_id) return null;
  const made = await repo.creation(holder);
  if (!made || !made.deleted.includes(oldIndex) || !made.deleted.includes(path)) return null;
  // The page saved for is the one that moved: there at the base, never deleted or made again before the move (gate 22 #2).
  if ((await repo.read(path, base).catch(() => null)) === null || (await repo.addedOrDeletedBetween(path, base, made.sha))) return null;
  const to = `${holder.slice(0, -"index.md".length)}${bind.file}`;
  const page = await repo.creation(to);
  if (!page || page.sha !== made.sha || (await repo.addedOrDeletedSince(to, made.sha))) return null;
  const now = await repo.read(holder);
  // The manifest itself is the document's own file, never listed in its pages (gate 26 #4).
  if (!isDocumentIndex(holder, now) || (bind.file !== "index.md" && !flatFiles(pageEntries(parseDoc(holder, now!).meta)).includes(bind.file))) return null;
  return { path: to, file: bind.file, id: bind.doc_id };
}

async function bindSave(ctx: Ctx, repo: Repo, path: string, bind: SaveBinding, base: string | null): Promise<void> {
  const read = (p: string) => repo.read(p);
  {
    const holders = await holdersOf(ctx, repo, bind.doc_id);
    // The revision it was resolved at: a session that has read the document since (restored meanwhile) knows the
    // refusal is stale (gate 30 #2).
    if (!holders.length) throw pageDeleted(path, { document_deleted: true, at_rev: await repo.revOf(await repo.head()), ...(await deletedBy(repo, path)) });
    // Converted since the base (even if the old path was used again after): the body is on the folder's first page.
    const here = await read(path);
    if (here !== null && !holders.includes(path) && !(await documentOf(path, read))) {
      const moved = base ? await movedTo(repo, path, base) : null;
      if (moved && moved.id === bind.doc_id) throw targetMoved(path, { path: moved.path, file: moved.file, id: moved.id });
      // The path holds another document now. Its own ID moved to a single file (renamed, its path then reused): found
      // there below (gate 20 #6). Held by a multi-page document, only a verified folder move is followed; anything
      // else, a rename then a conversion too, is not guessed at: the file saved for is gone (gate 21 #1).
      if (holders.length !== 1) throw pageDeleted(path, await deletedBy(repo, path));
      if (isDocumentIndex(holders[0]!, await read(holders[0]!))) {
        const folder = await folderMoved(repo, path, bind, base, holders[0]!);
        if (folder) throw targetMoved(path, folder);
        throw pageDeleted(path, await deletedBy(repo, path));
      }
    }
    const folderOf = (h: string) => h.slice(0, -"index.md".length);
    const holder = holders.find((h) => h === path || (h.endsWith("/index.md") && path.startsWith(folderOf(h)))) ?? (holders.length === 1 ? holders[0]! : null);
    if (!holder) throw new Problem(409, "doc_id_ambiguous", `two files hold the document ID ${bind.doc_id}`, { path });
    // A single file converted since: its body is the folder's first page, never its manifest (gate #2).
    if (here === null && isDocumentIndex(holder, await read(holder)) && !path.startsWith(folderOf(holder))) {
      const moved = await movedTo(repo, path, base);
      if (moved && moved.id === bind.doc_id) throw targetMoved(path, { path: moved.path, file: moved.file, id: moved.id });
      const folder = await folderMoved(repo, path, bind, base, holder);
      if (folder) throw targetMoved(path, folder);
      throw pageDeleted(path, await deletedBy(repo, path));
    }
    const text = (await read(holder))!;
    // A page whose manifest does not parse now (Raw edited into broken YAML): which file it is cannot be told, so the
    // save waits, refused with a code; it never goes to the manifest itself (model seed 20340).
    if (holder !== path && holder.endsWith("/index.md") && path.startsWith(folderOf(holder)) && !isDocumentIndex(holder, text)) {
      throw conflict("manifest_unreadable", `${holder} does not parse: fix it in Raw first, then save again`, { path: holder });
    }
    // A manifest saved after its folder moved (into its parent too): the moved manifest only through a verified move
    // (gate 27 #5).
    if (bind.file === "index.md" && path !== holder && isDocumentIndex(holder, text)) {
      const folder = await folderMoved(repo, path, bind, base, holder);
      if (folder && folder.path === holder) throw targetMoved(path, folder);
      throw pageDeleted(path, await deletedBy(repo, path));
    }
    let resolved: string | null = holder;
    if (isDocumentIndex(holder, text)) {
      resolved = bind.file === "index.md" && path === holder ? holder : flatFiles(pageEntries(parseDoc(holder, text).meta)).includes(bind.file) ? folderOf(holder) + bind.file : null;
    }
    // Listed but gone (another writer deleted the page's file): deleted, not an empty file to merge with.
    if (!resolved || (await read(resolved)) === null) throw pageDeleted(path, await deletedBy(repo, path));
    // A page that resolves to another path (its folder moved, into its parent too): only a verified move (gate 23 #2).
    if (resolved !== path && holder.endsWith("/index.md") && !(bind.file === "index.md" && path === holder)) {
      const folder = await folderMoved(repo, path, bind, base, holder);
      if (folder && folder.path === resolved) throw targetMoved(path, folder);
      throw pageDeleted(path, await deletedBy(repo, path));
    }
    // A single file holding the ID is saved to (or followed to) only when the path saved for was that same document at
    // the base: never a page of a document whose ID a batch gave to a single file, at another path (gate 24 #2) or at
    // the page's own path (gate 25 #1). Front matter that did not parse then cannot say; its shape still must.
    if (!isDocumentIndex(holder, text) && base) {
      const was = await repo.read(path, base).catch(() => null);
      const wasPage = was !== null && (await documentOf(path, (q) => repo.read(q, base).catch(() => null))) !== null;
      if (was === null || isDocumentIndex(path, was) || wasPage || (!parseDoc(path, was).problem && parseDoc(path, was).id !== bind.doc_id)) throw pageDeleted(path, await deletedBy(repo, path));
    }
    if (resolved !== path) throw targetMoved(path, { path: resolved, file: holder.endsWith("/index.md") ? bind.file : resolved.split("/").pop()!, id: bind.doc_id });
    // The same file since the base: a page deleted and added again under its name is another page (gate 2 #10).
    if (base && (await repo.addedOrDeletedSince(path, base))) throw pageDeleted(path, await deletedBy(repo, path));
  }
}

/** Who deleted `path` last, and in which revision, when the history knows. */
async function deletedBy(repo: Repo, path: string): Promise<{ deleted?: { rev: number | null; author: string } }> {
  const d = await repo.deletion(path).catch(() => null);
  return d ? { deleted: { rev: d.rev, author: d.author } } : {};
}

/** A lane write's answer (I2, I3): what the server stored for the file, its ID and its parsed title and tags. */
/** The title a document shows: an index.md with no title of its own shows its folder's name (as a read does). */
export const shownTitleOf = (path: string, text: string, d = parseDoc(path, text)): string => (isDocumentIndex(path, text) && typeof d.meta["title"] !== "string" ? path.split("/").at(-2)! : d.title);

export async function laneAnswer(repo: Repo, path: string, c: { rev: number; merged: boolean; stored: Record<string, string | null>; sha?: string; committed?: boolean }, theirs: LaneAnswer["theirs"] = null, writeId?: string): Promise<LaneAnswer> {
  const stored = c.stored[path] ?? "";
  const d = parseDoc(path, stored);
  const page = path.endsWith(".md") && (await documentOf(path, (p) => repo.read(p))) !== null;
  // The file's revision just before this write: a client whose op saw exactly that one knows nobody else's edit came
  // in between (gate 33 #7).
  // A write that changed nothing made no commit: it says nothing about what came before (gate 34 #1).
  const prior = c.sha && c.committed !== false ? (await repo.lastRevAuthor(path, `${c.sha}^`).catch(() => ({ rev: null }))).rev : null;
  // The title a read at the same revision shows (gate 32 #12).
  return { ...(writeId ? { write_id: writeId } : {}), path, id: page ? null : d.id, rev: c.rev, stored, parsed: { title: shownTitleOf(path, stored, d), tags: page ? [] : d.tags }, merged: c.merged, theirs, prior };
}

/**
 * Write a whole file. Replacing an existing file needs the revision the writer read (`base_rev`,
 * or "HEAD" to overwrite on purpose): a stale base merges three-way or conflicts. The answer says what was stored
 * (`stored`, byte for byte). The web's saves also name the document and file they were made for (`bind`) and a
 * `write_id`, whose receipt answers a write sent again.
 */
export async function writeDoc(ctx: Ctx, actor: Actor, input: { path: string; text: string; base_rev?: string | null; message?: string; title?: string; tags?: string[]; bind?: SaveBinding; write_id?: string }) {
  const snap = await activeFor(ctx, actor);
  const path = safePath(input.path);
  mayWrite(snap, actor, path, await sensitiveClaim(ctx, snap, actor));
  const repo = await workspace(ctx);
  return repo.exclusive(async () => {
    const prior = await receipt(ctx, actor, input.write_id);
    if (prior) return prior;
    const base = input.base_rev === "HEAD" ? null : input.base_rev ?? null;
    if (input.bind) {
      await bindSave(ctx, repo, path, input.bind, base).catch(async (e) => {
        // The refused text's title and tags, read by the server: the client's metadata recovery shows them (I6).
        if (e instanceof Problem && e.code === "target_moved") {
          // Moved where this writer cannot read: to them the file saved for is gone, as a deleted one is (hidden =
          // missing). The refusal stands; it names no destination, ID or text.
          const can = await readerOf(ctx, actor);
          if (!can((e.extra["moved_to"] as { path: string }).path)) {
            const seen = (await holdersOf(ctx, repo, input.bind!.doc_id)).some(can);
            throw pageDeleted(path, { ...(seen ? {} : { document_deleted: true, at_rev: await repo.revOf(await repo.head()) }), ...(await deletedBy(repo, path)) });
          }
          const d = parseDoc(path, input.text);
          Object.assign(e.extra, { parsed: { title: d.title, tags: d.tags } });
          // The destination as it was verified: the client rebases on exactly these bytes and this revision, so a
          // replacement made after the check is refused on the next save (gate 24 #1).
          const to = e.extra["moved_to"] as { path: string };
          Object.assign(to, { rev: await repo.revOf(await repo.head()), text: await repo.read(to.path) });
        }
        throw e;
      });
    }
    const current = await repo.read(path);
    if (current !== null && !input.base_rev) {
      throw conflict("base_required", `${path} exists: pass the revision you read (base_rev), or HEAD to overwrite it`, { try: `mue doc ${path}` });
    }
    const existingId = current !== null && path.endsWith(".md") ? await idOf(ctx, repo, path, current) : null;
    const page = (await documentOf(path, (p) => repo.read(p))) !== null;
    const text = withId(path, input.text, existingId, input.title, input.tags, page);
    const head = await repo.head();
    const c = await repo.writeNow({ [path]: text }, authorOf(snap, actor), (input.message ?? `Edit ${path}`) + writeTrailer(input.write_id, base, path, actor.memberId), base, planHooks(ctx, repo, actor));
    await logContent(ctx, actor, path, c.rev);
    const answer = await laneAnswer(repo, path, c, c.merged ? await repo.lastRevAuthor(path, head) : null, input.write_id);
    await recordReceipt(ctx, actor, input.write_id, answer);
    return { ...answer, sha: shaFor(snap, actor, c.sha) };
  });
}

/** Read-modify-write inside the writer queue, so concurrent edits are never lost. */
async function update(ctx: Ctx, actor: Actor, rawPath: string, message: string, fn: (current: string | null) => string, opts: { restore?: boolean } = {}) {
  const snap = await activeFor(ctx, actor);
  const path = safePath(rawPath);
  mayWrite(snap, actor, path, await sensitiveClaim(ctx, snap, actor));
  const repo = await workspace(ctx);
  return repo.exclusive(async () => {
    const current = await repo.read(path);
    const existingId = current !== null && path.endsWith(".md") ? await idOf(ctx, repo, path, current) : null;
    const page = (await documentOf(path, (p) => repo.read(p))) !== null;
    const c = await repo.writeNow({ [path]: withId(path, fn(current), existingId, undefined, undefined, page) }, authorOf(snap, actor), message, null, planHooks(ctx, repo, actor, opts));
    await logContent(ctx, actor, path, c.rev);
    return { ...(await laneAnswer(repo, path, c)), sha: c.sha };
  });
}

export async function appendDoc(ctx: Ctx, actor: Actor, input: { path: string; text: string; message?: string }) {
  if (vouched(safePath(input.path))) throw wholeFileRequired(safePath(input.path));
  return update(ctx, actor, input.path, input.message ?? `Append to ${input.path}`, (cur) => `${cur ?? ""}${cur && !cur.endsWith("\n") ? "\n" : ""}${input.text}\n`);
}

/** Replace one exact passage (it must occur once); the replacement is literal text. */
export async function patchDoc(ctx: Ctx, actor: Actor, input: { path: string; find: string; replace: string; message?: string }) {
  if (vouched(safePath(input.path))) throw wholeFileRequired(safePath(input.path));
  return update(ctx, actor, input.path, input.message ?? `Patch ${input.path}`, (cur) => {
    if (cur === null) throw notFound("document");
    const n = cur.split(input.find).length - 1;
    if (n !== 1) throw invalid("patch_ambiguous", n === 0 ? "the passage to replace was not found" : `the passage occurs ${n} times; make it unique`);
    return cur.replace(input.find, () => input.replace);
  });
}

export async function restoreDoc(ctx: Ctx, actor: Actor, input: { path: string; rev: string }) {
  const old = await readDoc(ctx, actor, input.path, input.rev);
  // Restore is the one write that may bring a retired ID back.
  return update(ctx, actor, input.path, `Restore ${input.path} to r${old.rev}`, () => old.text, { restore: true });
}

export async function deleteDoc(ctx: Ctx, actor: Actor, rawPath: string, base?: string | null) {
  const snap = await activeFor(ctx, actor);
  const path = safePath(rawPath);
  mayWrite(snap, actor, path, await sensitiveClaim(ctx, snap, actor));
  const repo = await workspace(ctx);
  return repo.exclusive(async () => {
    const c = await repo.writeNow({ [path]: null }, authorOf(snap, actor), `Delete ${path}`, base ?? null, planHooks(ctx, repo, actor));
    await logContent(ctx, actor, path, c.rev);
    return { rev: c.rev, stored: c.stored };
  });
}

/**
 * One changeset (mue sync push): every file is checked, merged or refused before anything is
 * published, then all of it lands in a single commit. Each file carries the revision it was based on.
 */
export async function writeBatch(ctx: Ctx, actor: Actor, input: { files: Record<string, { text: string | null; base: string | null }>; message?: string }) {
  const snap = await activeFor(ctx, actor);
  const sensitive = await sensitiveClaim(ctx, snap, actor);
  const paths = Object.keys(input.files).map(safePath);
  for (const p of paths) mayWrite(snap, actor, p, sensitive);
  if (!paths.length) throw invalid("empty", "nothing to write");
  // Two writes to one file (`docs/a.md` and `/docs/a.md`) would collapse into one, silently: refused.
  const twice = paths.find((p, i) => paths.indexOf(p) !== i);
  if (twice) throw invalid("duplicate_path", `the batch writes ${twice} twice`);
  // A single file that becomes a folder (Docs' Add page) moves its path: a path rule naming the file would stay behind
  // and stop applying, so the move waits until an admin changes the rule.
  for (const [raw, f] of Object.entries(input.files)) {
    const p = safePath(raw);
    if (f.text !== null || !p.endsWith(".md") || !paths.some((q) => q.startsWith(`${p.slice(0, -3)}/`))) continue;
    // Only a document under docs/ becomes a folder: elsewhere the server reads files by their fixed path (a lead's
    // notes, a project's files), and the move would take one away.
    const index = `${p.slice(0, -3)}/index.md`;
    const made = Object.entries(input.files).find(([k]) => safePath(k) === index)?.[1];
    if (made?.text && isDocumentIndex(index, made.text) && !p.startsWith("docs/")) {
      throw invalid("convert_outside_docs", `${p} is not under docs/: only a document there becomes a multi-page document`);
    }
    if (snap.pathRules.some((r) => r.repo === "workspace" && r.path === p)) {
      throw conflict("path_rule_names_file", `a path rule names ${p}: moving it into ${p.slice(0, -3)}/ would leave that rule behind`, { hint: `Ask an admin to change the rule to workspace:${p.slice(0, -3)}/ first (taxonomy/tags.yaml).` });
    }
  }
  const repo = await workspace(ctx);
  return repo.exclusive(async () => {
    const head = await repo.head();
    // A page's document is read from this batch first (an index.md written with it), then from HEAD.
    // By normalized path (`/docs/x/index.md` is `docs/x/index.md`, gate 9 #4).
    const byPath = new Map(Object.entries(input.files).map(([k, v]) => [safePath(k), v.text]));
    const readNew = (p: string) => (byPath.has(p) ? Promise.resolve(byPath.get(p)!) : repo.read(p));
    // Per-file bases: rebase each change onto HEAD first (merge or conflict), then commit them together.
    const changes: Record<string, string | null> = {};
    for (const [raw, f] of Object.entries(input.files)) {
      const path = safePath(raw);
      const current = await repo.read(path);
      if (current !== null && !f.base) throw conflict("base_required", `${path} exists on the server; pull first`);
      // The effective ID (gate 10 #3), and a page if either the submitted or HEAD's manifest lists it (gate 10 #4: a
      // stale manifest that merges keeps HEAD's listing).
      const existingId = current !== null && path.endsWith(".md") ? await idOf(ctx, repo, path, current) : null;
      const page = (await documentOf(path, readNew)) !== null || (await documentOf(path, (p) => repo.read(p))) !== null;
      const text = f.text === null ? null : withId(path, f.text, existingId, undefined, undefined, page);
      if (!f.base || (await repo.resolve(f.base)) === head) {
        changes[path] = text;
        continue;
      }
      const ancestor = await repo.read(path, f.base);
      if (current === ancestor) {
        changes[path] = text;
        continue;
      }
      const last = await repo.lastRevAuthor(path, head);
      if (text === null) throw conflict("stale_base", `${path} changed since ${f.base}; not deleted`, { path, current: current ?? "", ...last });
      if (vouched(path)) throw conflict("stale_base", `${path} changed since ${f.base}: it is only ever replaced whole, never merged`, { path, current: current ?? "", ...last, hint: "Pull, reapply your change and push again." });
      const merged = await (docMerge(path) ?? mergeText)(ancestor ?? "", current ?? "", text);
      if (merged === null) throw conflict("stale_base", `${path} changed since ${f.base}; merge did not apply cleanly`, { path, current: current ?? "", ...last });
      changes[path] = merged;
    }
    const c = await repo.writeNow(changes, authorOf(snap, actor), input.message ?? `Sync ${paths.length} files`, null, planHooks(ctx, repo, actor));
    await logContent(ctx, actor, paths[0]!, c.rev);
    // `files` (null: deleted) is what mue sync push reads; `stored` is the same bytes under the name every write answer uses.
    return { rev: c.rev, files: c.stored, stored: c.stored };
  });
}

export async function logContent(ctx: Ctx, actor: Actor, path: string, rev: number): Promise<void> {
  await tx(ctx.sql, (t) => emit(t, { kind: "content.written", actor_id: actor.memberId || null, payload: { repo: "workspace", path_kind: path.split("/")[0] ?? "", rev } }));
}

export async function addLearning(ctx: Ctx, actor: Actor, input: { title: string; body: string; tags?: string[]; thread_id?: string | null }) {
  if (!input.title?.trim() || !input.body?.trim()) throw invalid("missing_field", "a learning needs a title and a body", { missing: ["title", "body"].filter((k) => !(input as Record<string, unknown>)[k]) });
  const slug = input.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "learning";
  const id = newId("doc");
  const meta = { id, title: input.title, tags: input.tags ?? [], ...(input.thread_id ? { thread: input.thread_id } : {}) };
  // The ID in the name keeps two same-titled learnings apart.
  return writeDoc(ctx, actor, { path: `learnings/${new Date().toISOString().slice(0, 10)}-${slug}-${id.slice(-6)}.md`, text: renderDoc(meta, `${input.body.trim()}\n`), message: `Learning: ${input.title}` });
}

// ---- projects and tasks -----------------------------------------------------------------------

function projectStartProblem(snap: Snapshot, actor: Actor, p: { owner_id: string | null; channel_path: string | null }) {
  if (actor.untrusted) return forbidden("an untrusted claim cannot start projects");
  if (p.owner_id !== actor.memberId && !adminActor(snap, actor)) return refuse(snap, actor, "Only the project owner or an administrator can start tasks.");
  if (!p.channel_path) return invalid("project_channel", "Set a destination channel before starting tasks.");
  const chId = resolveChannelRef(snap, "", p.channel_path);
  const ch = chId ? snap.channels.get(chId) : undefined;
  return !ch || !can(snap, actor, "post", ch) ? forbidden(`You cannot start tasks in ${p.channel_path}.`) : null;
}

export async function listProjects(ctx: Ctx, actor: Actor) {
  const repo = await workspace(ctx);
  const snap = await active(ctx);
  // The lead's last activity (ADR 0009): the newest message its lead member posted in the lead thread.
  // It is the lead thread's, so it is null for a viewer who cannot read that thread's channel (I1).
  const rows = await ctx.sql<{ slug: string; kind: boolean; kind_of: string | null; lead_id: string | null; lead_thread: string | null; lead_template: string | null; lead_model: string | null; lead_effort: string | null; lead_run: LeadRun | null; own_run: OwnRun | null; lead_channel: string | null; lead_channel_id: string | null; lead_active_at: Date | null; last_message_at: Date | null; last_message_kind: string | null; last_message_author: string | null; last_message_body: string | null }[]>`
    select p.id, p.slug, p.title, p.owner_id, p.channel_path, p.paused, p.goal, p.lead_id, p.lead_thread_id lead_thread, p.lead_template, p.lead_model, p.lead_effort, p.lead_run, ${ownRun(ctx.sql)} own_run, p.lead_channel, p.kind, p.kind_of,
           lm.created_at last_message_at, lm.kind last_message_kind, lm.author_id last_message_author, left(lm.body, 280) last_message_body,
           (select lt.channel_id from threads lt where lt.id = p.lead_thread_id) lead_channel_id,
           (select max(m.created_at) from messages m where m.thread_id = p.lead_thread_id and m.author_kind = 'member' and m.author_id = p.lead_id) lead_active_at,
           count(t.*) filter (where not t.removed)::int total,
           count(t.*) filter (where not t.removed and t.status = 'done')::int done,
           count(t.*) filter (where not t.removed and t.status = 'doing')::int doing,
           (select t2.title from tasks t2 where t2.project_id = p.id and not t2.removed and t2.status in ('doing', 'todo')
            order by (t2.status = 'doing') desc, t2.ordinal limit 1) current_task
    from projects p left join tasks t on t.project_id = p.id
    -- The lead conversation's newest message, for the inbox: members' posts and digests.
    left join lateral (select m.created_at, m.kind, m.author_id, m.body from messages m
                       where m.thread_id = p.lead_thread_id and m.kind in ('root', 'post', 'digest') order by m.created_at desc, m.id desc limit 1) lm on true
    where not p.paused group by p.id, lm.created_at, lm.kind, lm.author_id, lm.body order by p.slug`;
  const readsLead = (id: string | null) => {
    const ch = id ? snap.channels.get(id) : undefined;
    return !!ch && can(snap, actor, "read", ch);
  };
  const readable = rows.filter((p) => planReadable(snap, actor, p.slug));
  // Why each lead cannot wake, under one snapshot (the project page says the same).
  const problems = await tx(ctx.sql, async (t) => Promise.all(readable.map((p) => (readsLead(p.lead_channel_id) ? leadRunProblem(t, snap, { ...p, lead_thread_id: p.lead_thread }) : null))));
  // Whether the viewer may start an instance of a live kind (`createProject`): they may write, and (below) they may talk
  // where its instances' lead does, in the channel its `instances:` block names, else its own lead's.
  const mayStart = !actor.untrusted && mayVouch(snap, actor);
  // Where each kind's instances talk, and who leads them: its file's to say (`instances:`).
  const kinds = new Map(await Promise.all(readable.filter((p) => p.kind).map(async (p) => {
    const decl = parsedOr(await repo.read(`projects/${p.slug}/project.yaml`));
    const lead = decl && projectRow(snap, instanceFields(decl)).lead_id;
    return [p.slug, { lane: await instanceLane(ctx.sql, snap, p.slug, p.lead_channel, decl), lead: lead ? snap.members.get(lead)?.handle ?? null : null }] as const;
  })));
  return readable.map(({ lead_id, lead_channel_id, lead_active_at, lead_template, lead_model, lead_effort, lead_run, own_run, lead_channel, last_message_at, last_message_kind, last_message_author, last_message_body, kind_of, ...p }, i) => {
    const reads = readsLead(lead_channel_id);
    const lc = kinds.get(p.slug)?.lane;
    return {
      ...p, kind_of: kind_of && planReadable(snap, actor, kind_of) ? kind_of : null,
      can_instance: p.kind && mayStart && !!lc && mayTalkToLead(snap, actor, lc) && !kindRestricted(snap, p.slug),
      // Who leads a kind's instances: its own lead, unless its `instances:` names another.
      instance_lead: kinds.get(p.slug)?.lead ?? null,
      // Or the starter's own agent (ADR 0027).
      own_agents: ownAgentKind(snap, p.slug),
      lead: lead_id ? snap.members.get(lead_id)?.handle ?? lead_id : null, lead_active_at: reads ? lead_active_at : null,
      lead_problem: problems[i] ?? null,
      last_message: reads && last_message_at ? {
        at: last_message_at, kind: last_message_kind,
        author: last_message_author ? snap.members.get(last_message_author)?.handle ?? null : null,
        // A digest carries IDs only; the inbox shows it as activity, not text.
        text: last_message_kind === "post" ? last_message_body : null,
      } : null,
    };
  });
}

export async function getProject(ctx: Ctx, actor: Actor, slug: string) {
  const snap = await active(ctx);
  if (!planReadable(snap, actor, slug)) throw notFound("project");
  const [row] = await ctx.sql<{ id: string; slug: string; title: string; owner_id: string | null; channel_path: string | null; paused: boolean; goal: string | null; lead_id: string | null; lead_template: string | null; lead_model: string | null; lead_effort: string | null; lead_run: LeadRun | null; own_run: OwnRun | null; parent_slugs: string[]; lead_thread_id: string | null; lead_channel: string | null; lead_thread_channel: string | null; feed_every: string | null; wake_at: Date | null; wake_note: string | null; kind: boolean; kind_of: string | null; concluded_at: Date | null; retired: boolean }[]>`
    select id, slug, title, owner_id, channel_path, paused, goal, lead_id, lead_template, lead_model, lead_effort, lead_run, ${ownRun(ctx.sql)} own_run, parent_slugs, lead_thread_id, lead_channel, feed_every, wake_at, wake_note,
           kind, kind_of, concluded_at, retired,
           (select lt.channel_id from threads lt where lt.id = lead_thread_id) lead_thread_channel
    from projects p where repo = 'workspace' and slug = ${slug}`;
  if (!row) throw notFound("project");
  const { goal, lead_id, lead_template, lead_model, lead_effort, lead_run, own_run, parent_slugs, lead_thread_id, lead_channel, lead_thread_channel, feed_every, wake_at, wake_note, kind, kind_of, concluded_at, retired, ...p } = row;
  // Why its lead cannot wake, and its timer: the lead thread's, so only for a viewer who may read its channel (I1).
  const threadCh = lead_thread_channel ? snap.channels.get(lead_thread_channel) : undefined;
  const readsLead = !lead_thread_id || (!!threadCh && canIn(snap, actor, "read", threadCh));
  const { problem: lead_problem, waiting } = readsLead ? await tx(ctx.sql, (t) => leadRunState(t, snap, row)) : { problem: null, waiting: null };
  // Whether the lead got its messages: its latest wake, under the same rule (I1).
  const lead_state = readsLead && lead_thread_id ? await leadWakeState(ctx.sql, lead_thread_id, threadCh ? [...await trustedIds(ctx.sql, snap, threadCh, lead_id)] : [], ownAgentPerson(snap, lead_id)) : null;
  const run = threadCh ? leadRun(snap, threadCh, row) : null;
  const cloud = readsLead && lead_id && lead_thread_id && serverRun(run?.key ?? null) ? await wrapperFor(ctx.sql, lead_id, run) : undefined;
  const lead_runtime = cloud?.runner ? await leadRuntime(ctx.sql, snap, { ...cloud, runner: cloud.runner }, snap.members.get(lead_id!)?.handle ?? lead_id!, lead_thread_id!, lead_id!, run?.budget) : null;
  if (lead_runtime && waiting) lead_runtime.text = waiting;
  // The lead (ADR 0009): its template as the configuration has it now (missing: removed since), and the run settings
  // it would get, the project's own over the template's: what they name, and the run in effect with the layer that chose it
  // (ADR 0023), which names the lead channel's run, so only for a viewer who may read that channel.
  const template = lead_template ? snap.leadTemplates.get(lead_template) : undefined;
  const parents = parent_slugs.filter((s) => planReadable(snap, actor, s));
  const chosen = lead_run ?? (lead_model ? null : template?.run);
  const effective = lead_id && threadCh && readsLead && snap.members.get(lead_id)?.kind === "agent" ? leadRun(snap, threadCh, row) : null;
  const lead = {
    // Its parents (ADR 0025) the viewer may read, in order; `parent` is the first of them.
    goal, parent: parents[0] ?? null, parents, lead_thread: lead_thread_id,
    lead: lead_id ? snap.members.get(lead_id)?.handle ?? lead_id : null,
    // Whose own agent leads it (ADR 0027), by handle: only they and admins direct it.
    own_agent_of: snap.members.get(lead_id ?? "")?.own_agent_of ?? null,
    lead_template: lead_template ? { name: lead_template, title: template?.title ?? null, description: template?.description ?? null, missing: !template } : null,
    lead_run: {
      model: chosen?.model ?? lead_model ?? template?.model ?? null, effort: lead_run?.effort ?? lead_effort ?? chosen?.effort ?? template?.effort ?? null,
      effective: effective && { key: effective.key, workspace: effective.workspace, layer: effective.layer },
    },
    lead_channel: projectLeadChannel(snap, actor, lead_channel, lead_thread_channel),
    // The throttled feed: `feed_every:` as written, else the default; at most one digest per interval.
    feed_every: feed_every ?? FEED_EVERY,
    lead_problem,
    lead_state,
    // Where a lead on a cloud runner (ADR 0028) is, or that it waits for a slot there, and its session at the vendor.
    lead_runtime,
    lead_wake: readsLead && wake_at ? { at: wake_at, note: wake_note } : null,
  };
  // The live step of each task: the newest unfinished thread of its lineage, else its last one.
  const tasks = await ctx.sql<{ key: string; title: string; status: string; after: string[]; notes: string; removed: boolean; thread_id: string | null; thread_state: string | null; channel_id: string | null }[]>`
    select t.key, t.title, t.status, t.after, t.notes, t.removed, cur.id thread_id, cur.state thread_state, cur.channel_id
    from tasks t
    left join lateral (
      select th.id, th.state, th.channel_id from threads th where th.lineage_id = t.lineage_id
      order by (th.state in ('blocked','ready','claimed','waiting')) desc, th.created_at desc limit 1) cur on true
    where t.project_id = ${p.id} order by t.ordinal`;
  const next = p.paused ? "exhausted" : selectNextTask(tasks);
  const denied = projectStartProblem(snap, actor, p);
  // Every thread tagged with the project (ADR 0009) that the viewer can read, with its state, channel and claim.
  const { threads, truncated: threads_truncated } = await projectThreads(ctx.sql, snap, actor, p.id);
  // Whether the viewer may edit the project: its project.yaml under the path rules, as every write of it checks.
  // Whether the viewer may set or cancel its lead's timer (projects.wake): setLeadWake's rule, a lead and its thread in a
  // channel the viewer reads and may post in (talksToLead, which refuses an untrusted claim).
  const edit = canWriteDoc(snap, actor, `projects/${slug}/project.yaml`) && !(await sensitiveClaim(ctx, snap, actor));
  // The ownership and lifecycle verbs (ADR 0009), by their own rules: `mayTransfer`, `mayConclude`, reopen (the owner or
  // an admin, an instance only while its kind is live), kind (`setKind`: whoever holds it and may edit it; to make one,
  // a live plain project with a lead; to stop one, no instances by `kindKept`'s count, unreadable ones included), and
  // `instance`: whether the viewer may start one of this kind (`createProject`, `kindRestricted` included), and
  // `kind_apply`: whether they may give its live instances its settings again (`kindApply`).
  const kindRow = kind_of ? await storedProject(ctx.sql, kind_of) : null;
  const holds = mayTransfer(snap, actor, p.owner_id);
  // A kind some member may not read starts instances only where its path rules reach: the page says so, not "whoever".
  const kind_restricted = kind && kindRestricted(snap, slug);
  const decl = kind ? parsedOr(await (await workspace(ctx)).read(`projects/${slug}/project.yaml`)) : null;
  const lane = kind ? await instanceLane(ctx.sql, snap, slug, lead_channel, decl) : undefined;
  const can = {
    edit,
    wake: !!lead_id && !!lead_thread_id && !!threadCh && canIn(snap, actor, "read", threadCh) && talksToLead(snap, actor, threadCh) && directsLead(snap, actor.memberId, lead_id),
    transfer: holds && ownAgentPerson(snap, lead_id) === null,
    conclude: !concluded_at && mayConclude(snap, actor, slug, { owner_id: p.owner_id, lead_id, kind_of }),
    reopen: !!concluded_at && mayReopen(snap, actor, p) && (!kind_of || liveKind(kindRow)),
    kind: holds && edit && (kind ? (await kindInstances(ctx.sql, slug)) === 0 : !kind_of && !retired && !concluded_at && !!lead_id),
    instance: liveKind({ kind, concluded_at, retired }) && !!lane && mayTalkToLead(snap, actor, lane) && mayVouch(snap, actor) && !actor.untrusted && !kind_restricted,
    kind_apply: liveKind({ kind, concluded_at, retired }) && adminInOwnSession(snap, actor),
  };
  // The projects below this one: those naming it among their parents, whose leads report to this lead. Only those
  // the viewer may read, as for `parents`.
  const children = (await ctx.sql<{ slug: string; title: string; lead_id: string | null }[]>`
    select slug, title, lead_id from projects where repo = 'workspace' and ${slug} = any(parent_slugs) and not paused order by slug`)
    .filter((c) => planReadable(snap, actor, c.slug))
    .map((c) => ({ slug: c.slug, title: c.title, lead: c.lead_id ? snap.members.get(c.lead_id)?.handle ?? c.lead_id : null }));
  // A kind's instances (ADR 0009), by `kind_of`, retired ones left out: open first, then by last activity; the last
  // activity only to a reader of the instance's lead channel (I1). Counted among those the viewer may read.
  const instances = !kind ? [] : (await ctx.sql<{ slug: string; title: string; owner_id: string | null; concluded_at: Date | null; lead_channel_id: string | null; active_at: Date | null }[]>`
    select c.slug, c.title, c.owner_id, c.concluded_at, lt.channel_id lead_channel_id,
           (select max(m.created_at) from messages m where m.thread_id = c.lead_thread_id) active_at
    from projects c left join threads lt on lt.id = c.lead_thread_id
    where c.repo = 'workspace' and c.kind_of = ${slug} and not c.retired
    order by c.concluded_at is not null, active_at desc nulls last, c.slug`)
    .filter((c) => planReadable(snap, actor, c.slug))
    .map((c) => {
      const lc = c.lead_channel_id ? snap.channels.get(c.lead_channel_id) : undefined;
      return {
        slug: c.slug, title: c.title, owner: c.owner_id ? snap.members.get(c.owner_id)?.handle ?? null : null, concluded_at: c.concluded_at,
        active_at: lc && canIn(snap, actor, "read", lc) ? c.active_at : null,
      };
    });
  const instance_counts = { open: instances.filter((i) => !i.concluded_at).length, concluded: instances.filter((i) => i.concluded_at).length };
  return {
    ...p, owner: p.owner_id ? snap.members.get(p.owner_id)?.handle ?? null : null, ...lead,
    // `instance`: started from a kind, whose settings it keeps; `kind_of` names the kind only to a reader of it.
    kind, kind_restricted, instance: kind_of !== null, kind_of: kind_of && planReadable(snap, actor, kind_of) ? kind_of : null, concluded_at, retired,
    // What a kind's `instances:` block names, as written (its readers read the file): null without one.
    instance_settings: decl?.instances ?? null,
    children, instances, instance_counts, can, tasks: tasks.filter((t) => !t.removed).map(({ removed, ...task }) => task), threads, threads_truncated, next: typeof next === "string" ? next : { key: next.key, title: next.title }, start: { allowed: !denied, reason: denied?.message ?? null },
  };
}

/**
 * Where a project's lead thread belongs (ADR 0009): its `lead_channel:` as written (`declared`), else the
 * installation's `leads:`. `missing` when that does not resolve to an ordinary channel the reader may read, or names
 * another channel than the one its lead thread is in (`threadChannel`: moved, its old path reused); the thread stays
 * where it is. The path is the channel's current one only for a reader who may read it, else the text as written, so
 * a reader learns nothing of a channel they cannot read (as in `declaredLeadChannel`). When missing, `at` is where the
 * thread is (a move left undone), only for a reader who may read that channel.
 */
function projectLeadChannel(snap: Snapshot, actor: Actor, declared: string | null, threadChannel: string | null) {
  const text = declared ?? snap.installation.leads ?? null;
  if (text === null) return null;
  const found = leadChannel(snap, declared);
  const ch = found && can(snap, actor, "read", found) ? found : undefined;
  const missing = !ch || (threadChannel !== null && threadChannel !== ch.id);
  const now = missing && threadChannel ? snap.channels.get(threadChannel) : undefined;
  return { path: ch?.path ?? text, declared: declared !== null, missing, ...(now && can(snap, actor, "read", now) ? { at: now.path } : {}) };
}

/** The first `todo` task whose `after` tasks are all done. */
function selectNextTask<T extends { key: string; status: string; after: string[]; removed: boolean }>(all: T[]): T | "blocked" | "exhausted" {
  const done = new Set(all.filter((x) => x.status === "done").map((x) => x.key));
  const todo = all.filter((x) => x.status === "todo" && !x.removed);
  const next = todo.find((x) => x.after.every((k) => done.has(k)));
  if (next) return next;
  return todo.length || all.some((x) => x.status === "doing" && !x.removed) ? "blocked" : "exhausted";
}

export async function nextTask(t: Tx, projectId: string): Promise<{ id: string; key: string; title: string; notes: string } | "blocked" | "exhausted"> {
  const [p] = await t<{ paused: boolean }[]>`select paused from projects where id = ${projectId}`;
  if (p?.paused) return "exhausted";
  const all = await t<{ id: string; key: string; title: string; notes: string; status: string; after: string[]; removed: boolean }[]>`
    select id, key, title, notes, status, after, removed from tasks where project_id = ${projectId} order by ordinal for update`;
  return selectNextTask(all);
}

/** Create the thread for a task as a new lineage in the given channel. */
export async function startTask(ctx: Ctx, t: Tx, snap: Snapshot, projectId: string, task: { id: string; key: string; title: string; notes: string }, channelRef: string, author: { kind: "member" | "system"; id: string | null }, trust: "trusted" | "untrusted" = "trusted"): Promise<ThreadRow> {
  const chId = resolveChannelRef(snap, "", channelRef);
  const ch = chId ? snap.channels.get(chId) : undefined;
  if (!ch) throw invalid("project_channel", `project channel '${channelRef}' does not resolve`);
  const [p] = await t<{ slug: string; owner_id: string | null }[]>`select slug, owner_id from projects where id = ${projectId}`;
  const th = await createRoot(ctx, t, {
    channel: ch, snap, title: task.title, author, trust, ownerId: p?.owner_id ?? defaultOwner(snap),
    body: `${task.notes}\n\nProject \`${p?.slug}\`, task \`${task.key}\`. Plan: \`projects/${p?.slug}/tasks.yaml\` in the workspace repo.`.trim(),
  });
  await t`update lineages set project_id = ${projectId}, task_id = ${task.id} where root_id = ${th.id}`;
  await t`update threads set project_id = ${projectId}, task_id = ${task.id} where id = ${th.id}`;
  await t`insert into thread_projects (thread_id, project_id) select ${th.id}, id from projects where id = ${projectId} on conflict do nothing`;
  await t`update tasks set status = 'doing', thread_id = ${th.id}, lineage_id = ${th.id}, updated_at = now() where id = ${task.id}`;
  return th;
}

/** Start the next task: the owner or an admin, who must be allowed to post in the project's channel. */
export async function startProject(ctx: Ctx, actor: Actor, slug: string): Promise<{ thread: string | null; reason?: string }> {
  const snap = await active(ctx);
  if (actor.untrusted) throw forbidden("an untrusted claim cannot start projects");
  const [p] = await ctx.sql<{ id: string; owner_id: string | null; channel_path: string | null }[]>`select id, owner_id, channel_path from projects where repo = 'workspace' and slug = ${slug}`;
  if (!p || !planReadable(snap, actor, slug)) throw notFound("project");
  const denied = projectStartProblem(snap, actor, p);
  if (denied) throw denied;
  const out = await tx(ctx.sql, async (t) => {
    await stillActs(ctx, t, actor);
    const next = await nextTask(t, p.id);
    if (typeof next === "string") return { thread: null, reason: next };
    const th = await startTask(ctx, t, snap, p.id, next, p.channel_path!, { kind: "member", id: actor.memberId });
    return { thread: th.id };
  });
  ctx.wake("ready");
  return out;
}

/**
 * A new project (ADR 0009): write `projects/<slug>/project.yaml` with its goal and lead, through the same write
 * path as any plan edit, so the path rules decide who may (edit on that file) and the plan checks apply. Its
 * lead thread is made when the commit is projected, in `lead_channel` when given (else the installation's `leads:`).
 * Its owner is the server's (I-2): the creator, a person or an agent, unless `owner` names an enabled member they may
 * name. With `kind`, an instance of that live kind (I-5): its lead, template, lead channel and run settings, the kind as
 * parent, fixed for good; a kind in `own_agents:` is led by the creator's own agent instead (ADR 0027). The slug is chosen, the row made and the file written in one turn of the writer queue: a
 * slug any row holds (live, concluded or retired) is taken.
 */
export async function createProject(ctx: Ctx, actor: Actor, input: { slug?: string | null; title?: string | null; goal: string; lead?: string | null; template?: string | null; owner?: string | null; parent?: string | string[] | null; lead_channel?: string | null; kind?: string | null }) {
  // One prompt, a channel and an agent: the goal is all a project needs; its title is the goal's
  // first line and its short name the title's, unless given. Without a lead it has no lead thread; without a template
  // its lead starts from `default` (built in unless the configuration has one).
  if (!input.goal?.trim()) throw invalid("missing_field", "a project needs a goal", { missing: ["goal"] });
  const title = input.title?.trim() || titleFromGoal(input.goal);
  if (input.slug && !PROJECT_SLUG.test(input.slug)) throw invalid("bad_slug", "a project slug is lower-case letters, digits and dashes");
  const kind = input.kind?.trim() || null;
  const parent = parentInput(input.parent);
  if (kind && (input.lead || input.template || parent || input.lead_channel || input.owner)) {
    throw invalid("kind_sets_lead", "an instance takes its lead, template, lead channel and parent from its kind, and its creator owns it: give only the goal (and a title or slug)", {
      ui: "A project started from a kind takes its lead and settings from the kind: give only the request.",
    });
  }
  const snap = await activeFor(ctx, actor);
  if (kind && (!PROJECT_SLUG.test(kind) || !planReadable(snap, actor, kind))) throw notFound("kind");
  const repo = await workspace(ctx);
  // A kind led by people's own agents (ADR 0027): the creator's, made now if they have none, once nothing else refuses.
  let own: string | null = null;
  if (kind && ownAgentKind(snap, kind)) {
    const lane = await instanceStart(ctx, repo, snap, actor, kind).catch((e) => { throw e instanceof PlanRefusal ? invalid("plan_invalid", e.message, { reason: e.reason, ui: e.ui }) : e; });
    const agent = await ensureOwnAgent(ctx, actor, lane);
    own = agent.handle;
    await hostByPolicy(ctx, agent.id);
  }
  const at = (slug: string) => `projects/${slug}/project.yaml`;
  let slug = "";
  try {
    await repo.exclusive(async () => {
      // An instance's settings, from its kind's file as it is now (its row says whether it still starts instances).
      let fromKindDecl: Partial<ProjectDecl> = {};
      if (kind) {
        const k = await storedProject(ctx.sql, kind);
        const text = await repo.read(at(kind));
        if (!k) throw notFound("kind");
        if (!liveKind(k) || text === null) throw conflict("not_a_kind", `project ${kind} is not a live kind (a kind, not concluded, not retired): it starts no instances`, { ui: "This project does not start instances." });
        fromKindDecl = { ...fromKind(kind, parseProject(text)), ...(own ? { lead: own } : {}) };
      }
      const taken = async (s: string) => !!(await storedProject(ctx.sql, s)) || (await repo.read(at(s))) !== null;
      if (input.slug) {
        // A slug the creator may not write is not theirs to learn about: refused as the write would be, first.
        mayWrite(snap, actor, at(input.slug), await sensitiveClaim(ctx, snap, actor));
        if (await taken(input.slug)) {
          throw conflict("project_exists", `project ${input.slug} already exists (a retired or concluded one too: its slug stays taken)`, {
            try: `mue project ${input.slug}`, hint: "Choose another short name, or bring that project back: mue doc-restore it if it is retired, mue project-reopen it if it is concluded.",
          });
        }
        slug = input.slug;
      } else {
        // A derived short name takes the first free one: improve-security, improve-security-2, …
        const base = slugFromTitle(title);
        for (let n = 1; n <= 50 && !slug; n++) {
          const candidate = n === 1 ? base : `${base.slice(0, 37)}-${n}`;
          if (!(await taken(candidate))) slug = candidate;
        }
        if (!slug) throw conflict("slug_taken", `the short names for “${title}” are all taken: give one (a slug)`, { ui: "Every short name for this title is taken: choose one." });
      }
      const ownerId = input.owner?.trim() ? await ownerTarget(ctx.sql, snap, actor, input.owner, slug) : actor.memberId;
      const lead = input.lead?.trim().replace(/^@/, "");
      const decl: ProjectDecl = {
        title, goal: `${input.goal.trim()}\n`, ...(lead ? { lead } : {}),
        ...(input.template ? { lead_template: input.template } : {}), ...(parent ? { parent } : {}),
        ...(input.lead_channel?.trim() ? { lead_channel: input.lead_channel.trim() } : {}),
        ...fromKindDecl,
      };
      mayWrite(snap, actor, at(slug), await sensitiveClaim(ctx, snap, actor));
      try {
        const c = await repo.writeNow({ [at(slug)]: toYaml(decl) }, authorOf(snap, actor), `New project ${slug}`, null, planHooks(ctx, repo, actor, { create: { slug, ownerId, kindOf: kind } }));
        await logContent(ctx, actor, at(slug), c.rev);
      } catch (e) {
        // Committed, but its projection failed (O3-4): the project exists and appears once the workspace catches up.
        if ((await repo.read(at(slug))) !== null) {
          throw new Problem(503, "project_pending", `project ${slug} was created; it appears once the workspace catches up`, { slug, try: `mue project ${slug}` });
        }
        throw e;
      }
    });
  } catch (e) {
    throw forEditor(e, { forbidden: "You may not create a project under this short name. Choose another, or ask an administrator for access.", not_found: "You may not create a project under this short name. Choose another." });
  }
  return getProject(ctx, actor, slug);
}

/**
 * Whom an actor names as a project's owner (`project-new --owner`, `project-transfer`), by handle, as a member ID; or
 * refused: a member (`owner_not_member`), enabled (`owner_suspended`), whom the actor may name (`ownerAssignment`:
 * themselves or above them, an admin anyone) and who can read the project (`owner_cannot_read`).
 */
async function ownerTarget(q: Sql | Tx, snap: Snapshot, actor: Actor, handle: string, slug: string): Promise<string> {
  const h = handle.trim().replace(/^@/, "");
  const id = snap.byHandle.get(h);
  if (!id) throw invalid("owner_not_member", `owner '${h}' is not a member`, { ui: `@${h} is not a member: choose another owner.` });
  await enabledOwner(q, snap, id);
  const r = ownerAssignment(snap, actor, h);
  if (r) throw new Problem(403, r.code, r.text, { ui: r.ui });
  if (!planReadable(snap, { memberId: id, sessionKind: "system" }, slug)) {
    throw conflict("owner_cannot_read", `@${h} cannot read project ${slug}, so they cannot own it`, { ui: `@${h} cannot read this project, so they cannot own it.` });
  }
  return id;
}

/** A project's title from its goal: the first line with text, without Markdown marks, at most 60 characters. */
export function titleFromGoal(goal: string): string {
  const line = goal.split("\n").map((l) => l.replace(/^[\s#>*\-+\d.)]+/, "").replace(/[*_`[\]]/g, "").trim()).find(Boolean) ?? "Project";
  if (line.length <= 60) return line.replace(/[.:;,]$/, "");
  const cut = line.slice(0, 60);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 30 ? cut.lastIndexOf(" ") : 60).trimEnd()}…`;
}

/** A short name from a title: lower-case words joined by dashes, whole words up to 40 characters, never empty. */
export function slugFromTitle(title: string): string {
  const all = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/['’]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const cut = all.length <= 40 ? all : all.slice(0, all.lastIndexOf("-", 40) > 0 ? all.lastIndexOf("-", 40) : 40);
  return cut.replace(/-+$/, "") || "project";
}

/** A problem as the project editor shows it: the same one, with a wording by role that names no file. */
const forEditor = (e: unknown, ui: Partial<Record<string, string>>): unknown => {
  if (!(e instanceof Problem) || e.extra["ui"] || !ui[e.code]) return e;
  return new Problem(e.status, e.code, e.message, { ...e.extra, ui: ui[e.code]! });
};
const EDITOR_UI = {
  forbidden: "You may not edit this project. Ask an administrator for edit access.",
  not_found: "This project does not exist, or you cannot read it.",
  stale_base: "Someone changed this project since you opened it. Reload it to see their change, then make yours again.",
  plan_invalid: "This project's settings are not valid as they are. An administrator can repair them.",
};

/**
 * The `project.yaml` keys `mue project-edit` and the Edit project form set; others are kept as written. Not the owner:
 * the server holds it, and `project-transfer` moves it (ADR 0009, I-1).
 */
export const EDIT_KEYS = ["title", "goal", "lead", "lead_template", "lead_channel", "parent", "lead_prompt", "lead_model", "lead_effort", "lead_run", "feed_every"] as const;
/** Each key as text, but `lead_run`, a map (`LeadRunSpec`), and `parent`, one slug or a list. */
export type ProjectEdit = Partial<Record<Exclude<(typeof EDIT_KEYS)[number], "lead_run" | "parent">, string | null>> & { lead_run?: unknown; parent?: string | string[] | null };

/**
 * A `parent` as the API takes it (ADR 0025): one slug or a list, each non-blank text, written as one slug when there is
 * one and as a list when there are several; null (or an empty list) when there is none.
 */
export function parentInput(v: unknown): string | string[] | null {
  if (v === null || v === undefined) return null;
  const list = typeof v === "string" ? [v] : Array.isArray(v) ? v : null;
  if (!list || list.some((x) => typeof x !== "string" || !x.trim())) {
    throw invalid("bad_field", "parent is a project slug or a list of them", { invalid: [{ path: "parent", message: `got ${JSON.stringify(v)}` }], ui: "Choose parent projects by their short names." });
  }
  const clean = list.map((x: string) => x.trim());
  return clean.length === 0 ? null : clean.length === 1 ? clean[0]! : clean;
}

/**
 * Edit a project (`PATCH /v1/projects/:slug`): each key given is set (text) or removed (null); an absent key is
 * unchanged. The file keeps its comments and the keys this does not know (`channel`, others). It is written whole,
 * through the same plan write and checks as any edit of `project.yaml`, based on the revision the editor read
 * (`base_rev`; without one, the revision read here): a file changed since is a 409, never merged (it is vouched).
 */
export async function editProject(ctx: Ctx, actor: Actor, slug: string, input: { set: ProjectEdit; base_rev?: string | null; kind?: boolean }) {
  const path = `projects/${slug}/project.yaml`;
  const keys = Object.keys(input.set) as (keyof ProjectEdit)[];
  if ("owner" in input.set) throw ownerNotEditable(slug);
  // Whether it is a kind is the row's (I-5): set alone, never with a file change.
  if (input.kind !== undefined) {
    if (keys.length) throw invalid("kind_alone", "kind is set on its own: make the file change in another edit", { ui: "Make a project a kind on its own, not with other changes." });
    try {
      await setKind(ctx, actor, slug, input.kind);
      return await getProject(ctx, actor, slug);
    } catch (e) {
      throw forEditor(e, EDITOR_UI);
    }
  }
  if (!keys.length) throw invalid("missing_field", "nothing to change: give at least one field", { missing: [...EDIT_KEYS] });
  for (const k of keys) {
    if (!(EDIT_KEYS as readonly string[]).includes(k)) throw invalid("bad_field", `${k} is not a project field`, { invalid: [{ path: k, message: `one of ${EDIT_KEYS.join(", ")}` }] });
    if (k === "parent") continue;
    const v = input.set[k];
    if (k === "lead_run") {
      try {
        if (v !== null) readLeadRun(v, k);
      } catch (e) {
        throw invalid("bad_field", (e as Error).message, { invalid: [{ path: k, message: `got ${JSON.stringify(v)}` }], ui: `The lead's run is not valid: ${(e as Error).message}` });
      }
      continue;
    }
    if (v === null && (k === "title" || k === "goal")) throw invalid("bad_field", `a project keeps its ${k}`, { invalid: [{ path: k, message: "cannot be removed" }], ui: `A project needs a ${k}.` });
    if (v !== null && (typeof v !== "string" || !v.trim())) throw invalid("bad_field", `${k}, when given, is non-blank text (null removes it)`, { invalid: [{ path: k, message: `got ${JSON.stringify(v)}` }], ui: `The ${k.replace(/_/g, " ")} cannot be blank.` });
  }
  try {
    const repo = await workspace(ctx);
    const snap = await active(ctx);
    if (!planReadable(snap, actor, slug)) throw notFound("project");
    const sha = await repo.head();
    const text = await repo.read(path, sha);
    if (text === null) throw notFound("project");
    const doc = parseDocument(text);
    if (doc.errors.length || !doc.contents || typeof doc.toJS() !== "object" || Array.isArray(doc.toJS())) throw invalid("plan_invalid", `${path} is not a map: fix it as a document first`, { try: `mue doc ${path}` });
    for (const k of keys) {
      const v = k === "parent" ? parentInput(input.set.parent) : input.set[k] as string | null;
      if (v === null) doc.delete(k);
      else if (k === "lead_run") doc.set(k, doc.createNode(v, { flow: true }));
      else if (typeof v !== "string") doc.set(k, doc.createNode(v));
      else {
        const clean = k === "goal" || k === "lead_prompt" ? `${v.trim()}\n` : (k === "lead" ? v.trim().replace(/^@/, "") : v.trim());
        doc.set(k, clean);
      }
    }
    // A legacy `owner:` line is inert (I-1): an edit that rewrites the file drops it.
    doc.delete("owner");
    const rev = await repo.revOf(sha);
    const base = input.base_rev ?? (rev === null ? "HEAD" : `r${rev}`);
    await writeDoc(ctx, actor, { path, text: doc.toString(), base_rev: base, message: `Edit project ${slug}` });
    return await getProject(ctx, actor, slug);
  } catch (e) {
    throw forEditor(e, EDITOR_UI);
  }
}

const ownerNotEditable = (slug: string) => invalid("owner_in_file", "the owner is not a project field: the server holds it; move it with project-transfer", {
  try: `mue project-transfer ${slug} --to <handle>`, ui: "The owner is not edited here: use Transfer owner.",
});

/** Whether an actor may transfer a project (I-3): from their own session, and they hold it (`holdsProject`). */
export const mayTransfer = (snap: Snapshot, actor: Actor, ownerId: string | null) => ownSession(actor) && holdsProject(snap, actor, ownerId);

/**
 * Whether an actor may conclude a project (I-4), in this order: never an untrusted session or a worker claim; a lead
 * session only as the instance's own lead from an admitted wake of this instance (its lead is fixed by its kind), never
 * by falling through to its agent's ownership or role; otherwise the owner or an admin.
 */
export function mayConclude(snap: Snapshot, actor: Actor, slug: string, row: Pick<StoredProject, "owner_id" | "lead_id" | "kind_of">): boolean {
  if (actor.untrusted || actor.sessionKind === "claim") return false;
  if (actor.leadSession) return !!row.kind_of && !!actor.claimChannel && actor.leadProject === slug && row.lead_id === actor.memberId;
  return ownSession(actor) && (row.owner_id === actor.memberId || adminActor(snap, actor));
}

/** A kind's own `departments:` (ADR 0025), read from its project.yaml at HEAD when a follow is asked; never copied. */
async function departmentsOf(ctx: Ctx, kind: string): Promise<string[]> {
  return parsedOr(await (await workspace(ctx)).read(`projects/${kind}/project.yaml`))?.departments ?? [];
}

/**
 * What an instance follows (its parents other than its kind) and what its kind offers, as the viewer may read them:
 * only live projects that are not kinds, those a follow accepts. A project that is no instance follows nothing.
 */
async function followsOf(ctx: Ctx, snap: Snapshot, actor: Actor, slug: string, row: StoredProject) {
  const reads = (s: string) => planReadable(snap, actor, s);
  const listed = row.kind_of ? await departmentsOf(ctx, row.kind_of) : [];
  const live = new Set((await ctx.sql<{ slug: string }[]>`
    select slug from projects where repo = 'workspace' and slug = any(${listed}) and not paused and not kind`).map((r) => r.slug));
  // A follow writes the instance's project.yaml, so it takes the right to edit it as well.
  const may = !!row.kind_of && !row.retired && mayConclude(snap, actor, slug, row)
    && canWriteDoc(snap, actor, `projects/${slug}/project.yaml`) && !(await sensitiveClaim(ctx, snap, actor));
  return {
    slug, kind_of: row.kind_of && reads(row.kind_of) ? row.kind_of : null,
    follows: row.kind_of ? row.parent_slugs.filter((p) => p !== row.kind_of && reads(p)) : [], offered: listed.filter((d) => live.has(d) && reads(d)),
    can: { follow: may && !row.concluded_at, unfollow: may },
  };
}

/** `GET /v1/projects/:slug/follows`, `mue follows`: whoever may read the instance. */
export async function projectFollows(ctx: Ctx, actor: Actor, slug: string) {
  const snap = await active(ctx);
  if (!PROJECT_SLUG.test(slug) || !planReadable(snap, actor, slug)) throw notFound("project");
  const row = await storedProject(ctx.sql, slug);
  if (!row) throw notFound("project");
  return followsOf(ctx, snap, actor, slug, row);
}

/**
 * An instance follows a department, or stops (ADR 0025): `mue follow|unfollow <instance> <department>`. The same people
 * as conclude it (`mayConclude`): its own lead from an admitted wake of it, else its owner or an admin from their own
 * session, who may also edit its project.yaml. Only an instance; only a department its kind lists, with neither of them
 * concluded (a follow); never its kind. The change is a write of its project.yaml's `parent:` through `editProject`, so
 * every parent check holds, based on the revision read here, and its sync posts the event (`emitFollows`).
 */
export async function followDepartment(ctx: Ctx, actor: Actor, slug: string, department: string, follow: boolean) {
  const snap = await active(ctx);
  if (!PROJECT_SLUG.test(slug) || !planReadable(snap, actor, slug)) throw notFound("project");
  const row = await storedProject(ctx.sql, slug);
  if (!row) throw notFound("project");
  if (!mayConclude(snap, actor, slug, row)) {
    throw forbidden(actor.leadSession
      ? `a lead changes what an instance follows only for an instance it leads, from a wake of that instance: ${slug} is not one`
      : `only project ${slug}'s owner or an admin changes what it follows (its own lead may too, from a wake of it)`);
  }
  if (!row.kind_of) throw conflict("not_an_instance", `project ${slug} is not an instance of a kind: only an instance follows departments`, { ui: "Only a project started from a kind follows departments." });
  if (department === row.kind_of) {
    throw conflict("follow_kind", `${department} is the kind ${slug} was started from: it stays among its parents, never followed or unfollowed`, { ui: "A project always keeps the kind it was started from." });
  }
  // A follow takes only what the kind offers now, between live projects; an unfollow drops any department it follows.
  if (follow) {
    if (row.concluded_at) throw conflict("project_concluded", `project ${slug} is concluded: it follows nothing new`, { ui: "This project is concluded, so it follows no more departments." });
    const offered = PROJECT_SLUG.test(department) && (await departmentsOf(ctx, row.kind_of)).includes(department) && planReadable(snap, actor, department);
    const dept = offered ? await storedProject(ctx.sql, department) : null;
    if (!dept || dept.retired) {
      throw conflict("department_not_offered", `${department} is not a department ${slug}'s kind offers: mue follows ${slug} lists them`, { ui: "This project's kind does not offer that department." });
    }
    if (dept.concluded_at) throw conflict("project_concluded", `project ${department} is concluded: it takes no new followers`, { ui: "That department is concluded, so it takes no new followers." });
  }
  const repo = await workspace(ctx);
  const sha = await repo.head();
  const text = await repo.read(`projects/${slug}/project.yaml`, sha);
  const decl = text === null ? null : parsedOr(text);
  if (!decl) throw notFound("project");
  const was = parentsOf(decl.parent);
  const parents = follow ? (was.includes(department) ? was : [...was, department]) : was.filter((p) => p !== department);
  if (parents.length !== was.length) {
    const rev = await repo.revOf(sha);
    await editProject(ctx, actor, slug, { set: { parent: parents }, base_rev: rev === null ? "HEAD" : `r${rev}` });
  }
  return followsOf(ctx, snap, actor, slug, (await storedProject(ctx.sql, slug))!);
}

/** Reopen (I-4): the owner or an admin, from their own session. */
const mayReopen = (snap: Snapshot, actor: Actor, row: Pick<StoredProject, "owner_id">) => ownSession(actor) && (row.owner_id === actor.memberId || adminActor(snap, actor));

/**
 * Hand a project to another owner (ADR 0009, I-3): `mue project-transfer`, `POST /v1/projects/:slug/transfer`. Its
 * stored owner, someone above them or an admin, from their own session, to an enabled member they may name who can read
 * it. Live, concluded and retired projects alike. One transaction, ordered with configuration changes: the owner, the
 * lead thread's lineage owner, the follow and `project.transferred`.
 */
export async function transferProject(ctx: Ctx, actor: Actor, slug: string, input: { to: string }) {
  if (!input.to?.trim()) throw invalid("missing_field", "name the new owner (to)", { missing: ["to"] });
  if (!PROJECT_SLUG.test(slug) || !planReadable(await active(ctx), actor, slug)) throw notFound("project");
  if (!ownSession(actor)) throw forbidden("a project's owner is moved from a member's own session, never by a claim, a lead or a chat message");
  await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    const row = await storedProject(t, slug, "update");
    if (!row || !planReadable(snap, actor, slug)) throw notFound("project");
    if (!holdsProject(snap, actor, row.owner_id)) {
      throw new Problem(403, "owner_not_yours", `only project ${slug}'s owner, someone above them in People or an admin transfers it`, { ui: "Only this project's owner, someone above them or an administrator can transfer it." });
    }
    const to = await ownerTarget(t, snap, actor, input.to, slug);
    const person = ownAgentPerson(snap, row.lead_id);
    if (person !== null && person !== to) {
      const whose = `@${snap.members.get(person)!.handle}`;
      throw conflict("lead_own_agent", `project ${slug} is led by ${whose}'s own agent, on ${whose}'s machine: it does not move to someone else`, {
        hint: "Conclude it; the new person starts their own.", ui: `${whose}'s own agent leads this, on their machine, so it cannot be handed to someone else. Conclude it, and they start their own.`,
      });
    }
    await handProject(t, snap, row, to);
    await emit(t, { kind: "project.transferred", actor_id: actor.memberId, payload: { project_id: row.id, from: row.owner_id, to } });
  });
  return getProject(ctx, actor, slug);
}

/**
 * Conclude a project (ADR 0009, I-4): `mue project-conclude`, `POST /v1/projects/:slug/conclude`. It is kept: its lead
 * thread and tagged threads stay readable; it leaves the active lists, its lead wakes no more and it takes no new tags.
 * `mayConclude` decides who. One transaction, while the actor's wake is still admitted: the summary in the lead thread
 * (only from someone who may talk there; without a lead thread it is stored on the event), the conclusion, the end of
 * its lead's wakes.
 */
export async function concludeProject(ctx: Ctx, actor: Actor, slug: string, input: { summary?: string | null; ownerOnly?: boolean }) {
  if (!PROJECT_SLUG.test(slug) || !planReadable(await active(ctx), actor, slug)) throw notFound("project");
  if (actor.untrusted || actor.sessionKind === "claim" || actor.sessionKind === "connector") throw forbidden("a claim or a chat message does not conclude a project: its owner, an admin or an instance's own lead does");
  const summary = input.summary?.trim() ? (await scrubForClaim(ctx, actor.claimId, input.summary)).trim() : null;
  let posted = false;
  await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true, admissionOf(actor));
    const row = await storedProject(t, slug, "update");
    if (!row || !planReadable(snap, actor, slug)) throw notFound("project");
    if (!mayConclude(snap, actor, slug, row)) {
      throw forbidden(actor.leadSession
        ? `a lead concludes only an instance it leads, from a wake of that instance: ${slug} is not one`
        : `only project ${slug}'s owner or an admin concludes it (an instance's own lead may too)`);
    }
    // Someone's own instance (`/mue new`, ADR 0026): judged on the locked row, so an admin's never ends one just handed on.
    if (input.ownerOnly && row.owner_id !== actor.memberId) throw forbidden(`project ${slug} is not yours`);
    if (row.concluded_at) throw conflict("already_concluded", `project ${slug} was concluded on ${row.concluded_at.toISOString()}`);
    const [lt] = row.lead_thread_id ? await t<{ id: string; channel_id: string }[]>`select id, channel_id from threads where id = ${row.lead_thread_id}` : [];
    const ch = lt ? snap.channels.get(lt.channel_id) : undefined;
    if (lt && ch && mayTalkToLead(snap, actor, ch) && directsLead(snap, actor.memberId, row.lead_id, actor.via)) {
      await replyIn(t, snap, actor, lt.id, summary ? `**Concluded.** ${summary}` : "**Concluded.**");
      posted = true;
    } else if (lt && summary) {
      throw new Problem(403, "summary_not_allowed", "you may not post in this project's lead thread: conclude it without a summary", { ui: "You may not post where this project's lead talks: conclude it without a summary." });
    }
    await t`update projects set concluded_at = now() where id = ${row.id}`;
    await endLeadWakes(t, "workspace", slug, null);
    await emit(t, { kind: "project.concluded", actor_id: actor.memberId, payload: { project_id: row.id, ...(!lt && summary ? { summary } : {}) } });
  });
  if (posted) ctx.wake("message");
  ctx.wake("ready");
  return getProject(ctx, actor, slug);
}

/**
 * Reopen a concluded project (I-4): `mue project-reopen`, `POST /v1/projects/:slug/reopen`. Its owner or an admin, from
 * their own session; an instance only while its kind is live. A retired project stays paused (`paused` follows).
 */
export async function reopenProject(ctx: Ctx, actor: Actor, slug: string) {
  if (!PROJECT_SLUG.test(slug) || !planReadable(await active(ctx), actor, slug)) throw notFound("project");
  if (!ownSession(actor)) throw forbidden("a project is reopened from a member's own session, never by a claim, a lead or a chat message");
  await tx(ctx.sql, async (t) => {
    const snap = await active(ctx, t, true);
    const row = await storedProject(t, slug, "update");
    if (!row || !planReadable(snap, actor, slug)) throw notFound("project");
    if (!mayReopen(snap, actor, row)) throw forbidden(`only project ${slug}'s owner or an admin reopens it`);
    if (!row.concluded_at) throw conflict("not_concluded", `project ${slug} is not concluded`);
    if (row.kind_of && !liveKind(await storedProject(t, row.kind_of, "share"))) {
      throw conflict("kind_concluded", `project ${slug} was started from ${planReadable(snap, actor, row.kind_of) ? row.kind_of : "a kind"}, which no longer starts instances: it stays concluded`, { ui: "What started this project no longer runs, so it stays concluded." });
    }
    await t`update projects set concluded_at = null where id = ${row.id}`;
    await emit(t, { kind: "project.reopened", actor_id: actor.memberId, payload: { project_id: row.id } });
  });
  ctx.wake("ready");
  return getProject(ctx, actor, slug);
}

/** A refusal worded as a project edit's (`plan_invalid`, with its reason and the editor's wording). */
const planProblem = (path: string, e: PlanRefusal) => invalid("plan_invalid", `${path}: ${e.message}`, { reason: e.reason, ui: e.ui });

/**
 * Make a project a kind, or stop it being one (I-5): `mue project-edit --kind|--no-kind`, `PATCH {kind}`. The row's, never
 * the file's. Its stored owner, someone above them or an admin, from their own session, who may write its project.yaml.
 * Making it one opens its lead to everyone who may post in its lead channel, so it is checked as assigning that lead;
 * a kind with instances stays one. In the writer queue, so no file write's check or sync interleaves.
 */
async function setKind(ctx: Ctx, actor: Actor, slug: string, on: boolean): Promise<void> {
  const path = `projects/${slug}/project.yaml`;
  if (!PROJECT_SLUG.test(slug) || !planReadable(await active(ctx), actor, slug)) throw notFound("project");
  if (!ownSession(actor)) throw forbidden("a project becomes a kind from a member's own session, never by a claim, a lead or a chat message");
  const repo = await workspace(ctx);
  await repo.exclusive(async () => {
    const snap = await activeFor(ctx, actor);
    const row = await storedProject(ctx.sql, slug);
    if (!row || !planReadable(snap, actor, slug)) throw notFound("project");
    if (!canWriteDoc(snap, actor, path) || (await sensitiveClaim(ctx, snap, actor))) throw forbidden(`you may not edit ${path}`);
    if (!holdsProject(snap, actor, row.owner_id)) throw new Problem(403, "owner_not_yours", `only project ${slug}'s owner, someone above them in People or an admin makes it a kind or not`, { ui: "Only this project's owner, someone above them or an administrator can change this." });
    if (on) {
      if (row.kind_of) throw conflict("kind_instance", `project ${slug} was started from a kind: it cannot be one`, { ui: "A project started from a kind cannot be a kind." });
      if (row.retired) throw conflict("project_retired", `project ${slug} is retired`);
      if (row.concluded_at) throw conflict("project_concluded", `project ${slug} is concluded`);
      const decl = parsedOr(await repo.read(path));
      if (!row.lead_id || !decl?.lead) throw planProblem(path, new PlanRefusal(`project ${slug} has no lead: a kind's instances run with its lead`, "kind_needs_lead", "A kind needs a lead: its instances run with it. Choose a lead first."));
      // The checks a write of its file assigning this lead makes, and the lead assignment itself (I2).
      const missing = (template: string) => new PlanRefusal(`lead template '${template}' does not exist`, "template_missing", "This project's lead template does not exist: choose another first.");
      const refusal = leadSettingsProblem(snap, actor, decl, row.owner_id, true, missing) ?? instancesProblem(snap, actor, decl, row.owner_id, null);
      if (refusal) throw planProblem(path, refusal);
    }
    await tx(ctx.sql, async (t) => {
      await active(ctx, t, true);
      const locked = (await storedProject(t, slug, "update"))!;
      if (locked.kind === on) return;
      if (!on) {
        try {
          await kindKept(t, slug, "it stays a kind");
        } catch (e) {
          throw e instanceof PlanRefusal ? planProblem(path, e) : e;
        }
      }
      await t`update projects set kind = ${on} where id = ${locked.id}`;
      await emit(t, { kind: "project.kind", actor_id: actor.memberId, payload: { project_id: locked.id, kind: on } });
    });
  });
}

/** One live instance in a `kind-apply` preview: what changes in its file, where its lead thread goes, or why it stays. */
interface ApplyRow {
  slug: string; title: string; owner: string | null;
  outcome: "change" | "same" | "blocked" | "applied" | "failed";
  changes: { field: KindKey; from: unknown; to: unknown }[];
  /** Its lead thread's channel before and after, when the change moves it. */
  moves: { from: string; to: string } | null;
  /** Why it is blocked or failed; or, on one that changes, what the admin should know. */
  note: string | null;
}

/**
 * Give a kind's live instances the kind's settings again (`mue kind-apply`): the one exception to "an instance's inherited
 * settings are fixed at creation" (ADR 0009, I-5). Installation admins only, from their own session, for the fields they
 * name (the run's three keys as one); everything else in each file stays. Without `plan` it changes nothing and
 * answers a preview with its `plan`, a digest of every change in it; with that `plan` it applies exactly those changes, or is refused (`plan_stale`) when
 * they are no longer what it would do. Live: not concluded, not retired. Each instance is its own commit in its own turn
 * of the writer queue, checked as any write of its project.yaml: one refused is left as it is, and the others go on.
 */
export async function kindApply(ctx: Ctx, actor: Actor, slug: string, input: { fields: unknown; instance?: unknown; plan?: unknown }) {
  const snap0 = await activeFor(ctx, actor);
  if (!adminInOwnSession(snap0, actor)) throw refuse(snap0, actor, "only an installation admin, from their own session, gives a kind's live instances its settings again");
  if (!PROJECT_SLUG.test(slug)) throw notFound("project");
  const named = input.fields as KindKey[];
  if (!Array.isArray(named) || !named.length) throw invalid("missing_field", `name the fields to apply: ${KIND_KEYS.join(", ")}`, { missing: ["fields"], ui: "Choose what to apply." });
  const odd = named.find((k, i) => !KIND_KEYS.includes(k) || named.indexOf(k) !== i);
  if (odd !== undefined) throw invalid("bad_field", `'${String(odd)}' is not a field to apply, or is named twice: name each once, of ${KIND_KEYS.join(", ")}`, { invalid: [{ path: "fields", message: `got ${JSON.stringify(odd)}` }] });
  for (const k of ["instance", "plan"] as const) {
    if (input[k] !== undefined && (typeof input[k] !== "string" || !input[k].trim())) throw invalid("bad_field", `${k}, when given, is non-blank text`, { invalid: [{ path: k, message: `got ${JSON.stringify(input[k])}` }] });
  }
  // The model, the effort and the whole run go together, as in `instanceFields`: the preview and its plan are of them all.
  const fields = withWholeRun(named);
  const only = input.instance as string | undefined, plan = input.plan as string | undefined;
  const repo = await workspace(ctx);
  const path = (s: string) => `projects/${s}/project.yaml`;

  /** The kind's settings for its instances now, once it is live and its file vouched (as for a new instance). */
  const settings = async (snap: Snapshot): Promise<InstanceBlock> => {
    const kind = await storedProject(ctx.sql, slug);
    if (!kind) throw notFound("project");
    try {
      await kindStarts(ctx, repo, snap, actor, kind, slug, "not_a_kind");
    } catch (e) {
      throw e instanceof PlanRefusal ? conflict(e.reason, e.message, { ui: e.ui }) : e;
    }
    return instanceFields(parseProject((await repo.read(path(slug)))!));
  };

  /** One instance's change, judged by the write's own check; `text` is its file with the fields applied. */
  const rowOf = async (snap: Snapshot, from: InstanceBlock, p: { slug: string; title: string; owner_id: string | null; channel_id: string | null }): Promise<ApplyRow & { text?: string }> => {
    const row: ApplyRow = { slug: p.slug, title: p.title, owner: p.owner_id ? snap.members.get(p.owner_id)?.handle ?? null : null, outcome: "same", changes: [], moves: null, note: null };
    const before = await repo.read(path(p.slug));
    const was = parsedOr(before);
    if (before === null || !was) return { ...row, outcome: "blocked", note: "its project.yaml cannot be read as a project: fix it as a document first" };
    const doc = parseDocument(before);
    for (const k of fields) {
      if (from[k] === undefined) doc.delete(k);
      else doc.set(k, k === "lead_run" ? doc.createNode(from[k], { flow: true }) : from[k]);
    }
    const text = doc.toString();
    const next = parseProject(text);
    const changed = changedFields(projectRow(snap, was), projectRow(snap, next));
    row.changes = fields.filter((k) => changed.includes(rowField(k))).map((k) => ({ field: k, from: was[k] ?? null, to: next[k] ?? null }));
    const here = p.channel_id ? snap.channels.get(p.channel_id) : undefined;
    const there = fields.includes("lead_channel") ? leadChannel(snap, next.lead_channel) : here;
    if (!row.changes.length) {
      // Its file already says so, but its thread did not follow: only a change of the text moves it (syncProject).
      return !here || !there || here.id === there.id ? row
        : { ...row, outcome: "blocked", note: `its lead_channel already leads to ${there.path}, but its lead thread is in ${here.path}: apply ${here.path} first, then ${there.path}` };
    }
    if (here && there && here.id !== there.id) row.moves = { from: here.path, to: there.path };
    const lead = projectRow(snap, was).lead_id;
    try {
      if (row.changes.some((c) => c.field === "lead") && ownAgentPerson(snap, lead) !== null) {
        throw new PlanRefusal(`its lead, @${was.lead}, is its owner's own agent and stays: leave lead out`, "lead_own_agent", "Its owner's own agent leads it, and stays: leave the lead out.");
      }
      // The admin's name on the commit vouches for the whole file (I4), its goal too, which they were not shown: only a
      // goal its lead already takes, where it is and where it goes, is carried over.
      const writer = await repo.lastWriter(path(p.slug), await repo.head());
      for (const ch of [here, there]) {
        if (ch && !(writer?.author_id && (await trustedIds(ctx.sql, snap, ch, lead)).has(writer.author_id))) {
          throw new PlanRefusal(`its project.yaml was last saved by someone who may not post in ${ch.path}, so its lead does not take its goal from them there: let them post there, or read the file and save it whole yourself (mue doc-write ${path(p.slug)} --file <file> --base <rev>)`, "instance_unvouched",
            `Its settings were last saved by someone who may not post in #${ch.path}. Let them post there, or read its file and save it yourself.`);
        }
      }
      // So does the kind's last writer for what it takes: `kindStarts` asks that of the channel new instances talk in, and
      // this one's lead may stay in another.
      const kindWriter = there && await repo.lastWriter(path(slug), await repo.head());
      if (there && !(kindWriter?.author_id && (await trustedIds(ctx.sql, snap, there, lead)).has(kindWriter.author_id))) {
        throw new PlanRefusal(`${slug}'s project.yaml was last saved by someone who may not post in ${there.path}, where this instance's lead talks, so that lead does not take its settings from them: someone who may post there saves the kind again first, or apply lead_channel too`, "kind_unvouched",
          `The kind's settings were last saved by someone who may not post in #${there.path}, where this instance's lead talks. Someone who may must save the kind again, or update the lead channel too.`);
      }
      mayWrite(snap, actor, path(p.slug));
      await checkProject(ctx, repo, actor, p.slug, next, (f) => (f === path(p.slug) ? Promise.resolve(text) : repo.read(f)), before, { reapply: { slug: p.slug, fields } });
    } catch (e) {
      if (!(e instanceof PlanRefusal) && !(e instanceof Problem)) throw e;
      return { ...row, outcome: "blocked", moves: null, note: e.message };
    }
    // What the move changes for people, for the admin to weigh: it is theirs to do.
    const notes: string[] = [];
    if (row.moves && here && there) {
      const reads = (m: string, ch: Channel) => can(snap, { memberId: m, sessionKind: "system" }, "read", ch);
      const more = [...snap.members.keys()].filter((m) => reads(m, there) && !reads(m, here)).length;
      if (p.owner_id && !mayTalkToLead(snap, { memberId: p.owner_id, sessionKind: "system" }, there)) notes.push(`its owner may not read and post in ${there.path}: they could no longer talk to its lead`);
      if (more) notes.push(`${more} member${more === 1 ? "" : "s"} who cannot read ${here.path} could read its whole conversation in ${there.path}`);
    }
    return { ...row, outcome: "change", note: notes.join("; ") || null, text };
  };

  const live = (at: string | null) => ctx.sql<{ slug: string; title: string; owner_id: string | null; channel_id: string | null }[]>`
    select p.slug, p.title, p.owner_id, t.channel_id from projects p left join threads t on t.id = p.lead_thread_id
    where p.repo = 'workspace' and p.kind_of = ${slug} and not p.paused ${at === null ? ctx.sql`` : ctx.sql`and p.slug = ${at}`} order by p.slug`;
  /** What a plan is of: an instance that already has the settings (one started since the preview, say) is no part of it. */
  const digest = (rows: ApplyRow[]) => sha256(JSON.stringify([slug, fields, only ?? null, rows.filter((r) => r.outcome !== "same").map((r) => [r.slug, r.outcome, r.changes, r.moves, r.note])])).slice(0, 16);

  const rows = await repo.exclusive(async () => {
    const snap = await activeFor(ctx, actor);
    const from = await settings(snap);
    const found = await live(only ?? null);
    if (only !== undefined && !found.length) throw conflict("not_a_live_instance", `${only} is not a live instance of ${slug} (one that is neither concluded nor retired)`, { try: `mue project ${slug}`, ui: "That is not an open instance of this kind." });
    const out: (ApplyRow & { text?: string })[] = [];
    for (const p of found) out.push(await rowOf(snap, from, p));
    return out;
  });
  const now = digest(rows);
  if (plan !== undefined && plan !== now) {
    throw conflict("plan_stale", "what this would change is no longer what the preview showed: nothing was applied", {
      plan: now, try: `mue kind-apply ${slug} --fields ${fields.join(",")}${only ? ` --instance ${only}` : ""}`, ui: "Something changed since the preview, so nothing was applied. Preview it again.",
    });
  }
  if (plan !== undefined) {
    for (const r of rows) {
      if (r.outcome !== "change") continue;
      try {
        await repo.exclusive(async () => {
          // Judged again in the turn that writes it: exactly the change the plan has, or none.
          const snap = await activeFor(ctx, actor);
          const [p] = await live(r.slug);
          const again = adminInOwnSession(snap, actor) && p ? await rowOf(snap, await settings(snap), p) : null;
          if (!again?.text || digest([again]) !== digest([r])) throw conflict("plan_stale", "it changed since the preview, so it was left as it is");
          const c = await repo.writeNow({ [path(r.slug)]: again.text }, authorOf(snap, actor), `Apply ${fields.join(", ")} from kind ${slug} to ${r.slug}`, null, planHooks(ctx, repo, actor, { reapply: { slug: r.slug, fields } }));
          await logContent(ctx, actor, path(r.slug), c.rev);
        });
        r.outcome = "applied";
      } catch (e) {
        if (!(e instanceof Problem)) console.error(`kind-apply ${slug} → ${r.slug}:`, e instanceof Error ? e.message : e);
        r.outcome = "failed";
        r.note = e instanceof Problem ? e.message : "the server failed while it applied this one: check it with mue project, then preview again";
      }
    }
  }
  return { kind: slug, fields, instance: only ?? null, plan: now, applied: plan !== undefined, instances: rows.map(({ text: _, ...r }) => r) };
}

/**
 * At startup (ADR 0009, I-2), idempotent: every project has a live owner. An owner that is null, or names no member of
 * the active configuration, goes to a person where one exists (`projectFallbackOwner`; a suspended one stays:
 * suspension never moves ownership), with
 * its lead thread's lineage owner and follow; a row a crash left between its insert and its commit (never synced, its
 * file not at HEAD) is deleted. Nothing to do before setup.
 */
export async function reconcileProjects(ctx: Ctx): Promise<void> {
  const [configured] = await ctx.sql`select 1 from config_active`;
  if (!configured) return;
  const repo = await workspace(ctx);
  await repo.exclusive(async () => {
    const orphans: string[] = [];
    for (const r of await ctx.sql<{ id: string; slug: string }[]>`select id, slug from projects where repo = 'workspace' and head_sha is null`) {
      if ((await repo.read(`projects/${r.slug}/project.yaml`)) === null) orphans.push(r.id);
    }
    await tx(ctx.sql, async (t) => {
      const snap = await active(ctx, t, true);
      if (orphans.length) {
        await t`delete from projects where id = any(${orphans}) and head_sha is null`;
        console.error(`projects: removed ${orphans.length} row(s) a crash left before their first commit`);
      }
      const def = projectFallbackOwner(snap);
      if (!def) return;
      const rows = await t<{ id: string; slug: string; owner_id: string | null; lead_thread_id: string | null }[]>`
        select id, slug, owner_id, lead_thread_id from projects where repo = 'workspace' order by slug for update`;
      for (const r of rows) {
        if (r.owner_id && snap.members.has(r.owner_id)) continue;
        await handProject(t, snap, r, def);
        console.error(`project ${r.slug}: owner ${r.owner_id ?? "(none)"} is not a member; now ${snap.members.get(def)?.handle ?? def}`);
      }
    });
  });
}

/**
 * What the project editor may offer: where the viewer may create a lead, whom they may make the lead there,
 * why every other member is left out, and whom they may name as owner. It asks the write's own checks
 * (`declaredLeadChannel`, `leadAssignment`), so the UI and the CLI offer exactly what a write of project.yaml accepts.
 * - `lead_channel`: the channel the lead would talk in; none is the installation's `leads:`, where the viewer must
 *   read and post too, as `checkProject` checks.
 * - `project`: the project being edited; without `edit` on its project.yaml there is nowhere to create a lead. None is
 *   a new project, whose project.yaml a capped owner or admin may not write (`mayVouch`), as `createProject` refuses.
 * - `owner`: a new project's owner (`project-new --owner`, the viewer by default); ignored with `project`, whose owner
 *   is the stored one. `owners` is then whom the viewer may transfer it to.
 */
export async function leadOptions(ctx: Ctx, actor: Actor, q: { lead_channel?: string | null; project?: string | null; owner?: string | null }) {
  const snap = await active(ctx);
  const me = snap.members.get(actor.memberId);
  if (!me) throw forbidden("members only");
  const project = q.project?.trim() || null;
  if (project && !PROJECT_SLUG.test(project)) throw invalid("bad_slug", "a project slug is lower-case letters, digits and dashes");
  // A session confined in a sensitive tree (`sensitiveClaim`) writes no project.yaml (mayWrite), so it is offered none.
  const confined = await sensitiveClaim(ctx, snap, actor);
  const edit = !actor.untrusted && !confined && (project === null ? mayVouch(snap, actor) : canWriteDoc(snap, actor, `projects/${project}/project.yaml`));
  const handle = (id: string) => snap.members.get(id)!.handle;
  const person = (id: string) => { const m = snap.members.get(id)!; return { handle: m.handle, name: m.name ?? m.handle, kind: m.kind }; };
  const suspended = new Set((await ctx.sql<{ id: string }[]>`select id from members where disabled_at is not null`).map((r) => r.id));
  // The project being edited, read once, in any state (I-0): its owner is the server's (I-1).
  const [existing] = project && planReadable(snap, actor, project)
    ? await ctx.sql<{ owner_id: string | null; lead_id: string | null; kind_of: string | null; channel_id: string | null }[]>`
      select p.owner_id, p.lead_id, p.kind_of, t.channel_id from projects p left join threads t on t.id = p.lead_thread_id
      where p.repo = 'workspace' and p.slug = ${project}`
    : [];
  // Owners (I-3): for a project, whom the viewer may transfer it to (`transferProject`'s own rule); for a new one, whom
  // they may name with --owner. Enabled members only, an owner or admin naming anyone, anyone else themselves or
  // someone above them.
  const nameable = (id: string) => !suspended.has(id) && !ownerAssignment(snap, actor, handle(id));
  const owners = (existing
    ? (mayTransfer(snap, actor, existing.owner_id) ? [...snap.members.keys()].filter((id) => nameable(id) && planReadable(snap, { memberId: id, sessionKind: "system" }, project!)) : [])
    : project ? [] : [...snap.members.keys()].filter(nameable))
    .map(person).sort((a, b) => Number(b.handle === me.handle) - Number(a.handle === me.handle) || a.handle.localeCompare(b.handle));
  const def = leadChannel(snap, null);
  // `allowed`: the viewer may make a lead there (read and post), as the write checks.
  const leads = snap.installation.leads ? { path: def && can(snap, actor, "read", def) ? def.path : snap.installation.leads, resolves: !!def, allowed: !!def && edit && !defaultLeadChannelProblem(snap, actor, def) } : null;
  const channels = !edit ? [] : [...snap.channels.values()]
    .filter((ch) => !(declaredLeadChannel(snap, actor, ch.path) instanceof PlanRefusal))
    .map((ch) => ({ path: ch.path, title: ch.title, restricted: ch.restricted }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const chosen = q.lead_channel?.trim() || null;
  const ch = chosen === null ? (def && defaultLeadChannelProblem(snap, actor, def)) ?? def : declaredLeadChannel(snap, actor, chosen);
  const refusal = !edit ? (project === null
    ? { code: "no_edit", text: `you may not create a project: ${confined ?? refuse(snap, actor, "an untrusted claim cannot write content").message}`, ui: "You may not create a project here, so you cannot choose its lead. Ask an administrator." }
    : { code: "no_edit", text: `you may not edit projects/${project}/project.yaml${confined ? `: ${confined}` : ""}`, ui: "You may not edit this project, so you cannot choose its lead. Ask an administrator for edit access." })
    : ch instanceof PlanRefusal ? { code: ch.reason, text: ch.message, ui: ch.ui }
    : !ch ? { code: "lead_channel_needed", text: LEAD_CHANNEL_NEEDED, ui: LEAD_CHANNEL_NEEDED_UI }
    : null;
  const lane = refusal ? undefined : (ch as Channel);
  // The owner a lead is assigned against: an existing project's stored one; for a new project the one asked for, else
  // the viewer, as createProject does.
  const ownerId = existing ? existing.owner_id : project ? null : (q.owner?.trim() ? snap.byHandle.get(q.owner.trim().replace(/^@/, "")) ?? null : actor.memberId);
  const owner = ownerId ? snap.members.get(ownerId)?.handle ?? null : null;
  const members: { handle: string; name: string; kind: string; suspended: boolean }[] = [];
  const excluded: { handle: string; name: string; kind: string; code: string; reason: string; text: string }[] = [];
  if (lane) {
    for (const id of [...snap.members.keys()].sort((a, b) => handle(a).localeCompare(handle(b)))) {
      // An instance keeps its kind's lead (I-5): it is the only one offered.
      const r = existing?.kind_of
        ? (id === existing.lead_id ? null : { code: "kind_field", text: "this project was started from a kind: its lead is its kind's and does not change", ui: "This project was started from a kind: its lead does not change." })
        : leadAssignment(snap, actor, { lead: handle(id), ownerId }, lane);
      if (r) excluded.push({ ...person(id), code: r.code, reason: r.ui, text: r.text });
      else members.push({ ...person(id), suspended: suspended.has(id) });
    }
  }
  // An agent lead is given project.yaml only while its last writer may post in the lead thread's channel (I4): a save
  // by a viewer who may not post there withholds the file from the lead until someone who may re-saves it. The path
  // only where the viewer may read the channel.
  const leadCh = existing?.channel_id ? snap.channels.get(existing.channel_id) : undefined;
  const withheld = edit && existing?.lead_id && snap.members.get(existing.lead_id)?.kind === "agent" && leadCh
    && (!can(snap, { memberId: actor.memberId, sessionKind: "system" }, "post", leadCh) || !directsLead(snap, actor.memberId, existing.lead_id))
    ? { channel: can(snap, actor, "read", leadCh) ? leadCh.path : null, ...(snap.members.get(existing.lead_id)?.own_agent_of ? { own_agent_of: snap.members.get(existing.lead_id)!.own_agent_of } : {}) } : null;
  return {
    edit, leads, channels, owners, owner,
    channel: lane ? { path: lane.path, default: chosen === null, restricted: lane.restricted } : null,
    problem: refusal, members, excluded, withheld,
  };
}

/** The lead templates a new project can start from (ADR 0009), and the channel lead threads live in. */
export async function leadTemplates(ctx: Ctx, actor: Actor) {
  const snap = await active(ctx);
  // Each template's standing prompt (for the edit form) and the projects that use it, among those you may read
  // (admins read all), so a removal can show them first.
  const usage = await templateUsage(ctx, actor, snap);
  const templates = [...snap.leadTemplates.values()]
    .map(({ name, title, description, model, effort, run, body, builtin }) => ({ name, title, description, model: model ?? null, effort: effort ?? null, run: run ?? null, prompt: body, used_by: usage.get(name) ?? [], ...(builtin ? { builtin } : {}) }))
    .sort((a, b) => Number(b.name === "default") - Number(a.name === "default") || a.title.localeCompare(b.title));
  // The installation's leads channel by its current path, so the form can tell it from the channels you may post in;
  // the text as written for a reader who cannot read it.
  const leads = leadChannel(snap, null);
  return {
    leads: leads && can(snap, actor, "read", leads) ? leads.path : snap.installation.leads ?? null, templates,
    // Whether you may add, edit and remove templates and set the leads channel: admins, never an untrusted claim.
    can_manage: adminActor(snap, actor),
  };
}

/**
 * A message to a project's lead (ADR 0009): posted to its lead thread at once. Its access is the lead thread's
 * channel's: `read` to find it, `post` to talk to the lead, never from an untrusted claim.
 */
export async function leadMessage(ctx: Ctx, actor: Actor, slug: string, text: string, files: string[] = []) {
  if (actor.untrusted) throw forbidden("an untrusted claim cannot message a lead");
  const snap = await active(ctx);
  const [p] = await ctx.sql<{ lead_id: string | null; lead_thread_id: string | null; channel_id: string | null }[]>`
    select p.lead_id, p.lead_thread_id, t.channel_id from projects p left join threads t on t.id = p.lead_thread_id where p.repo = 'workspace' and p.slug = ${slug}`;
  // Without a lead thread there is no channel to ask: the project's own readers learn that it has no lead.
  if (!p || (!p.lead_thread_id && !planReadable(snap, actor, slug))) throw notFound("project");
  if (!p.lead_thread_id) throw conflict("no_lead", `project ${slug} has no lead thread: set lead: in its project.yaml`, { try: `mue doc projects/${slug}/project.yaml` });
  const ch = p.channel_id ? snap.channels.get(p.channel_id) : undefined;
  if (!ch || !can(snap, actor, "read", ch)) throw notFound("project");
  if (!talksToLead(snap, actor, ch)) throw forbidden(`you may not post in ${ch.path}, where ${slug}'s lead thread is`);
  refuseOthersAgent(snap, actor, p.lead_id);
  // Its files (a pasted image) go as the thread composer's do (ADR 0011): uploaded for the lead thread, then carried.
  const r = await reply(ctx, actor, p.lead_thread_id, text, false, files);
  return { thread: p.lead_thread_id, message: r.id };
}

/** The longest a lead's timer may run: it is a check-in, not a calendar. */
const WAKE_MAX_MS = 7 * 86_400_000;
/** The soonest a lead's timer may fire, as the feed's floor: each wake can cost a model run. */
const WAKE_MIN_MS = 60_000;

/**
 * Set or clear a project lead's timer: one per project, a new one replacing it. When it fires, the lead wakes in its same conversation
 * with the note (when its setter is trusted then, I4). Its lead sets it, or anyone who may talk to it.
 */
export async function setLeadWake(ctx: Ctx, actor: Actor, slug: string, input: { in: string | null; at: string | null; note: string | null; cancel: boolean }) {
  if (actor.untrusted) throw forbidden("an untrusted claim cannot wake a lead");
  const snap = await active(ctx);
  const [p] = await ctx.sql<{ lead_id: string | null; lead_thread_id: string | null; channel_id: string | null }[]>`
    select p.lead_id, p.lead_thread_id, t.channel_id from projects p left join threads t on t.id = p.lead_thread_id where p.repo = 'workspace' and p.slug = ${slug}`;
  if (!p || (!p.lead_thread_id && !planReadable(snap, actor, slug))) throw notFound("project");
  if (!p.lead_thread_id || !p.lead_id) throw conflict("no_lead", `project ${slug} has no lead to wake`);
  const ch = p.channel_id ? snap.channels.get(p.channel_id) : undefined;
  if (!ch || !can(snap, actor, "read", ch)) throw notFound("project");
  if (!talksToLead(snap, actor, ch)) throw forbidden(`you may not post in ${ch.path}, where ${slug}'s lead thread is`);
  refuseOthersAgent(snap, actor, p.lead_id);
  // Each change tells the lead thread's readers (an open project page refreshes) by IDs alone: never the note.
  const event = { kind: "lead.timer", thread_id: p.lead_thread_id, channel_id: ch.id, actor_id: actor.memberId };
  const changed = (t: Tx) => emit(t, event);
  if (input.cancel) {
    await tx(ctx.sql, async (t) => {
      await t`update projects set wake_at = null, wake_note = null, wake_by = null where repo = 'workspace' and slug = ${slug}`;
      await changed(t);
    });
    return { project: slug, wake_at: null };
  }
  if (!!input.in === !!input.at) throw invalid("missing_field", "give one of in (a duration such as 2h) or at (a time)", { missing: ["in"] });
  let at: Date;
  if (input.in) {
    let ms: number;
    try {
      ms = parseDuration(input.in);
    } catch (e) {
      throw invalid("bad_duration", (e as Error).message);
    }
    if (ms < WAKE_MIN_MS) throw invalid("too_soon", "a lead's timer is at least 1m away");
    at = new Date(Date.now() + ms);
  } else {
    at = new Date(input.at!);
    if (Number.isNaN(at.getTime())) throw invalid("bad_time", `'${input.at}' is not a time (ISO 8601, e.g. 2026-11-21T14:00:00Z)`);
    if (at.getTime() - Date.now() < WAKE_MIN_MS) throw invalid("too_soon", "a lead's timer is at least 1m away, never in the past");
  }
  if (at.getTime() - Date.now() > WAKE_MAX_MS) throw invalid("too_far", "a lead's timer is at most 7d away");
  const note = input.note?.trim().slice(0, 2000) || null;
  await tx(ctx.sql, async (t) => {
    await t`update projects set wake_at = ${at}, wake_note = ${note}, wake_by = ${actor.memberId} where repo = 'workspace' and slug = ${slug}`;
    await changed(t);
  });
  ctx.wake("ready");
  return { project: slug, wake_at: at.toISOString(), note };
}
