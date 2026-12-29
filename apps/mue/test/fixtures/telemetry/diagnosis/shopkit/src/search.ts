// Catalog search: tokenized matching over names, tags and descriptions, then sorting.
import { PRODUCTS } from "./catalog";
import type { Product } from "./types";

export type SortKey = "relevance" | "price" | "rating" | "name";

export const SORT_KEYS: readonly SortKey[] = ["relevance", "price", "rating", "name"];

export function isSortKey(value: string): value is SortKey {
  return (SORT_KEYS as readonly string[]).includes(value);
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

export interface Hit {
  readonly product: Product;
  readonly score: number;
}

function scoreProduct(product: Product, tokens: readonly string[]): number {
  const name = tokenize(product.name);
  const tags = product.tags.flatMap(tokenize);
  const description = tokenize(product.description);
  let score = 0;
  for (const token of tokens) {
    if (name.some((t) => t.startsWith(token))) score += 5;
    if (tags.includes(token)) score += 3;
    if (description.includes(token)) score += 1;
  }
  return score;
}

export function searchProducts(query: string, catalog: readonly Product[] = PRODUCTS): Hit[] {
  const tokens = tokenize(query);
  if (tokens.length === 0) return catalog.map((product) => ({ product, score: 0 }));
  return catalog
    .map((product) => ({ product, score: scoreProduct(product, tokens) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score);
}

export function sortProducts(hits: readonly Hit[], key: SortKey): Product[] {
  const products = hits.map((hit) => hit.product);
  switch (key) {
    case "relevance":
      return products;
    case "price":
      return [...products].sort((a, b) => a.price.amount - b.price.amount);
    case "rating":
      return [...products].sort((a, b) => (b.rating?.average ?? 0) - (a.rating?.average ?? 0));
    case "name":
      return [...products].sort((a, b) => a.name.localeCompare(b.name));
  }
}

export function suggestions(query: string, limit = 5): string[] {
  const prefix = query.trim().toLowerCase();
  if (prefix.length < 2) return [];
  const tags = new Set(PRODUCTS.flatMap((p) => p.tags));
  return [...tags].filter((tag) => tag.startsWith(prefix)).sort().slice(0, limit);
}
