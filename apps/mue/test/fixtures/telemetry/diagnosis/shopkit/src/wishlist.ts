// The wishlist: products saved for later.
import type { WishRecord } from "./api";
import { findProduct } from "./catalog";
import type { Product, WishItem } from "./types";

export function wishFromRecord(record: WishRecord): WishItem {
  return { sku: record.product_sku, addedAt: Date.parse(record.added_at) };
}

export function isWished(list: readonly WishItem[], sku: string): boolean {
  return list.some((item) => item.sku === sku);
}

export function addWish(list: readonly WishItem[], sku: string, now: number): WishItem[] {
  return isWished(list, sku) ? [...list] : [{ sku, addedAt: now }, ...list];
}

export function removeWish(list: readonly WishItem[], sku: string): WishItem[] {
  return list.filter((item) => item.sku !== sku);
}

export interface WishEntry {
  readonly item: WishItem;
  readonly product: Product;
}

export function wishEntries(list: readonly WishItem[]): WishEntry[] {
  const entries: WishEntry[] = [];
  for (const item of list) {
    const product = findProduct(item.sku);
    if (product) entries.push({ item, product });
  }
  return entries;
}
