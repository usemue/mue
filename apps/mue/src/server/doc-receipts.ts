// Write receipts (I3, migration 0035): what a Docs lane write committed, by the writer's `write_id`. Read and recorded
// inside the repo's writer queue only, so a receipt is never read before the write it names has finished.
import type { Actor } from "../domain/access.ts";
import { invalid, Problem } from "../domain/problem.ts";
import type { Ctx } from "./context.ts";

/** A lane write's answer as its receipt keeps it: the file it wrote and what it stored, never a whole document. */
export interface LaneAnswer {
  write_id?: string;
  path: string;
  id: string | null;
  rev: number;
  stored: string;
  /** The title and tags the server reads in `stored` (the header shows them; the web never parses YAML). */
  parsed: { title: string; tags: string[] };
  merged: boolean;
  /** A stale base that merged: the newer revision it merged with and who wrote it. */
  theirs?: { rev: number | null; author: string | null } | null;
  /** The file's revision just before this write (null: unknown, a receipt rebuilt from its commit). */
  prior?: number | null;
}

const WRITE_ID = /^[\w:.-]{1,120}$/;

/** A `write_id` as the server takes it, or none. */
export function writeIdOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || !WRITE_ID.test(v)) throw invalid("bad_write_id", "write_id is up to 120 letters, digits and _ : . -");
  return v;
}

/**
 * The commit message trailer that names a lane write, so its receipt survives a failure after the commit (gate #6).
 * `Mue-Member` names its writer for a commit whose revision label was recovered without one.
 */
export const writeTrailer = (writeId: string | undefined, base?: string | null, path?: string, member?: string) => (writeId ? `\n\nMue-Write: ${writeId}${base ? `\nMue-Base: ${base}` : ""}${path ? `\nMue-Path: ${path}` : ""}${member ? `\nMue-Member: ${member}` : ""}` : "");

/**
 * The receipt of `writeId` by this writer, or null. Inside the writer queue. The table first; else the commit that
 * carries the write's trailer by this writer (a commit whose receipt insert failed): rebuilt from it and kept.
 */
export async function receipt(ctx: Ctx, actor: Actor, writeId: string | undefined): Promise<(LaneAnswer & { replayed: true }) | null> {
  if (!writeId) return null;
  const [r] = await ctx.sql<{ answer: LaneAnswer }[]>`select answer from doc_writes where member_id = ${actor.memberId} and write_id = ${writeId}`;
  const answer = r?.answer ?? (await fromCommit(ctx, actor, writeId));
  if (!answer) return null;
  // Every receipt, from the table or its commit, is returned only while its writer may read the file now (hidden =
  // missing): a path rule made since the write hides its stored bytes and metadata as it hides the file.
  await (await import("./content.ts")).mayRead(ctx, actor, answer.path);
  if (!r) await recordReceipt(ctx, actor, writeId, answer);
  return { ...answer, write_id: writeId, replayed: true };
}

async function fromCommit(ctx: Ctx, actor: Actor, writeId: string): Promise<LaneAnswer | null> {
  const { workspace } = await import("./content.ts");
  const { parseDoc } = await import("../domain/doc-pages.ts");
  const repo = await workspace(ctx);
  // The exact trailer line: `Mue-Write: w-1` is not `Mue-Write: w-10` (gate 2 #3).
  const out = await Bun.$`git -C ${repo.dir} log -n 50 --fixed-strings --grep=${`Mue-Write: ${writeId}`} --format=%H%x1f%B%x1e`.quiet().text().catch(() => "");
  const hits = out.split("\x1e").map((c) => c.trim().split("\x1f")).filter(([sha, body]) => sha && (body ?? "").split("\n").some((l) => l.trim() === `Mue-Write: ${writeId}`));
  // By this writer's member ID, never a handle (a commit made by hand, or another member's handle later): its revision's
  // author, or, for a revision label recovered with none, the commit's `Mue-Member`. No older than the table keeps one.
  const revs = hits.length ? await ctx.sql<{ sha: string; author_id: string | null }[]>`select sha, author_id from repo_revisions where repo = ${repo.name} and sha = any(${hits.map(([sha]) => sha!)}) and at > now() - interval '7 days'` : [];
  const hit = hits.find(([sha, body]) => revs.some((r) => r.sha === sha && (r.author_id === actor.memberId || (r.author_id === null && (body ?? "").split("\n").some((l) => l.trim() === `Mue-Member: ${actor.memberId}`)))));
  const sha = hit?.[0];
  if (!sha) return null;
  // NUL-delimited: a name Git would quote (Équipe) comes back as it is (gate 3 #1).
  const files = (await Bun.$`git -C ${repo.dir} show --no-renames --name-only -z --format= ${sha}`.quiet().text()).split("\0").map((p) => p.replace(/^\n/, "")).filter((p) => p.endsWith(".md"));
  // The file the write was for, as its commit names it (gate 13 #2: a commit may also hold pages it promoted).
  const named = (hit?.[1] ?? "").split("\n").map((l) => /^Mue-Path: (.+)$/.exec(l.trim())?.[1]).find(Boolean);
  const path = named && files.includes(named) ? named : files.find((p) => !p.endsWith("/index.md")) ?? files[0];
  if (!path) return null;
  const stored = (await repo.read(path, sha)) ?? "";
  const d = parseDoc(path, stored);
  // A page (by its manifest at that commit) answers as a lane write does: no ID, no tags of its own (gate 7 #5).
  const { documentOf, shownTitleOf } = await import("./content.ts");
  const page = (await documentOf(path, (p) => repo.read(p, sha))) !== null;
  // Merged when the file changed between the write's base and the commit's parent: with whom, as the answer said
  // (gate 6 #4).
  const base = (hit?.[1] ?? "").split("\n").map((l) => /^Mue-Base: (\S+)$/.exec(l.trim())?.[1]).find(Boolean);
  const parent = (await Bun.$`git -C ${repo.dir} rev-parse ${`${sha}^`}`.quiet().text().catch(() => "")).trim();
  let theirs: LaneAnswer["theirs"] = null;
  if (base && parent && (await repo.read(path, base).catch(() => null)) !== (await repo.read(path, parent).catch(() => null))) theirs = await repo.lastRevAuthor(path, parent);
  return { path, id: page ? null : d.id, rev: (await repo.revOf(sha)) ?? 0, stored, parsed: { title: shownTitleOf(path, stored, d), tags: page ? [] : d.tags }, merged: theirs !== null, theirs };
}

/** Record what a lane write committed. Inside the writer queue, after the commit. */
export async function recordReceipt(ctx: Ctx, actor: Actor, writeId: string | undefined, answer: LaneAnswer): Promise<void> {
  if (!writeId) return;
  await ctx.sql`delete from doc_writes where created_at < now() - interval '7 days'`;
  await ctx.sql`insert into doc_writes (member_id, write_id, answer) values (${actor.memberId}, ${writeId}, ${ctx.sql.json(answer as never)}) on conflict do nothing`;
}

/** `docs.receipt`: 404 `not_committed` when the write never committed (send it again, with the same ID). */
export async function readReceipt(ctx: Ctx, actor: Actor, writeId: string): Promise<LaneAnswer & { replayed: true }> {
  const r = await receipt(ctx, actor, writeIdOf(writeId) ?? "");
  if (!r) throw new Problem(404, "not_committed", `no write ${writeId} was committed: send it again with the same write_id`);
  return r;
}
