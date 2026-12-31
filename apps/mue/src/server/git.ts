// Git content store: one server-written repository per content repo. Writes go through
// a per-repo writer (an in-process queue; one server process owns the repo), each
// commit gets a revision number `<repo>@r<n>`, and main is never rewound.
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { conflict, invalid, notFound } from "../domain/problem.ts";
import type { Sql } from "./db.ts";

export interface Commit {
  sha: string;
  rev: number;
}

/** A commit's result: `stored`, the exact bytes it committed per path (null: deleted). */
/** `committed`: false when nothing changed and no commit was made (the answer's revision is HEAD's). */
export interface Written extends Commit { merged: boolean; stored: Record<string, string | null>; committed?: boolean }

async function gitBytes(dir: string, args: string[], input?: string): Promise<ArrayBuffer> {
  // Paths are always literal: no pathspec magic (globs, :(top), …) can widen a filtered request.
  // Paths come back as they are (no octal quoting of non-ASCII names, gate 3 #1).
  const p = Bun.spawn(["git", "--literal-pathspecs", "-c", "core.quotePath=false", "-C", dir, ...args], {
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw Object.assign(new Error(`git ${args[0]}: ${err.trim() || (await asText(out)).trim()}`), { code: `git_${code}` });
  return out;
}

const asText = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) => new Response(bytes).text();
const git = async (dir: string, args: string[], input?: string): Promise<string> => asText(await gitBytes(dir, args, input));

/** An object as `cat-file --batch` gives it. */
interface Obj { oid: string; type: string; bytes: Uint8Array<ArrayBuffer> }

/**
 * One `git cat-file --batch` answering many questions: starting git for each file read was most of what the server
 * spent on Git. It looks names and objects up afresh for every question, so it sees each commit as it lands, and exits
 * by itself when the server does. Every `tickMs` it is closed if nothing is asked (its pipes, memory and any packs
 * `git gc` has replaced are let go; the next question starts another), and killed if it hangs.
 */
class CatFile {
  open = true;
  /** Outstanding questions, in the order asked, which is the order of the answers. */
  private waiting: ((o: Obj | null | undefined) => void)[] = [];
  private readonly p;
  private quiet = false;

  constructor(dir: string, tickMs: number) {
    this.p = Bun.spawn(["git", "-C", dir, "cat-file", "--batch"], {
      stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    });
    this.p.unref();
    const tick = setInterval(() => {
      if (!this.waiting.length) this.close();
      else if (this.quiet) this.p.kill("SIGKILL");
      this.quiet = true;
    }, tickMs);
    tick.unref();
    void this.listen().catch(() => {}).finally(() => {
      clearInterval(tick);
      this.close();
      for (const answer of this.waiting.splice(0)) answer(undefined);
    });
  }

  /** The object `spec` names; null: there is none; undefined: the process died first, so nobody knows. */
  ask(spec: string): Promise<Obj | null | undefined> {
    return new Promise((answer) => {
      // Only a process with a question out keeps a script (`mue-server admin …`) from ending.
      if (this.waiting.push(answer) === 1) {
        this.quiet = false;
        this.p.ref();
      }
      this.p.stdin.write(`${spec}\n`);
      this.p.stdin.flush();
    });
  }

  /** No more questions: git answers those it has, then exits. */
  close(): void {
    if (!this.open) return;
    this.open = false;
    this.p.stdin.end();
  }

  /** Each answer is a line `<oid> <type> <size>`, the bytes and a newline; or, with no such object, a line alone. */
  private async listen(): Promise<void> {
    let head: { oid: string; type: string; size: number } | null = null;
    // The chunks of an answer longer than one, joined once it is whole.
    let parts: Uint8Array[] = [], have = 0;
    for await (const chunk of this.p.stdout as unknown as AsyncIterable<Uint8Array>) {
      this.quiet = false;
      parts.push(chunk);
      have += chunk.length;
      if (head && have <= head.size) continue;
      let buf = Buffer.concat(parts, have);
      for (;;) {
        if (!head) {
          const nl = buf.indexOf(10);
          if (nl < 0) break;
          const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(buf.toString("utf8", 0, nl));
          buf = buf.subarray(nl + 1);
          if (!m) {
            this.answer(null);
            continue;
          }
          head = { oid: m[1]!, type: m[2]!, size: Number(m[3]) };
        }
        if (buf.length <= head.size) break;
        this.answer({ oid: head.oid, type: head.type, bytes: new Uint8Array(buf.subarray(0, head.size)) });
        buf = buf.subarray(head.size + 1);
        head = null;
      }
      parts = [buf];
      have = buf.length;
    }
  }

  private answer(o: Obj | null): void {
    this.waiting.shift()?.(o);
    if (!this.waiting.length) this.p.unref();
  }
}

/**
 * Content paths are relative, normalized and inside the repo; config paths are never content. No NUL: git and the
 * file system would stop there, at another file than the one the access rules judged.
 */
export function safePath(path: string): string {
  const p = path.replace(/^\/+/, "");
  if (!p || p.includes("\0") || p.split("/").some((s) => s === ".." || s === "." || s === "" || s.startsWith(".git")) || p.length > 300) {
    throw invalid("bad_path", `invalid content path '${path}'`);
  }
  return p;
}

const isSafe = (path: string): boolean => {
  try {
    return safePath(path) === path;
  } catch {
    return false;
  }
};

/** The commit that last changed a file: its author's handle, its time and its revision. */
export interface LastChange { author: string; at: string; rev: number | null }

export class Repo {
  private queue: Promise<unknown> = Promise.resolve();
  /** Projections behind HEAD (a commit's `committed` hook failed); `recover` brings them up to HEAD. */
  stale = false;
  recover: (() => Promise<void>) | null = null;
  private objects: { git: CatFile; of: string } | null = null;

  constructor(public readonly name: string, public readonly dir: string, private readonly sql: Sql, private readonly kind: "content" | "config_archive" = "content", private readonly tickMs = 10_000) {}

  async ensure(): Promise<void> {
    if (existsSync(`${this.dir}/.git`)) {
      // Recover from a crash mid-write: drop staged or stray files; the last commit is authoritative.
      await git(this.dir, ["reset", "--hard", "-q", "HEAD"]);
      await git(this.dir, ["clean", "-fdq"]);
    }
    if (!existsSync(`${this.dir}/.git`)) {
      mkdirSync(this.dir, { recursive: true });
      await git(this.dir, ["init", "-q", "-b", "main"]);
      await git(this.dir, ["config", "user.name", "Mue"]);
      await git(this.dir, ["config", "user.email", "mue@localhost"]);
      await git(this.dir, ["commit", "-q", "--allow-empty", "-m", `Create ${this.name}`]);
    }
    await this.sql`insert into repos (name, kind) values (${this.name}, ${this.kind}) on conflict do nothing`;
    await this.labelHead();
  }

  /** A commit made just before a crash, or whose label insert failed, gets its revision label now. */
  private async labelHead(): Promise<void> {
    const head = await this.head();
    await this.sql`insert into repo_revisions (repo, rev, sha, message)
                   select ${this.name}, coalesce(max(rev), 0) + 1, ${head}, 'Recovered'
                   from repo_revisions where repo = ${this.name}
                   having not exists (select 1 from repo_revisions where repo = ${this.name} and sha = ${head})`;
  }

  /** `CatFile.ask`, of the process for the repository now at `dir`: one deleted and made again gets a new process. */
  private async object(spec: string): Promise<Obj | null | undefined> {
    // The process reads a question only up to the line's end.
    if (/[\r\n]/.test(spec)) return undefined;
    // Its birth time too: a new folder often gets the inode of the one just deleted.
    const at = statSync(`${this.dir}/.git`, { bigint: true, throwIfNoEntry: false });
    const of = at && `${at.dev}:${at.ino}:${at.birthtimeNs}`;
    if (this.objects && (!this.objects.git.open || this.objects.of !== of)) {
      this.objects.git.close();
      this.objects = null;
    }
    if (!of) return undefined;
    this.objects ??= { git: new CatFile(this.dir, this.tickMs), of };
    return this.objects.git.ask(spec);
  }

  async head(): Promise<string> {
    return (await this.object("HEAD"))?.oid ?? (await git(this.dir, ["rev-parse", "HEAD"])).trim();
  }

  /** Resolve `r<n>`, a number, a SHA or undefined (HEAD) to a commit SHA. */
  async resolve(rev?: string | null): Promise<string> {
    if (!rev) return this.head();
    const n = /^r?(\d+)$/.exec(rev);
    if (n) {
      const [r] = await this.sql<{ sha: string }[]>`select sha from repo_revisions where repo = ${this.name} and rev = ${Number(n[1])}`;
      if (!r) throw notFound(`revision ${this.name}@${rev}`);
      return r.sha;
    }
    if (!/^[0-9a-f]{7,40}$/.test(rev)) throw invalid("bad_rev", `invalid revision '${rev}'`);
    const sha = (await this.object(`${rev}^{commit}`))?.oid ?? await git(this.dir, ["rev-parse", "--verify", `${rev}^{commit}`]).catch(() => null);
    if (sha === null) throw notFound(`revision ${this.name}@${rev}`);
    return sha.trim();
  }

  async revOf(sha: string): Promise<number | null> {
    const [r] = await this.sql<{ rev: number }[]>`select rev from repo_revisions where repo = ${this.name} and sha = ${sha}`;
    return r?.rev ?? null;
  }

  /** A file's text at `rev`, or null. Blobs only: a folder is not a file (`git show` would list its names). */
  async read(path: string, rev?: string | null): Promise<string | null> {
    const sha = await this.resolve(rev);
    try {
      const spec = `${sha}:${safePath(path)}`;
      const o = await this.object(spec);
      if (o !== undefined) return o?.type === "blob" ? await asText(o.bytes) : null;
      return await git(this.dir, ["cat-file", "blob", spec]);
    } catch {
      return null;
    }
  }

  /**
   * The text of each of `paths` at `sha`, as `read` gives it, in two git processes however many there are (one or more
   * each if a damaged object stops the batch). A path with no readable file there (or one `read` refuses) is left out.
   */
  async readMany(paths: Iterable<string>, sha: string): Promise<Map<string, string>> {
    const want = new Set(paths);
    const files: { path: string; oid: string }[] = [];
    for (const entry of (await git(this.dir, ["ls-tree", "-r", "-z", sha])).split("\0")) {
      const m = /^\d+ blob ([0-9a-f]+)\t([^]+)$/.exec(entry);
      if (m && want.has(m[2]!) && isSafe(m[2]!)) files.push({ oid: m[1]!, path: m[2]! });
    }
    const texts = new Map<string, string>();
    if (!files.length) return texts;
    // Asked for by blob, so no name (a newline in one, say) can break the request; answered in order: a
    // `<oid> blob <size>` line, the bytes, a newline; or, for a missing or empty object, the line `<oid> missing` alone.
    const answer = await gitBytes(this.dir, ["cat-file", "--batch"], files.map((f) => `${f.oid}\n`).join("")).catch(() => null);
    if (!answer) {
      // A half-written object ends the whole batch: one by one, only its own path is lost.
      for (const { path } of files) {
        const text = await this.read(path, sha);
        if (text !== null) texts.set(path, text);
      }
      return texts;
    }
    const out = new Uint8Array(answer);
    let at = 0;
    for (const { path } of files) {
      const start = out.indexOf(10, at) + 1;
      const header = /^[0-9a-f]+ blob (\d+)\n$/.exec(await asText(out.subarray(at, start)));
      if (!header) {
        at = start;
        continue;
      }
      const size = Number(header[1]);
      texts.set(path, await asText(out.subarray(start, start + size)));
      at = start + size + 1;
    }
    return texts;
  }

  async list(prefix: string, at = "HEAD"): Promise<string[]> {
    // NUL-separated: a name with a quote, a backslash or a non-ASCII character comes back as it is, never C-quoted
    // (gate 30 #4).
    const out = await git(this.dir, ["ls-tree", "-r", "-z", "--name-only", at, ...(prefix ? ["--", prefix] : [])]);
    return out.split("\0").filter(Boolean);
  }

  /**
   * The author handle and time of the commit that last changed `path` (or any of `paths`), at or before `at`, and its
   * revision. Commit order decides, never the second-precision time: two commits in one second keep their order.
   */
  async lastChange(paths: string | string[], at: string): Promise<LastChange | null> {
    const list = (typeof paths === "string" ? [paths] : paths).map(safePath);
    if (!list.length) return null;
    const out = (await git(this.dir, ["log", "-1", "--format=%H%x1f%an%x1f%aI", at, "--", ...list])).trim();
    if (!out) return null;
    const [sha, author, time] = out.split("\x1f") as [string, string, string];
    return { author, at: time, rev: await this.revOf(sha) };
  }

  /** `lastChange` of each of `paths`: past a few, from one walk of the history instead of one per path. */
  async lastChanges(paths: string[], at: string): Promise<Map<string, LastChange>> {
    const found = new Map<string, LastChange>();
    const left = new Set(paths);
    if (left.size > 10) {
      const out = await git(this.dir, ["log", "--no-renames", "--name-only", "-z", "--format=%x1e%H%x1f%P%x1f%an%x1f%aI", at]);
      const shas = new Map<string, string>();
      let commit: { sha: string; author: string; at: string } | null = null;
      for (const token of out.split("\0")) {
        const m = /^\x1e([0-9a-f]+)\x1f([0-9a-f ]*)\x1f([^]*)\x1f([^\x1f]*)$/.exec(token);
        if (m) {
          // Past a merge the walk interleaves branches and no longer says which change a file holds: `git log -- <path>`
          // does. Mue itself never makes one.
          if (m[2]!.includes(" ")) break;
          commit = { sha: m[1]!, author: m[3]!, at: m[4]!.trim() };
          continue;
        }
        const path = token.replace(/^\n/, "");
        if (!commit || !left.delete(path)) continue;
        found.set(path, { author: commit.author, at: commit.at, rev: null });
        shas.set(path, commit.sha);
        if (!left.size) break;
      }
      const revs = new Map((await this.sql<{ sha: string; rev: number }[]>`
        select sha, rev from repo_revisions where repo = ${this.name} and sha = any(${[...new Set(shas.values())]})`).map((r) => [r.sha, r.rev]));
      for (const [path, sha] of shas) found.get(path)!.rev = revs.get(sha) ?? null;
    }
    for (const path of left) {
      const last = await this.lastChange(path, at);
      if (last) found.set(path, last);
    }
    return found;
  }

  /** History of every file under `folder` (ending in "/"), newest first, each commit with the files it touched there. */
  async logFiles(folder: string, limit = 30): Promise<{ sha: string; rev: number | null; author: string; at: string; message: string; paths: string[] }[]> {
    const out = await git(this.dir, ["log", `-${limit}`, "--no-renames", "--name-only", "-z", "--format=%x1e%H%x1f%an%x1f%aI%x1f%s", "--", safePath(folder.replace(/\/$/, "")) + "/"]);
    const rows = out.split("\x1e").filter((c) => c.trim()).map((c) => {
      const nl = c.indexOf("\n");
      const [sha, author, at, message] = c.slice(0, nl < 0 ? undefined : nl).split("\x1f") as [string, string, string, string];
      const paths = nl < 0 ? [] : c.slice(nl + 1).split("\0").map((x) => x.replace(/^\n/, "")).filter(Boolean);
      return { sha, author, at, message, paths };
    });
    const revs = await this.sql<{ sha: string; rev: number }[]>`select sha, rev from repo_revisions where repo = ${this.name} and sha = any(${rows.map((r) => r.sha)})`;
    return rows.map((r) => ({ ...r, rev: revs.find((x) => x.sha === r.sha)?.rev ?? null }));
  }

  /** The commit that first added `path`, and the files it deleted (a single file that became a folder). */
  async creation(path: string): Promise<{ sha: string; deleted: string[] } | null> {
    // The addition that began the file's current lifetime (gate 28 #5): the newest one, not the first ever.
    const sha = (await git(this.dir, ["log", "-1", "--diff-filter=A", "--format=%H", "--", safePath(path)])).trim();
    if (!sha) return null;
    const out = await git(this.dir, ["show", "--no-renames", "--name-status", "-z", "--format=", sha]);
    const f = out.split("\0").map((x) => x.replace(/^\n/, ""));
    const deleted: string[] = [];
    for (let i = 0; i + 1 < f.length; i += 2) if (f[i] === "D") deleted.push(f[i + 1]!);
    return { sha, deleted };
  }

  /** The newest commit that deleted `path`, with its revision, author and the files it added (a conversion adds index.md). */
  async deletion(path: string): Promise<{ sha: string; rev: number | null; author: string; added: string[] } | null> {
    const line = (await git(this.dir, ["log", "-1", "--diff-filter=D", "--format=%H%x1f%an", "--", safePath(path)])).trim();
    if (!line) return null;
    const [sha, author] = line.split("\x1f") as [string, string];
    const out = await git(this.dir, ["show", "--no-renames", "--name-status", "-z", "--format=", sha]);
    const f = out.split("\0").map((x) => x.replace(/^\n/, ""));
    const added: string[] = [];
    for (let i = 0; i + 1 < f.length; i += 2) if (f[i] === "A") added.push(f[i + 1]!);
    return { sha, rev: await this.revOf(sha), author, added };
  }

  /** The files a commit added and deleted. */
  async commitFiles(sha: string): Promise<{ added: string[]; deleted: string[] }> {
    const out = await git(this.dir, ["show", "--no-renames", "--name-status", "-z", "--format=", sha]);
    const f = out.split("\0").map((x) => x.replace(/^\n/, ""));
    const added: string[] = [], deleted: string[] = [];
    for (let i = 0; i + 1 < f.length; i += 2) (f[i] === "A" ? added : f[i] === "D" ? deleted : []).push(f[i + 1]!);
    return { added, deleted };
  }

  /** The commits after `base` that added or deleted `path`, oldest first. */
  async changesSince(path: string, base: string): Promise<string[]> {
    const from = await this.resolve(base);
    return (await git(this.dir, ["log", "--reverse", "--diff-filter=AD", "--format=%H", `${from}..HEAD`, "--", safePath(path)])).split("\n").filter(Boolean);
  }

  /** Whether a commit after `base` added or deleted `path` (a file deleted and made again there is another file). */
  /** Every deletion of a file under `prefix`, oldest first: the commit, its first parent and the path. */
  async deletionsUnder(prefix: string | null, since?: string | null): Promise<{ sha: string; parent: string; path: string }[]> {
    const range = since ? [`${await this.resolve(since)}..HEAD`] : [];
    const out = await git(this.dir, ["log", "--reverse", "--no-renames", "--diff-filter=D", "--name-only", "-z", "--format=%x01%H%x02%P", ...range, ...(prefix ? ["--", safePath(prefix.replace(/\/+$/, ""))] : [])]);
    const res: { sha: string; parent: string; path: string }[] = [];
    for (const block of out.split("\x01").slice(1)) {
      const [head, ...rest] = block.split("\0");
      const [sha, parents] = head!.split("\x02");
      const parent = (parents ?? "").trim().split(" ")[0] ?? "";
      if (!parent) continue;
      for (const p of rest.map((x) => x.replace(/^\n/, "")).filter(Boolean)) res.push({ sha: sha!, parent, path: p });
    }
    return res;
  }

  /** The newest commit before `before` that added `path`. */
  async lastAdded(path: string, before: string): Promise<string | null> {
    return (await git(this.dir, ["log", "-1", "--diff-filter=A", "--format=%H", `${before}^`, "--", safePath(path)])).trim() || null;
  }

  /** Added or deleted after `base` and before `until` (exclusive). */
  async addedOrDeletedBetween(path: string, base: string, until: string): Promise<boolean> {
    const from = await this.resolve(base);
    return (await git(this.dir, ["log", "--diff-filter=AD", "--format=%H", `${from}..${until}^`, "--", safePath(path)])).trim() !== "";
  }

  async addedOrDeletedSince(path: string, base: string): Promise<boolean> {
    const from = await this.resolve(base);
    return (await git(this.dir, ["log", "--diff-filter=AD", "--format=%H", `${from}..HEAD`, "--", safePath(path)])).trim() !== "";
  }

  async log(path: string | null, limit = 30): Promise<{ sha: string; rev: number | null; author: string; at: string; message: string }[]> {
    const args = ["log", `-${limit}`, "--format=%H%x1f%an%x1f%aI%x1f%s"];
    if (path) args.push("--", safePath(path));
    const out = await git(this.dir, args);
    const rows = out.split("\n").filter(Boolean).map((l) => {
      const [sha, author, at, message] = l.split("\x1f") as [string, string, string, string];
      return { sha, author, at, message };
    });
    const revs = await this.sql<{ sha: string; rev: number }[]>`select sha, rev from repo_revisions where repo = ${this.name} and sha = any(${rows.map((r) => r.sha)})`;
    return rows.map((r) => ({ ...r, rev: revs.find((x) => x.sha === r.sha)?.rev ?? null }));
  }

  /** The commit that last changed `path` at or before `at`, and its author's member ID (null: seed, recovery, unknown). */
  async lastWriter(path: string, at: string): Promise<{ sha: string; author_id: string | null } | null> {
    const sha = (await git(this.dir, ["log", "-1", "--format=%H", at, "--", safePath(path)])).trim();
    if (!sha) return null;
    const [r] = await this.sql<{ author_id: string | null }[]>`select author_id from repo_revisions where repo = ${this.name} and sha = ${sha}`;
    return { sha, author_id: r?.author_id ?? null };
  }

  async diff(path: string, from: string, to?: string | null): Promise<string> {
    return git(this.dir, ["diff", await this.resolve(from), await this.resolve(to), "--", safePath(path)]);
  }

  /**
   * Write files in one commit. `base` is the revision the writer read: if a file changed since,
   * a clean three-way merge keeps both edits; otherwise 409 with the current text.
   */
  /**
   * Run `fn` alone on this repo: writes, read-modify-writes and projection refreshes all go
   * through this one queue, so they apply in commit order.
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    // A commit whose projections failed to refresh (`committed` threw) leaves them stale: they catch up first, and
    // nothing runs on them until they have (gate 31 #2).
    const run = this.queue.then(async () => {
      if (this.stale) { await this.labelHead(); await this.recover?.(); this.stale = false; }
      return fn();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  write(changes: Record<string, string | null>, author: { handle: string; id: string | null }, message: string, base?: string | null, hooks: WriteHooks = {}): Promise<Written> {
    return this.exclusive(() => this.writeNow(changes, author, message, base, hooks));
  }

  /** Inside `exclusive` only. */
  async writeNow(changes: Record<string, string | null>, author: { handle: string; id: string | null }, message: string, base?: string | null, hooks: WriteHooks = {}): Promise<Written> {
    const head = await this.head();
    const baseSha = base ? await this.resolve(base) : head;
    let merged = false;
    const final: Record<string, string | null> = {};
    for (const [rawPath, text] of Object.entries(changes)) {
      const path = safePath(rawPath);
      if (baseSha === head) {
        final[path] = text;
        continue;
      }
      const [ancestor, current] = await Promise.all([this.read(path, baseSha), this.read(path, head)]);
      if (text === null) {
        // A deletion from a stale base only applies if nobody changed the file since.
        if (current !== ancestor) throw conflict("stale_base", `${path} changed since ${base}; not deleted`, { path, current: current ?? "", ...(await this.lastRevAuthor(path, head)) });
        final[path] = null;
        continue;
      }
      if (current === ancestor) {
        final[path] = text;
        continue;
      }
      if (hooks.wholeFile?.(path)) throw conflict("stale_base", `${path} changed since ${base}: it is only ever replaced whole, never merged`, { path, current: current ?? "", ...(await this.lastRevAuthor(path, head)), hint: "Reload it, reapply your change and save again." });
      const result = await (hooks.merge?.(path) ?? merge3)(ancestor ?? "", current ?? "", text);
      if (result === null) throw conflict("stale_base", `${path} changed since ${base}; merge did not apply cleanly`, { path, current: current ?? "", ...(await this.lastRevAuthor(path, head)), hint: "Reload, reapply your change and save again." });
      final[path] = result;
      merged = true;
    }
    // The changeset as merged, for the writer to complete before it is checked (pages it unlists get their IDs).
    await hooks.finalize?.(final);
    // Validate the exact bytes that will be committed (after any merge).
    for (const [path, text] of Object.entries(final)) await hooks.validate?.(path, text, async (p) => (p in final ? final[p] ?? null : this.read(p, head)));
    await hooks.validateAll?.(final);
    // Rows the write needs before its commit (a new project's), made after every check passed: undone by `abort` if
    // nothing is committed, kept once HEAD has moved (the next reindex fills them in).
    await hooks.prepare?.(final);
    const undo = async (e: unknown): Promise<never> => {
      if ((await this.head()) === head) await hooks.abort?.().catch((x) => console.error("abort:", x instanceof Error ? x.message : x));
      throw e;
    };
    try {
      for (const [path, text] of Object.entries(final)) {
        const file = `${this.dir}/${path}`;
        if (text === null) {
          await git(this.dir, ["rm", "-q", "--ignore-unmatch", "--", path]);
        } else {
          mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true });
          await Bun.write(file, text);
          await git(this.dir, ["add", "--", path]);
        }
      }
    } catch (e) {
      // A write that fails while staging (a folder where a file is, say) leaves nothing behind for the next commit to
      // pick up: the index and the files go back to HEAD (gate 30 #1).
      await this.unstage(Object.keys(final));
      return undo(e);
    }
    const staged = await git(this.dir, ["diff", "--cached", "--name-only", "-z"]).catch(undo);
    if (!staged.trim() && !hooks.allowEmpty) {
      await this.#committed(hooks, head, Object.keys(final));
      return { sha: head, rev: (await this.revOf(head)) ?? 0, merged, stored: final, committed: false };
    }
    try {
      await git(this.dir, ["-c", `user.name=${author.handle}`, "-c", `user.email=${author.handle}@mue`, "commit", "-q", ...(hooks.allowEmpty ? ["--allow-empty"] : []), "-m", message.trim() || "Update"]);
    } catch (e) {
      // A refused commit leaves nothing staged for the next writer's commit to publish (gate 31 #11).
      if ((await this.head()) === head) await this.unstage(Object.keys(final));
      return undo(e);
    }
    const sha = await this.head();
    let r: { rev: number } | undefined;
    try {
      [r] = await this.sql<{ rev: number }[]>`
        insert into repo_revisions (repo, rev, sha, author_id, message)
        select ${this.name}, coalesce(max(rev), 0) + 1, ${sha}, ${author.id}, ${message.split("\n")[0]!.slice(0, 200)} from repo_revisions where repo = ${this.name}
        returning rev`;
    } catch (e) {
      // Committed without its revision label: labelled, and the projections caught up, before the next operation
      // (gate 32 #8).
      this.stale = true;
      throw e;
    }
    await this.#committed(hooks, sha, Object.keys(final));
    return { sha, rev: r!.rev, merged, stored: final };
  }

  /** The commit's projection refresh; one that fails marks them stale, for `recover` before the next operation. */
  async #committed(hooks: WriteHooks, sha: string, paths: string[]): Promise<void> {
    try {
      await hooks.committed?.(sha, paths);
    } catch (e) {
      this.stale = true;
      throw e;
    }
  }

  /** Put `paths` back as HEAD has them, in the index and on disk: a file HEAD lacks is removed. Inside `exclusive`. */
  private async unstage(paths: string[]): Promise<void> {
    await git(this.dir, ["reset", "-q", "HEAD", "--", ...paths]).catch(() => {});
    for (const path of paths) {
      if ((await this.read(path)) !== null) await git(this.dir, ["checkout", "-q", "HEAD", "--", path]).catch(() => {});
      else try { rmSync(`${this.dir}/${path}`, { force: true }); } catch { /* a folder there: not this write's */ }
    }
  }

  /** The revision and author of the commit that last changed `path` at or before `at`: what a `stale_base` names. */
  async lastRevAuthor(path: string, at: string): Promise<{ rev: number | null; author: string | null }> {
    const last = await this.lastChange(path, at);
    return { rev: last?.rev ?? null, author: last?.author ?? null };
  }
}

