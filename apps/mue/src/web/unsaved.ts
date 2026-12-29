import { useBeforeLeave, useLocation } from "@solidjs/router";
import { createEffect, createSignal, on, onCleanup } from "solid-js";
import { applyDiscards, decideLeave, DraftStore, isDirty, type DraftEntry, type DraftValue, type LeaveDecision, type LeaveEntry } from "./edit-drafts.ts";

// The edit drafts (`edit-drafts.ts`), read reactively: one signal bumped on every change.
const [version, bump] = createSignal(0);
const store = new DraftStore(() => bump((n) => n + 1));

export const drafts = {
  get<T extends DraftValue>(key: string): DraftEntry<T> | undefined { version(); return store.get<T>(key); },
  list(...prefixes: string[]): DraftEntry[] { version(); return store.list(...prefixes); },
  open: store.open.bind(store),
  update: store.update.bind(store),
  discard: store.discard.bind(store),
  beginSave: store.beginSave.bind(store),
  finishSave: store.finishSave.bind(store),
};

/** A page's drafts as the guard sees them: each with its own dirty state and its own rule for what leaves it. */
type Scope = () => LeaveEntry[];
const [scopes, setScopes] = createSignal<Scope[]>([]);

/** Registers a page's drafts (once, in the page body; rows register nothing). Store-backed entries carry their key and
 *  generation, so a navigation that leaves them discards them once it commits. */
export function protectDrafts(scope: Scope) {
  setScopes((all) => [...all, scope]);
  onCleanup(() => setScopes((all) => all.filter((s) => s !== scope)));
}

/** A store's drafts, registered once for the life of the page (the Docs session's): no component owns them. */
export function protectStore(scope: Scope) {
  setScopes((all) => [...all, scope]);
}

/** A page's own (unkeyed) draft: prompts when a navigation leaves it dirty. */
export function protectDraft(dirty: () => boolean, leaves: LeaveEntry["leaves"]) {
  protectDrafts(() => [{ dirty: dirty(), leaves }]);
}

/** The store's drafts a page owns, each with its leave rule. */
export function storeScope(owns: (key: string) => boolean, leaves: (e: DraftEntry) => LeaveEntry["leaves"]): Scope {
  return () => drafts.list().filter((e) => owns(e.key)).map((e) => ({ key: e.key, generation: e.generation, dirty: isDirty(e.value), leaves: leaves(e) }));
}

/**
 * The one guard, owned by the Shell (never disposed by a route change). It prompts when a navigation leaves a dirty
 * draft; when the navigation goes ahead it captures the drafts it leaves (key and generation) and discards exactly those
 * after the location commits, even if their page is gone by then. It holds the unload prompt while any draft is dirty.
 */
export function useDraftNavigationGuard() {
  const loc = useLocation();
  let pending: LeaveDecision["discard"] = [];
  let callbacks: LeaveDecision["onDiscard"] = [];
  useBeforeLeave((e) => {
    if (e.defaultPrevented) return;
    const history = typeof e.to === "number";
    const to = new URL(history ? location.href : String(e.to), location.origin);
    const from = new URL(e.from.pathname + e.from.search, location.origin);
    const entries = scopes().flatMap((s) => s());
    const d = decideLeave(entries, to, from, history);
    // The prompt names what it would discard (the Docs session's orphaned pages, `detail`).
    const detail = entries.filter((x) => x.dirty && !x.unloadOnly && x.leaves(to, from, history)).map((x) => x.detail).filter(Boolean).join("\n");
    if (d.prompt && !confirm(detail ? `Discard your unsaved changes?\n\n${detail}` : "Discard your unsaved changes?")) return e.preventDefault();
    pending = [...pending, ...d.discard];
    callbacks = [...callbacks, ...d.onDiscard];
  });
  createEffect(on(() => loc.pathname + loc.search, () => {
    const committed = pending, run = callbacks;
    pending = [];
    callbacks = [];
    applyDiscards(store, committed, run);
  }, { defer: true }));
  createEffect(() => {
    version();
    if (!store.anyDirty() && !scopes().some((s) => s().some((d) => d.dirty))) return;
    const unload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", unload);
    onCleanup(() => window.removeEventListener("beforeunload", unload));
  });
}
