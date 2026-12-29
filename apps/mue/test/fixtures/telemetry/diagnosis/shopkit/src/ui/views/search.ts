// Search results with sorting.
import { flag } from "../../flags";
import { formatMoney, plural } from "../../format";
import { unitPrice } from "../../pricing";
import { searchProducts, SORT_KEYS, sortProducts } from "../../search";
import type { AppState } from "../../state";
import { actionButton, escapeHtml, input, link, list } from "../html";

const SORT_LABELS = { relevance: "Best match", price: "Price", rating: "Rating", name: "Name" } as const;

export function renderSearch(state: AppState): string {
  const query = state.route.query["q"] ?? "";
  const hits = searchProducts(query);
  const products = sortProducts(hits, state.sort);
  const sortBar = SORT_KEYS.map((key) =>
    actionButton("sort", SORT_LABELS[key], { key }, { kind: state.sort === key ? "primary" : "plain" }),
  ).join(" ");
  const heading = query ? `${plural(products.length, "result")} for “${escapeHtml(query)}”` : "All products";
  const results = list(
    products,
    (p) => {
      const was = flag("compareAtPricing") && p.compareAt ? ` <s>${formatMoney(p.compareAt)}</s>` : "";
      return `${link(`#/product/${p.sku}`, p.name)} <span class="price">${formatMoney(unitPrice(p, state.user))}${was}</span>`;
    },
    "Nothing matches that search.",
  );
  return `<section class="search">
  <div class="search-box" data-submit="search">${input("q", query, { label: "Search" })} ${actionButton("search", "Search", {}, { kind: "primary" })}</div>
  <div class="sort">Sort by ${sortBar}</div>
  <h2>${heading}</h2>
  ${results}
</section>`;
}
