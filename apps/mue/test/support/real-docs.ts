// The model test's real server (plan r4, step 5): the same `Docs` interface as the fake, over the in-process HTTP app
// on a temporary repo with the real writeDoc and verbs, so twenty seeds hold the fake to the server. The user is ada,
// the other writer claude (shown as "maya" in the log, like the fake's), and each seed works under its own prefix.
import type { Actor } from "../../src/domain/access.ts";
import { flatFiles, pageEntries, parseDoc } from "../../src/domain/doc-pages.ts";
import { Problem } from "../../src/domain/problem.ts";
import { ROUTES } from "../../src/schema/routes.ts";
import { createSession } from "../../src/server/auth.ts";
import * as content from "../../src/server/content.ts";
import { makeCtx, type Ctx } from "../../src/server/context.ts";
import * as verbs from "../../src/server/doc-verbs.ts";
import { buildApp } from "../../src/server/http.ts";
import type { CommitInfo, Docs, Result } from "./fake-docs.ts";

export async function realDocs(ctx: Ctx, me: Actor, other: Actor, prefix: string, files: Record<string, string>): Promise<Docs> {
  const app = buildApp(ctx);
  const token = await createSession(ctx, me.memberId, "cli");
  const repo = await content.workspace(ctx);
  // The seed's files straight into git (a legacy file keeps no ID, the duplicate IDs stay), then the projection.
  await repo.write(files, { handle: "seed", id: null }, `Seed ${prefix}`);
  // A restart's reindex puts them in the projection (doc_index), as after a sync from before v2.
  await content.workspace(makeCtx(ctx.sql, ctx.dataDir, "http://test"));
  const created = new Map<string, number>();
  const call = async (route: string, body: Record<string, any>): Promise<Result> => {
    const r = ROUTES.find((x) => x.id === route)!;
    const query = r.method === "GET" ? `?${new URLSearchParams(Object.entries(body).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))}` : "";
    const res = await app.fetch(new Request(`http://test${r.path}${query}`, {
      method: r.method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(r.method === "GET" ? {} : { body: JSON.stringify(body) }),
    }));
    const json = JSON.parse(await res.text());
    if (res.status >= 400) return { refused: json };
    if (route === "docs.create" && !json.replayed) {
      created.set(body["create_key"], (created.get(body["create_key"]) ?? 0) + 1);
    }
    return { ok: json };
  };
  const quiet = async <T>(f: () => Promise<T>): Promise<T | null> => f().catch((e) => { if (e instanceof Problem) return null; throw e; });
  const mine = (p: string) => p.startsWith(`docs/${prefix}`);
  return {
    call,
    other: {
      edit: (path, fn) => quiet(async () => {
        const t = await repo.read(path);
        if (t === null) return null;
        return (await content.writeDoc(ctx, other, { path, text: fn(t), base_rev: "HEAD" })).rev;
      }),
      convert: (path) => quiet(async () => {
        const d = await content.readDocument(ctx, other, path);
        if (d.folder) return null;
        return (await verbs.changePages(ctx, other, { path, change: { op: "add", title: "Maya page" }, bases: { [path.split("/").pop()!]: d.rev } })).rev;
      }),
      deletePage: (index, file) => quiet(async () => {
        const d = await content.readDocument(ctx, other, index);
        // Every file it deletes: the page and its subtree in the manifest.
        const all = flatFiles(pageEntries(d.meta));
        return (await verbs.changePages(ctx, other, { path: index, change: { op: "delete", file }, bases: Object.fromEntries(all.map((f) => [f, d.rev])) })).rev;
      }),
      deleteDoc: (index) => quiet(async () => {
        const t = await repo.read(index);
        if (t === null) return null;
        const folder = content.isDocumentIndex(index, t) ? index.slice(0, -"/index.md".length) : null;
        const paths = folder ? [index, ...flatFiles(pageEntries(parseDoc(index, t).meta)).map((x) => `${folder}/${x}`)] : [index];
        // At the current revision (a numeric one: writeBatch takes no "HEAD"), so the delete really runs (gate 8 #6).
        const rev = `r${await repo.revOf(await repo.head())}`;
        return (await content.writeBatch(ctx, other, { files: Object.fromEntries(paths.map((p) => [p, { text: null, base: rev }])) })).rev;
      }),
      reuse: (path, text) => quiet(async () => {
        if ((await repo.read(path)) === null) return null;
        await content.deleteDoc(ctx, other, path);
        // Made again at the old path: another document, with its own new ID.
        return (await content.writeDoc(ctx, other, { path, text })).rev;
      }),
      addPage: (index, title) => quiet(async () => (await verbs.changePages(ctx, other, { path: index, change: { op: "add", title } })).rev),
      recreate: (path, text) => quiet(async () => {
        if ((await repo.read(path)) === null) return null;
        const rev = `r${await repo.revOf(await repo.head())}`;
        await content.writeBatch(ctx, other, { files: { [path]: { text: null, base: rev } } });
        return (await content.writeBatch(ctx, other, { files: { [path]: { text, base: null } } })).rev;
      }),
      moveFolder: (from, to) => quiet(async () => {
        const inside = (await repo.list(`${from}/`));
        if (!inside.length || (await repo.list(`${to}/`)).length) return null;
        const rev = `r${await repo.revOf(await repo.head())}`;
        const files: Record<string, { text: string | null; base: string | null }> = {};
        for (const p of inside) { files[p] = { text: null, base: rev }; files[`${to}/${p.slice(from.length + 1)}`] = { text: (await repo.read(p))!, base: null }; }
        return (await content.writeBatch(ctx, other, { files })).rev;
      }),
      move: (from, to) => quiet(async () => {
        const t = await repo.read(from);
        if (t === null || (await repo.read(to)) !== null || (await content.documentOf(from, (q) => repo.read(q)))) return null;
        const rev = `r${await repo.revOf(await repo.head())}`;
        return (await content.writeBatch(ctx, other, { files: { [from]: { text: null, base: rev }, [to]: { text: t, base: null } } })).rev;
      }),
    },
    async head() {
      const out = new Map<string, string>();
      for (const p of (await repo.list("docs/")).filter(mine)) out.set(p, (await repo.read(p))!);
      return out;
    },
    textAt: (path, rev) => repo.read(path, `r${rev}`).catch(() => null),
    async log(): Promise<CommitInfo[]> {
      const rows = (await repo.log(null, 2000)).reverse();
      const out: CommitInfo[] = [];
      for (const r of rows) {
        if (r.rev === null) continue;
        const files = (await Bun.$`git -C ${repo.dir} show --no-renames --name-only --format= ${r.sha}`.quiet().text()).split("\n").filter((p) => p && mine(p));
        if (!files.length) continue;
        const m = r.message;
        const kind = m.startsWith("Edit the title") ? "meta" : m.startsWith("Rename") ? "rename" : m.startsWith("Restore") ? "restore" : m.startsWith("Delete page") ? "delete-page" : m.startsWith("Delete ") ? "delete-document" : m.startsWith("Create") ? "create" : m.startsWith("Make") ? "convert" : "save";
        out.push({ rev: r.rev, author: r.author === "ada" ? "me" : r.author === "claude" ? "maya" : r.author, kind, paths: files });
      }
      return out;
    },
    createdPerKey: () => created,
  };
}
