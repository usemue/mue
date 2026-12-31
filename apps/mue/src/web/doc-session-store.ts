// The Docs session (doc-session.ts) for the page: one signal bumped on every change, as unsaved.ts wraps DraftStore,
// and the I/O. It sends what the session's `pump` asks for, each request with a 30 s timeout, and hands every answer
// back: a coded refusal is certain; a network error, a 5xx or a timeout is uncertain (the session asks for the receipt).
// It owns the timers: autosave 1.5 s after the last edit, an op's 30 s, the live reads when content changes. The leave
// guard's entries for every open document are registered here, once, never by a component (I5, I8: unmount, navigation
// and remount neither release nor cancel anything).
import { createEffect, createRoot, createSignal, on } from "solid-js";
import { api, ApiError, changes } from "./api.ts";
import { DocSession, docKeyOf, holdsPage, isDirty, type LaneAnswer, type Outcome, type Req } from "./doc-session.ts";
import { protectStore } from "./unsaved.ts";
import type { LeaveEntry } from "./edit-drafts.ts";

export const REQUEST_TIMEOUT_MS = 30_000;
export const AUTOSAVE = { ms: 1_500 }; // an object, so a test can shorten it

const [version, setVersion] = createSignal(0);
let scheduled = false;
export const session = new DocSession(() => Date.now(), () => {
  setVersion((n) => n + 1);
  if (!scheduled) {
    scheduled = true;
    queueMicrotask(() => { scheduled = false; flush(); });
  }
});

/** Read the session reactively: every read of `docs.s` inside a tracked scope follows its changes. */
export const docs = {
  get s(): DocSession { version(); return session; },
  version,
};

