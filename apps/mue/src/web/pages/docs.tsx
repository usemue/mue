// Docs (`/docs`): the library when no document is open (docs-library.tsx); the workspace (docs-workspace.tsx, its own
// chunk with the editor) for a Markdown document, by `?id=`, `?path=` or `?new=`; and the file view (docs-file.tsx)
// for a source file (`?new=source`, or a path that is not Markdown).
//
// The route decides which document is open (I7): opening one opens it in the session; leaving it (another route, the
// library, another document) is the session's `leave`, which commits typed header text and keeps flushing what is
// unsaved in the background. Unmounting the workspace is neither.
import { useNavigate, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createSignal, lazy, on, onCleanup, Show } from "solid-js";
import { session } from "../doc-session-store.ts";
import { DocFilePage } from "./docs-file.tsx";
import { DocsLibrary } from "./docs-library.tsx";

// No <Suspense> around it (see ProjectPlanEditor): the workspace shows its own "Loading document…".
const DocWorkspace = lazy(() => import("./docs-workspace.tsx"));

/** A path the workspace opens: Markdown, or a folder (a multi-page document). Anything else is a source file. */
const isDocument = (p: string) => p.endsWith(".md") || p.endsWith("/") || !/\.[^/]+$/.test(p);
const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");
// The library's message after a deletion ("Deleted Spring launch plan."), kept across the workspace's unmount.
const [note, setNote] = createSignal("");

export function DocsPage() {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const mode = () => (str(sp["new"]) === "source" ? "source" : sp["id"] || sp["new"] ? "doc" : !sp["path"] ? "library" : isDocument(str(sp["path"])) ? "doc" : "source");
  // The session's document for this route, opened once per route target.
  const docKey = createMemo<string | null>(() => {
    if (mode() !== "doc") return null;
    const id = str(sp["id"]), path = str(sp["path"]).replace(/\/+$/, ""), fresh = str(sp["new"]);
    if (id) return session.open({ id });
    if (fresh) {
      // `?new=doc` asks for a new one; `?new=<n>` is the one the session made (the URL is replaced with it).
      const existing = fresh === "doc" ? undefined : [...session.docs.values()].find((d) => d.isNew && (d.key === `new:${fresh}` || String(d.generation) === fresh));
      if (existing) return existing.key;
      const k = session.openNew();
      queueMicrotask(() => setSp({ new: k.replace(/^new:/, "") }, { replace: true }));
      return k;
    }
    return session.open({ path });
  });
  // Leaving a document: another one, the library, another route.
  createEffect(on(docKey, (_k, prev) => { if (prev) session.leave(session.doc(prev)?.key ?? prev); }, { defer: true }));
  onCleanup(() => { const k = docKey(); if (k) session.leave(session.doc(k)?.key ?? k); });
  const library = (msg?: string) => { setNote(msg ?? ""); navigate("/docs"); };
  createEffect(on(mode, (m, prev) => { if (prev === "library" && m !== "library") setNote(""); }, { defer: true }));
  return (
    <div class={`page config docs docs-page mode-${mode() === "library" ? "library" : "workspace"}`}>
      <Show when={mode() === "library"}>
        <DocsLibrary note={note()} error="" onOpen={(p) => setSp({ path: p, q: undefined, tag: undefined })} onNew={() => setSp({ path: undefined, q: undefined, tag: undefined, new: "doc" })} onNewSource={() => setSp({ path: undefined, q: undefined, tag: undefined, new: "source" })} />
      </Show>
      <Show when={mode() === "doc" && docKey()} keyed>{(k) => <DocWorkspace docKey={k} onLibrary={library} />}</Show>
      <Show when={mode() === "source"}><DocFilePage /></Show>
    </div>
  );
}