export interface WriteHooks {
  /** Commit even when nothing changed (config archive: one commit per accepted revision). */
  allowEmpty?: boolean;
  /** A file only ever replaced whole: a stale base that would merge is refused instead (`stale_base`). */
  wholeFile?: (path: string) => boolean;
  /** The three-way merge for a stale base on `path` (default: `git merge-file`); null from it is a conflict. */
  merge?: (path: string) => ((base: string, ours: string, theirs: string) => Promise<string | null> | string | null) | undefined;
  /** Runs on the merged changeset before validation and may add files to it. */
  finalize?: (final: Record<string, string | null>) => Promise<void>;
  /** Throw to refuse the write; runs once, after every file's `validate`, over the exact changeset. */
  validateAll?: (final: Readonly<Record<string, string | null>>) => Promise<void>;
  /**
   * Runs once every check has passed, before anything is staged: makes what the commit needs to exist first (a new
   * project's row). `abort` undoes it when the write fails before HEAD moves; once HEAD has moved it is kept.
   */
  prepare?: (final: Readonly<Record<string, string | null>>) => Promise<void>;
  abort?: () => Promise<void>;
  /** Throw to refuse the write; `read` sees the other files of the same write first. */
  validate?: (path: string, text: string | null, read: (path: string) => Promise<string | null>) => Promise<void>;
  /** Runs inside the writer queue after the commit: projections refresh in commit order. */
  committed?: (sha: string, paths: string[]) => Promise<void>;
}

export const mergeText = (base: string, ours: string, theirs: string) => merge3(base, ours, theirs);

/** git merge-file on temp files: null when the merge conflicts. */
async function merge3(base: string, ours: string, theirs: string): Promise<string | null> {
  const dir = `${process.env["TMPDIR"] ?? "/tmp"}/mue-merge-${crypto.getRandomValues(new Uint32Array(1))[0]}`;
  mkdirSync(dir, { recursive: true });
  await Promise.all([Bun.write(`${dir}/base`, base), Bun.write(`${dir}/ours`, ours), Bun.write(`${dir}/theirs`, theirs)]);
  const p = Bun.spawn(["git", "merge-file", "-p", `${dir}/ours`, `${dir}/base`, `${dir}/theirs`], { stdout: "pipe", stderr: "ignore" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  Bun.spawn(["rm", "-rf", dir]);
  return code === 0 ? out : null;
}