/** What came back, as the session takes it (I3): coded refusals are certain; the rest is not knowing. */
async function outcome<T>(p: Promise<T>): Promise<Outcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), REQUEST_TIMEOUT_MS); });
  try {
    return { ok: await Promise.race([p, timeout]) };
  } catch (e) {
    if (e instanceof ApiError && e.status < 500 && e.problem["code"]) return { refused: { status: e.status, ...e.problem } as never };
    return { uncertain: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

function send(req: Req): void {
  switch (req.kind) {
    case "save": void outcome(api<LaneAnswer>("docs.write", {}, req.body)).then((o) => session.deliver(req.ticket, o)); return;
    case "create": void outcome(api<LaneAnswer>("docs.create", {}, req.body)).then((o) => session.deliver(req.ticket, o)); return;
    case "meta": void outcome(api<LaneAnswer>("docs.meta", {}, req.body)).then((o) => session.deliver(req.ticket, o)); return;
    case "rename": void outcome(api<LaneAnswer>("docs.pages", {}, req.body)).then((o) => session.deliver(req.ticket, o)); return;
    case "receipt": void outcome(api<LaneAnswer>("docs.receipt", {}, undefined, { write_id: req.writeId })).then((o) => session.deliverReceipt(req.ticket, o)); return;
    case "read":
      void outcome(api("docs.document", {}, undefined, req.by as Record<string, string>)).then((o) => {
        if ("ok" in o) session.liveRead(req.docKey, req.epoch, o.ok);
        else if ("refused" in o) session.readFailed(req.docKey, req.epoch, o.refused);
        // Not knowing: read again shortly, for the same epoch only: a reopen's confirming read is never raced by a
        // retry that borrowed its epoch (gate 38 #1).
        else setTimeout(() => { const r = session.retryRead(req.docKey, req.epoch); if (r) send(r); }, 2_000);
      });
      return;
    case "op": {
      const call = req.route === "docs.pages" ? api("docs.pages", {}, req.body) : req.route === "docs.restore" ? api("docs.restore", {}, req.body) : api("docs.delete", {}, req.body);
      // Only the verb's answer, its failure or its 30 s timeout releases the lock, and only for this op's token.
      void outcome(call).then((o) => {
        if ("ok" in o) session.answerOp(req.docKey, req.opId, o.ok);
        else session.failOp(req.docKey, req.opId, "refused" in o ? String(o.refused.title ?? o.refused.code) : "The change timed out: reading the document again.");
      });
      return;
    }
  }
}

function flush(): void {
  for (const req of session.pump()) send(req);
  autosave();
}

// A lock is bounded from the moment it is taken (gate #8): drain, flush and verb together get two request timeouts.
export const LOCK_BOUND_MS = 2 * REQUEST_TIMEOUT_MS;
setInterval(() => {
  for (const doc of session.docs.values()) {
    if (doc.lock && Date.now() - doc.lock.at > LOCK_BOUND_MS) session.failOp(doc.key, doc.lock.opId, "The change took too long: reading the document again.");
  }
}, 5_000);

// Autosave: 1.5 s after a draft's last edit (by version), if it is still dirty and nothing asked to save it yet.
const timers = new Map<string, { version: number; timer: ReturnType<typeof setTimeout> }>();
function autosave(): void {
  for (const d of session.drafts.values()) {
    const t = timers.get(d.key);
    // A receipt that could not be read waits for the next edit or Mod-S (I3): the autosave never asks again by itself.
    if (!isDirty(d) || d.wantSave !== null || d.conflict || d.orphan || d.readOnly || d.receiptError) {
      if (t) { clearTimeout(t.timer); timers.delete(d.key); }
      continue;
    }
    if (t?.version === d.version) continue;
    if (t) clearTimeout(t.timer);
    const key = d.key, v = d.version;
    timers.set(key, { version: v, timer: setTimeout(() => { timers.delete(key); const now = session.draft(key); if (now && now.version === v) session.requestSave(key); }, AUTOSAVE.ms) });
  }
}

// Live: another writer's change (the content event) reads every open document again; the session keeps what is dirty.
createRoot(() => {
  createEffect(on(() => changes().n, () => {
    if (!changes().content && !changes().all) return;
    for (const r of session.liveReads()) send(r);
  }, { defer: true }));
});

/**
 * The document a URL is for (I6): `?id=` names it by its ID; `?path=` by a path the session knows (its file, folder or
 * a page), else a legacy key; `?new=<n>` a New document. A URL replace after a conversion or a first save names the
 * same document, so it is never a leave.
 */
export function docKeyOfUrl(url: URL): string | null {
  if (!url.pathname.startsWith("/docs")) return null;
  const id = url.searchParams.get("id"), path = url.searchParams.get("path"), fresh = url.searchParams.get("new");
  if (id) return docKeyOf(id, null);
  if (fresh) return [...session.docs.values()].find((d) => d.generation === Number(fresh) || d.key === `new:${fresh}`)?.key ?? `new:${fresh}`;
  if (path) {
    const clean = path.replace(/\/+$/, "");
    // A document shown deleted holds no path (option B, rule 4).
    const hit = [...session.docs.values()].find((d) => !d.deleted && !d.left && d.loaded && (d.path === clean || d.folder === clean || (!!d.folder && d.path === `${clean}/index.md`) || (!!d.folder && clean.startsWith(`${d.folder}/`) && holdsPage(d, clean))));
    return hit?.key ?? `path:${clean}`;
  }
  return null;
}

// The leave guard (unsaved.ts), registered once for the page: per document, a prompt entry (a conflict, an orphaned
// page or an untitled New document; a failed save does not prompt) and an unload-only entry (anything unsaved,
// saving, locked or failed). A committed leave that was not a discard flushes in the background (the route effect in
// the workspace calls `leave`); a confirmed discard drops exactly that document's conflicted, orphaned and untitled drafts.
protectStore(() => {
  version();
  const out: LeaveEntry[] = [];
  for (const doc of session.docs.values()) {
    const u = session.unsaved(doc.key);
    const generation = doc.generation;
    // By the document object: its key may change (a re-key) before the navigation commits.
    const leaves = (to: URL) => docKeyOfUrl(to) !== doc.key;
    if (!doc.left) {
      out.push({
        dirty: u.prompt, leaves, onDiscard: () => session.leave(doc.key, { discard: true, generation }),
        ...(u.orphans.length ? { detail: `Pages deleted by someone else, kept here until you leave: ${u.orphans.join(", ")}` } : {}),
      });
    }
    out.push({ dirty: u.unload, unloadOnly: true, leaves });
  }
  return out;
});
