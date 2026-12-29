// I8: the page tree is a store reconciled by file, so a row survives a read that brings it back as a new object.
import { expect, test } from "bun:test";
// Solid's browser build (bun resolves "solid-js" to the server build, which keeps no identity).
// @ts-expect-error: the dist build has no declarations of its own; it is the same API as "solid-js/store".
import { createStore as createStoreAny, reconcile as reconcileAny } from "solid-js/store/dist/store.js";
import type { createStore as CreateStore, reconcile as Reconcile } from "solid-js/store";
const createStore = createStoreAny as typeof CreateStore, reconcile = reconcileAny as typeof Reconcile;
import type { PageNode } from "../src/domain/doc-pages.ts";
import { PAGE_RECONCILE } from "../src/web/doc-tree.ts";

const reconcilePages = (pages: PageNode[]) => reconcile(pages, PAGE_RECONCILE);

const node = (file: string, title: string, pages: PageNode[] = []): PageNode => ({ path: `docs/d/${file}`, file, title, missing: false, text: "", pages });

test("a read that brings the same pages back keeps each row's object; a renamed page changes only its title", () => {
  const [tree, setTree] = createStore<PageNode[]>([]);
  setTree(reconcilePages([node("a.md", "A"), node("b.md", "B", [node("b/c.md", "C")])]));
  const first = tree[0], child = tree[1]!.pages[0];
  setTree(reconcilePages([node("a.md", "A"), node("b.md", "B renamed", [node("b/c.md", "C")])]));
  expect(tree[0]).toBe(first);
  expect(tree[1]!.pages[0]).toBe(child);
  expect(tree[1]!.title).toBe("B renamed");
  setTree(reconcilePages([node("b.md", "B renamed", [node("b/c.md", "C")]), node("a.md", "A")]));
  expect(tree[1]).toBe(first);
});
