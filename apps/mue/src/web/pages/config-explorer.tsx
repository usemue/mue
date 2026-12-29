import { createMemo, For, Show } from "solid-js";
import type { TreeFolder } from "../config-tree.ts";
import { diffLines, diffStats, hunks, type Hunk } from "../line-diff.ts";
import { Icon } from "../icons.tsx";

const baseName = (file: string) => file.slice(file.lastIndexOf("/") + 1);
const extension = (file: string) => (file.includes(".") ? file.slice(file.lastIndexOf(".") + 1).toLowerCase() : "");

/** A file-type badge like an editor's explorer shows: YAML, Markdown, anything else. */
export function FileGlyph(props: { file: string }) {
  const ext = () => extension(props.file);
  return <span class={`tree-glyph ext-${ext() === "yml" ? "yaml" : ext() || "none"}`} aria-hidden="true">{ext() === "md" ? "M↓" : ext() === "yaml" || ext() === "yml" ? "{}" : "·"}</span>;
}

export type TreeProps = {
  folder: TreeFolder;
  current: string;
  /** The file being edited with unsaved changes, marked like a modified file. */
  modified: string;
  isOpen: (folder: string) => boolean;
  toggle: (folder: string) => void;
  open: (file: string) => void;
  disabled: boolean;
  depth?: number;
};

/** Folders and files nested like VS Code's explorer: chevrons, indent guides, one row per entry. */
export function ConfigTree(props: TreeProps) {
  const depth = () => props.depth ?? 0;
  return (
    <ul class="tree-level" classList={{ nested: depth() > 0 }} style={{ "--depth": depth() }}>
      <For each={props.folder.folders}>{(f) => (
        <li>
          <button type="button" class="tree-row tree-folder" aria-expanded={props.isOpen(f.path)} title={f.path} onClick={() => props.toggle(f.path)}>
            <span class="tree-chevron" aria-hidden="true"><Icon name="chevron" /></span>
            <span class="tree-name">{f.name}</span>
          </button>
          <Show when={props.isOpen(f.path)}><ConfigTree {...props} folder={f} depth={depth() + 1} /></Show>
        </li>
      )}</For>
      <For each={props.folder.files}>{(file) => (
        <li>
          <button type="button" class="tree-row tree-file" classList={{ on: props.current === file }} disabled={props.disabled} aria-current={props.current === file ? "page" : undefined} aria-label={file} title={file} onClick={() => props.open(file)}>
            <FileGlyph file={file} />
            <span class="tree-name">{baseName(file)}</span>
            <Show when={props.modified === file}><span class="tree-badge modified" title="Unsaved changes">M</span></Show>
          </button>
        </li>
      )}</For>
    </ul>
  );
}

export function DiffStat(props: { before: string | null; after: string | null }) {
  const s = createMemo(() => diffStats(diffLines(props.before ?? "", props.after ?? "")));
  return <span class="diff-stat small" aria-label={`${s().added} lines added, ${s().removed} removed`}><span class="diff-plus">+{s().added}</span> <span class="diff-minus">−{s().removed}</span></span>;
}

/** One file's change as `git diff` shows it: a header, then hunks of context, removals and additions. */
export function FileDiff(props: { path: string; before: string | null; after: string | null }) {
  const lines = createMemo(() => diffLines(props.before ?? "", props.after ?? ""));
  const parts = createMemo(() => hunks(lines()));
  const status = () => (props.after === null ? "deleted" : props.before === null ? "added" : "modified");
  return (
    <section class="file-diff" aria-label={`${status()} ${props.path}`}>
      <header class="file-diff-head">
        <span class={`diff-status ${status()}`} title={status()}>{status() === "added" ? "A" : status() === "deleted" ? "D" : "M"}</span>
        <span class="file-diff-path">{props.path}</span>
        <DiffStat before={props.before} after={props.after} />
      </header>
      <HunkTable hunks={parts()} />
    </section>
  );
}

/** Hunks as `git diff` shows them: line numbers on both sides, context, removals and additions. */
export function HunkTable(props: { hunks: Hunk[] }) {
  return (
    <Show when={props.hunks.length} fallback={<p class="muted small file-diff-empty">No changes.</p>}>
      <div class="diff-scroll">
        <table class="diff-table">
          <For each={props.hunks}>{(h) => (
            <tbody>
              <tr class="diff-hunk"><td colspan="3">@@ −{h.oldStart},{h.oldLines} +{h.newStart},{h.newLines} @@</td></tr>
              <For each={h.lines}>{(l) => (
                <tr class={`diff-line ${l.kind}`}>
                  <td class="diff-num">{l.old ?? ""}</td>
                  <td class="diff-num">{l.new ?? ""}</td>
                  <td class="diff-code"><span class="diff-sign" aria-hidden="true">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span><span class="sr-only">{l.kind === "add" ? "Added: " : l.kind === "del" ? "Removed: " : ""}</span>{l.text}</td>
                </tr>
              )}</For>
            </tbody>
          )}</For>
        </table>
      </div>
    </Show>
  );
}
