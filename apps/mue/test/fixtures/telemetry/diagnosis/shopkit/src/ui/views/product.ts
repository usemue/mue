// A product page: price, options, stock, reviews and recently viewed products.
import { baseSku, findProduct, hasVariants } from "../../catalog";
import { flag } from "../../flags";
import { formatMoney, plural, stars } from "../../format";
import { available, stockLabel } from "../../inventory";
import { percentOff, unitPrice } from "../../pricing";
import { recentExcept } from "../../recent";
import { snippet } from "../../reviews";
import type { AppState } from "../../state";
import type { Product, ReviewSet } from "../../types";
import { isWished } from "../../wishlist";
import { actionButton, escapeHtml, link, list } from "../html";

function priceBlock(product: Product, state: AppState): string {
  const price = `<span class="price">${formatMoney(unitPrice(product, state.user))}</span>`;
  if (!flag("compareAtPricing") || !product.compareAt) return price;
  const off = percentOff(product.compareAt, product.price);
  return `${price} <s class="was">${formatMoney(product.compareAt)}</s> <em class="off">-${off}%</em>`;
}

function buyBlock(product: Product, state: AppState): string {
  if (!hasVariants(product)) {
    const left = available(state.stock, product.sku);
    return `<p class="stock">${escapeHtml(stockLabel(state.stock, product.sku))}</p>
${actionButton("add", "Add to cart", { sku: product.sku }, { kind: "primary", disabled: left === 0 })}`;
  }
  const options = (product.variants ?? []).map((v) => {
    const left = available(state.stock, v.sku);
    return `<li>${escapeHtml(v.label)} <span class="stock">${escapeHtml(stockLabel(state.stock, v.sku))}</span> ${actionButton("add", `Add ${v.label}`, { sku: v.sku }, { kind: "primary", disabled: left === 0 })}</li>`;
  });
  return `<ul class="variants">${options.join("")}</ul>`;
}

function reviewsBlock(set: ReviewSet | undefined): string {
  if (!set) return `<section class="reviews"><h2>Reviews</h2><p class="muted">Loading reviews…</p></section>`;
  const top = set.items[0];
  const highlight = flag("reviewSnippets") && top ? `<blockquote class="highlight">“${escapeHtml(snippet(top.body))}” — ${escapeHtml(top.author)}</blockquote>` : "";
  const items = list(
    set.items,
    (r) => `<strong>${stars(r.rating)} ${escapeHtml(r.title)}</strong> <span class="muted">by ${escapeHtml(r.author)}</span><p>${escapeHtml(r.body)}</p>`,
    "No reviews yet.",
    "reviews-list",
  );
  const summary = set.items.length > 0 ? ` <span class="muted">${set.average} average from ${plural(set.items.length, "review")}</span>` : "";
  return `<section class="reviews"><h2>Reviews${summary}</h2>${highlight}${items}</section>`;
}

function recentBlock(state: AppState, sku: string): string {
  const others = recentExcept(state.recent, sku)
    .map((s) => findProduct(s))
    .filter((p): p is Product => p !== undefined);
  if (others.length === 0) return "";
  return `<aside class="recent"><h3>Recently viewed</h3>${list(others, (p) => link(`#/product/${p.sku}`, p.name), "")}</aside>`;
}

export function renderProduct(state: AppState): string {
  const sku = state.route.params["sku"] ?? "";
  const product = findProduct(sku);
  if (!product) return `<section><h2>We could not find ${escapeHtml(sku)}</h2><p>${link("#/", "Back to the shop")}</p></section>`;
  const wished = isWished(state.wishlist, product.sku);
  return `<section class="product" data-sku="${product.sku}">
  <h2>${escapeHtml(product.name)}</h2>
  <p>${priceBlock(product, state)}</p>
  <p>${escapeHtml(product.description)}</p>
  ${buyBlock(product, state)}
  ${actionButton(wished ? "unwish" : "wish", wished ? "Saved" : "Save for later", { sku: product.sku })}
  ${reviewsBlock(state.reviews[baseSku(product.sku)])}
  ${recentBlock(state, product.sku)}
</section>`;
}
