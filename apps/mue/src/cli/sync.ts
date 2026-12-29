// mue sync: a working copy of the workspace files you may read, kept through the server's
// filtered file API. Each file records the revision it came from (workspace@r<n>). Push sends one
// all-or-nothing changeset with those bases: edits merge three-way or the whole push is refused.
// When both sides changed a file, pull leaves the server's version beside it as <file>.mue-remote;
// merge by hand, then `mue sync resolve <file>`.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ApiError, type Client } from "./client.ts";

interface Tracked { rev: string; hash: string }
/** `remote`: per path, the revision a pending <file>.mue-remote holds: the base its resolution starts from (gate 15 #2). */
interface State { server: string; prefix: string; files: Record<string, Tracked>; remote?: Record<string, string> }
const STATE = ".mue-sync.json";
const REMOTE = ".mue-remote";
const hash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

function load(dir: string, c: Client): State {
  if (!existsSync(`${dir}/${STATE}`)) throw new Error(`${dir} is not a mue sync working copy (mue sync checkout)`);
  const s = JSON.parse(readFileSync(`${dir}/${STATE}`, "utf8")) as State;
  // A working copy belongs to one installation.
  if (new URL(s.server).origin !== new URL(c.server).origin) throw new Error(`${dir} was checked out from ${s.server}, not ${c.server}`);
  return s;
}
const save = (dir: string, s: State) => {
  writeFileSync(`${dir}/${STATE}.tmp`, JSON.stringify(s, null, 2));
  Bun.spawnSync(["mv", `${dir}/${STATE}.tmp`, `${dir}/${STATE}`]);
};

/** Every local file, dotfiles included, except sync metadata and pending remote copies. */
function localFiles(dir: string): string[] {
  return [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].filter((p) => p !== STATE && p !== `${STATE}.tmp` && !p.endsWith(REMOTE));
}

function status(dir: string, s: State) {
  const changed: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];
  for (const p of localFiles(dir)) {
    const rec = s.files[p];
    if (!rec) added.push(p);
    else if (hash(readFileSync(`${dir}/${p}`, "utf8")) !== rec.hash) changed.push(p);
  }
  for (const p of Object.keys(s.files)) if (!existsSync(`${dir}/${p}`)) deleted.push(p);
  return { changed, added, deleted };
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(`${dir}/${path}`), { recursive: true });
  writeFileSync(`${dir}/${path}`, text);
}

