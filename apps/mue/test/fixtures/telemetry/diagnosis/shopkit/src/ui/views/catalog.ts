// The shop front: category filter and product cards.
import { CATEGORIES, hasVariants, listProducts } from "../../catalog";
import { flag } from "../../flags";
import { formatMoney, stars } from "../../format";
import { available, stockLabel } from "../../inventory";
import { unitPrice } from "../../pricing";
import type { AppState } from "../../state";
import type { Product } from "../../types";
import { actionButton, escapeHtml, link } from "../html";

const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  coffee: "Coffee",
  gear: "Gear",
  accessories: "Accessories",
  apparel: "Apparel",
  gifts: "Gifts",
};

export function productCard(product: Product, state: AppState): string {
  const price = unitPrice(product, state.user);
  const was = flag("compareAtPricing") && product.compareAt ? ` <s class="was">${formatMoney(product.compareAt)}</s>` : "";
  const rating = product.rating ? `<span class="stars" title="${product.rating.average} of 5">${stars(product.rating.average)}</span>` : "";
  const buy = hasVariants(product)
    ? link(`#/product/${product.sku}`, "Choose options")
    : actionButton("add", "Add to cart", { sku: product.sku }, { kind: "primary", disabled: available(state.stock, product.sku) === 0 });
  return `<article class="card" data-sku="${product.sku}">
  <h3>${link(`#/product/${product.sku}`, product.name)}</h3>
  <p class="price">${formatMoney(price)}${was}</p>
  ${rating}
  <p class="stock">${escapeHtml(stockLabel(state.stock, product.sku))}</p>
  ${buy}
</article>`;
}

function categoryBar(state: AppState): string {
  const all = actionButton("category", "All", { category: "" }, { kind: state.category === null ? "primary" : "plain" });
  const each = CATEGORIES.map((c) =>
    actionButton("category", CATEGORY_LABELS[c] ?? c, { category: c }, { kind: state.category === c ? "primary" : "plain" }),
  );
  return `<div class="categories">${[all, ...each].join(" ")}</div>`;
}

export function renderCatalog(state: AppState): string {
  const products = listProducts(state.category);
  return `<section class="catalog">
  ${categoryBar(state)}
  <div class="grid">${products.map((p) => productCard(p, state)).join("")}</div>
</section>`;
}
