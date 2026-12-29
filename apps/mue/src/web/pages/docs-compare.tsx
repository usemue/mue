// Compare revisions on the Docs page (docs.diff), shared by the workspace's History and a single file's history.
import { For, Show } from "solid-js";
import { revInput } from "../doc-compare.ts";
import type { parseUnifiedDiff } from "../line-diff.ts";
import { HunkTable } from "./config-explorer.tsx";

/** Compare revisions (docs.diff) for one file, as Docs has it: From/To take any revision, typed or picked. */
export function CompareForm(props: {
  label: string; revisions: number[]; from: string; to: string; setFrom: (v: string) => void; setTo: (v: string) => void;
  onCompare: (from: string, to: string) => void; compared: { from: string; to: string } | null; onHide: () => void;
  diff: { hunks: ReturnType<typeof parseUnifiedDiff>; error: string } | undefined; name: string;
}) {
  return (
    <>
      <form class="document-compare" aria-label="Compare revisions" aria-describedby="document-compare-help" onSubmit={(e) => { e.preventDefault(); props.onCompare(revInput(props.from), revInput(props.to)); }}>
        <label>From<input required list="document-revisions" autocomplete="off" spellcheck={false} value={props.from} onInput={(e) => props.setFrom(e.currentTarget.value)} /></label>
        <label>To<input required list="document-revisions" autocomplete="off" spellcheck={false} value={props.to} onInput={(e) => props.setTo(e.currentTarget.value)} /></label>
        <datalist id="document-revisions"><For each={props.revisions}>{(r) => <option value={`r${r}`} />}</For></datalist>
        <button class="btn small">Compare</button>
        <Show when={props.compared}><button type="button" class="btn ghost small" onClick={props.onHide}>Hide changes</button></Show>
        <p id="document-compare-help" class="muted small">Compares {props.label}. Choose a suggested revision or type any revision number, such as r12.</p>
      </form>
      <Show when={props.compared}>{(k) => (
        <section class="file-diff" aria-label={`Changes from ${k().from} to ${k().to}`} aria-busy={!props.diff}>
          <header class="file-diff-head"><span class="file-diff-path">{props.name} · {k().from} → {k().to}</span></header>
          <Show when={props.diff} fallback={<p class="muted small file-diff-empty">Loading changes…</p>}>{(r) => (
            <Show when={!r().error} fallback={<p class="error file-diff-empty" role="alert">{r().error}</p>}><HunkTable hunks={r().hunks} /></Show>
          )}</Show>
        </section>
      )}</Show>
    </>
  );
}