export async function sync(c: Client, args: { sub: string; dir: string; path?: string; prefix?: string; message?: string }): Promise<{ text: string; ok: boolean }> {
  const { sub, dir } = args;
  if (sub === "checkout") {
    if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty`);
    mkdirSync(dir, { recursive: true });
    const t = await c.call("repo.tree", {}, undefined, { prefix: args.prefix ?? "" });
    const rev = `r${t.rev}`;
    const s: State = { server: c.server, prefix: args.prefix ?? "", files: {} };
    for (const f of t.files as { path: string }[]) {
      const d = await c.call("docs.read", {}, undefined, { path: f.path, rev });
      write(dir, f.path, d.text);
      s.files[f.path] = { rev, hash: hash(d.text) };
    }
    save(dir, s);
    return { text: `checked out ${Object.keys(s.files).length} files at workspace@${rev}`, ok: true };
  }
  const s = load(dir, c);
  const st = status(dir, s);
  if (sub === "status") {
    // Every server copy waiting, whatever became of the working file beside it (gate 18, pre-existing).
    const pending = [...new Bun.Glob(`**/*${REMOTE}`).scanSync({ cwd: dir, dot: true })].map((p) => p.slice(0, -REMOTE.length)).sort().map((p) => `C ${p} (server version in ${p}${REMOTE}; merge, then mue sync resolve)`);
    return { text: [...pending, ...st.changed.map((p) => `M ${p}`), ...st.added.map((p) => `A ${p}`), ...st.deleted.map((p) => `D ${p}`)].join("\n") || "clean", ok: true };
  }
  if (sub === "diff") {
    // Base (as checked out) against the local file.
    const p = args.path ?? "";
    const rec = s.files[p];
    if (!rec) return { text: `${p} is not tracked`, ok: false };
    const base = (await c.call("docs.read", {}, undefined, { path: p, rev: rec.rev })).text as string;
    // Its own temporary file, never one in the checkout (gate 32 #16, pre-existing).
    const tmpDir = mkdtempSync(`${process.env["TMPDIR"] ?? "/tmp"}/mue-sync-diff-`);
    const tmp = `${tmpDir}/${p.split("/").pop()}`;
    writeFileSync(tmp, base);
    const out = Bun.spawnSync(["git", "diff", "--no-index", "--", tmp, existsSync(`${dir}/${p}`) ? `${dir}/${p}` : "/dev/null"]).stdout.toString();
    rmSync(tmpDir, { recursive: true, force: true });
    return { text: out || "(no changes)", ok: true };
  }
  if (sub === "resolve") {
    // After merging by hand: the local file is now based on the server version beside it.
    const p = args.path ?? "";
    if (!existsSync(`${dir}/${p}${REMOTE}`)) return { text: `${p} has no pending server version`, ok: false };
    // Based on the revision the server copy came from, never a later one: a change made since is merged on push.
    // Tracked as that copy's bytes, so any resolution that differs from them is pushed, the original text too
    // (gate 16 #5).
    const rev = s.remote?.[p];
    if (!rev) return { text: `${p}${REMOTE} does not say which revision it holds: run mue sync pull to fetch it again, then resolve`, ok: false };
    s.files[p] = { rev, hash: hash(readFileSync(`${dir}/${p}${REMOTE}`, "utf8")) };
    if (s.remote) delete s.remote[p];
    rmSync(`${dir}/${p}${REMOTE}`);
    save(dir, s);
    return { text: `${p} resolved against workspace@${rev}; push when ready`, ok: true };
  }
  if (sub === "pull") {
    const t = await c.call("repo.tree", {}, undefined, { prefix: s.prefix });
    const rev = `r${t.rev}`;
    const mine = new Set([...st.changed, ...st.deleted, ...st.added]);
    const lines: string[] = [];
    const remote = new Set<string>();
    try {
      for (const f of t.files as { path: string }[]) {
        remote.add(f.path);
        const d = await c.call("docs.read", {}, undefined, { path: f.path, rev });
        // A server copy still waiting beside the file is a conflict not yet resolved: refreshed and given its revision,
        // the working file left as it is (gate 17 #3).
        const waiting = existsSync(`${dir}/${f.path}${REMOTE}`);
        if (mine.has(f.path) || waiting) {
          // Both sides changed (or the same new path on both): keep local bytes and base, show theirs.
          const theirsChanged = waiting || !s.files[f.path] || (await c.call("docs.read", {}, undefined, { path: f.path, rev: s.files[f.path]!.rev })).text !== d.text;
          if (theirsChanged) {
            write(dir, `${f.path}${REMOTE}`, d.text);
            (s.remote ??= {})[f.path] = rev;
            lines.push(`C ${f.path} (server version in ${f.path}${REMOTE})`);
          }
          continue;
        }
        const local = existsSync(`${dir}/${f.path}`) ? readFileSync(`${dir}/${f.path}`, "utf8") : null;
        // Changed here since the status was taken (gate 16 #1): kept, the server's copy goes beside it.
        const tracked = s.files[f.path];
        if (local !== d.text && (tracked ? local === null || hash(local) !== tracked.hash : local !== null)) {
          write(dir, `${f.path}${REMOTE}`, d.text);
          (s.remote ??= {})[f.path] = rev;
          lines.push(`C ${f.path} (changed here during the pull; server version in ${f.path}${REMOTE})`);
          continue;
        }
        if (local !== d.text) {
          write(dir, f.path, d.text);
          lines.push(`${local === null ? "A" : "U"} ${f.path}`);
        }
        s.files[f.path] = { rev, hash: hash(d.text) };
      }
      // Gone on the server (deleted or no longer readable): removed locally, unless edited here,
      // in which case it stays tracked as a conflict to settle by hand.
      for (const p of Object.keys(s.files)) {
        if (remote.has(p)) continue;
        if (st.changed.includes(p)) {
          lines.push(`C ${p} (deleted on the server, edited here: keep it with mue sync resolve after re-adding, or delete it)`);
          continue;
        }
        if (existsSync(`${dir}/${p}`) && hash(readFileSync(`${dir}/${p}`, "utf8")) !== s.files[p]!.hash) {
          lines.push(`C ${p} (deleted on the server, changed here during the pull: kept)`);
          continue;
        }
        if (existsSync(`${dir}/${p}`)) rmSync(`${dir}/${p}`);
        delete s.files[p];
        lines.push(`D ${p}`);
      }
    } finally {
      save(dir, s);
    }
    return { text: lines.join("\n") || `up to date at workspace@${rev}`, ok: !lines.some((l) => l.startsWith("C ")) };
  }
  if (sub === "push") {
    const files: Record<string, { text: string | null; base: string | null }> = {};
    for (const p of [...st.changed, ...st.added]) {
      if (existsSync(`${dir}/${p}${REMOTE}`)) return { text: `${p} has an unresolved server version (${p}${REMOTE}): merge it, then mue sync resolve ${p}`, ok: false };
      files[p] = { text: readFileSync(`${dir}/${p}`, "utf8"), base: s.files[p]?.rev ?? null };
    }
    for (const p of st.deleted) {
      if (existsSync(`${dir}/${p}${REMOTE}`)) return { text: `${p} has an unresolved server version (${p}${REMOTE}): merge it, then mue sync resolve ${p}`, ok: false };
      files[p] = { text: null, base: s.files[p]!.rev };
    }
    if (!Object.keys(files).length) return { text: "nothing to push", ok: true };
    try {
      // One changeset: all of it lands, or none of it.
      const r = await c.call("docs.batch", {}, { files, message: args.message ?? `Sync ${Object.keys(files).length} files` });
      const kept: string[] = [], typed: string[] = [];
      for (const [p, text] of Object.entries(r.files as Record<string, string | null>)) {
        const sent = files[p];
        if (!sent) {
          // A file the server added to the commit (a page this push unlisted, given its ID): taken only where there is
          // no local file, or the local one is the tracked one. Any other local file is kept, and the server's copy
          // goes beside it to resolve (gate 14 #1).
          const local = existsSync(`${dir}/${p}`) ? readFileSync(`${dir}/${p}`, "utf8") : null;
          if (text === null) continue;
          if (local === null && s.files[p]) {
            // Deleted here during the push (gate 18 #5): it stays deleted, tracked at the new revision, reported D.
            s.files[p] = { rev: `r${r.rev}`, hash: hash(text) };
            typed.push(p);
          } else if (local === null || (s.files[p] && hash(local) === s.files[p]!.hash)) {
            write(dir, p, text);
            s.files[p] = { rev: `r${r.rev}`, hash: hash(text) };
          } else {
            write(dir, `${p}${REMOTE}`, text);
            (s.remote ??= {})[p] = `r${r.rev}`;
            kept.push(p);
          }
          continue;
        }
        if (text === null) {
          delete s.files[p];
          // Made again here while its deletion was pushed: kept, untracked, reported A (gate 19, pre-existing).
          if (existsSync(`${dir}/${p}`)) typed.push(p);
        } else {
          // Merged with a newer edit, or given an ID: written back only over the bytes sent. Typed since, the local
          // file is kept and the stored copy goes beside it (gate 15 #1).
          const local = existsSync(`${dir}/${p}`) ? readFileSync(`${dir}/${p}`, "utf8") : null;
          if (text !== sent.text && local === sent.text) write(dir, p, text);
          else if (text !== sent.text) {
            write(dir, `${p}${REMOTE}`, text);
            (s.remote ??= {})[p] = `r${r.rev}`;
            kept.push(p);
          }
          else if (local !== sent.text) typed.push(p);
          s.files[p] = { rev: `r${r.rev}`, hash: hash(text) };
        }
      }
      // Typed during a push stored as sent: the newer text stays local, changed (gate 16 #7).
      const note = typed.map((p) => !existsSync(`${dir}/${p}`) ? `D ${p}: deleted here during the push; the deletion is not pushed yet` : !s.files[p] ? `A ${p}: made again here during the push; it is not pushed yet` : `M ${p}: changed here during the push; the newer text is not pushed yet`);
      if (kept.length) return { text: [`pushed ${Object.keys(files).length} files as workspace@r${r.rev}`, ...kept.map((p) => `C ${p}: ${files[p] ? "changed here during the push" : "the server added it to this commit"}; your local file is kept, the stored copy is ${p}${REMOTE} (merge, then mue sync resolve ${p})`), ...note].join("\n"), ok: false };
      return { text: [`pushed ${Object.keys(files).length} files as workspace@r${r.rev}`, ...note].join("\n"), ok: true };
    } catch (e) {
      if (e instanceof ApiError && e.code === "stale_base") return { text: `nothing pushed: ${e.message}\nrun mue sync pull, merge what it reports, then push again`, ok: false };
      throw e;
    } finally {
      save(dir, s);
    }
  }
  throw new Error("mue sync checkout|status|pull|push|diff <file>|resolve <file> [--dir <dir>] [--prefix docs/]");
}
