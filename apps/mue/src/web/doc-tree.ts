// The workspace's page tree as a Solid store reconciled by file (I8): a read that brings the same pages back (a new
// array, new objects) changes only what changed, so a row, its open menu and its rename input survive it.
import { createEffect } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import type { PageNode } from "../domain/doc-pages.ts";

/** How a read updates the tree: every row kept by its file, only what changed set. */
export const PAGE_RECONCILE = { key: "file", merge: false } as const;
export const reconcilePages = (pages: PageNode[]) => reconcile(pages, PAGE_RECONCILE);

/** A store of `source()`'s page tree, each row kept by its file across reads. */
export function createPageTree(source: () => PageNode[]): PageNode[] {
  const [tree, setTree] = createStore<PageNode[]>([]);
  createEffect(() => setTree(reconcilePages(source())));
  return tree;
}
