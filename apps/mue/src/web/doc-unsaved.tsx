// The Shell's "Unsaved changes in <title>" (plan r4, the session's wiring): a Docs document left while something of it
// was still unsaved, saving, failed or orphaned keeps flushing in the background; this names it on every page and links
// back to it, with the changes that failed (I4: an accepted intent is applied or shown as failed, never dropped).
import { A } from "@solidjs/router";
import { For, Show } from "solid-js";
import { docs } from "./doc-session-store.ts";

export function DocsUnsaved() {
  const rows = () => docs.s.unsavedElsewhere();
  const href = (key: string) => { const d = docs.s.doc(key); return d?.id ? `/docs?id=${encodeURIComponent(d.id)}` : `/docs?new=${encodeURIComponent(key.replace(/^new:/, ""))}`; };
  return (
    <For each={rows()}>{(r) => (
      <div class="docs-unsaved small" role="status" data-doc={r.docKey}>
        Unsaved changes in <A href={href(r.docKey)}>{r.title}</A>
        <Show when={r.failed.length}> · {r.failed.length === 1 ? "1 change was not saved" : `${r.failed.length} changes were not saved`}</Show>
      </div>
    )}</For>
  );
}
