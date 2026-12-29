// The cart page.
import { isEmpty } from "../../cart";
import { displayName } from "../../catalog";
import { formatMoney } from "../../format";
import { lineNet, lineTotal } from "../../pricing";
import { promoLabel } from "../../promotions";
import { alsoBought } from "../../recommendations";
import type { AppState } from "../../state";
import { amountToFreeShipping, computeTotals } from "../../totals";
import type { CartLine } from "../../types";
import { actionButton, errors, escapeHtml, input, link, list } from "../html";
import { totalsTable } from "./totals";

function lineRow(line: CartLine): string {
  const total = lineTotal(line);
  const net = lineNet(line);
  const saved = net.amount < total.amount ? ` <span class="muted">(bulk price ${formatMoney(net)})</span>` : "";
  return `<tr data-sku="${line.sku}">
  <td>${link(`#/product/${line.sku.split("-")[0] ?? line.sku}`, displayName(line.sku))}</td>
  <td>${formatMoney(line.unitPrice)}</td>
  <td class="qty" data-submit="set-qty">${input(`qty-${line.sku}`, String(line.qty), { type: "number", size: 3 })} ${actionButton("set-qty", "Update", { sku: line.sku })}</td>
  <td>${formatMoney(total)}${saved}</td>
  <td>${actionButton("remove", "Remove", { sku: line.sku }, { kind: "link" })}</td>
</tr>`;
}

function promoBlock(state: AppState): string {
  const promo = state.cart.promo;
  if (promo) {
    return `<div class="promo applied"><strong>${escapeHtml(promo.code)}</strong> ${escapeHtml(promoLabel(promo.code))} (−${formatMoney(promo.discount)}) ${actionButton("remove-promo", "Remove", {}, { kind: "link" })}</div>`;
  }
  const error = state.promoError ? `<p class="error">${escapeHtml(state.promoError)}</p>` : "";
  return `<div class="promo" data-submit="apply-promo">${input("promo", "", { label: "Promo code", size: 10 })} ${actionButton("apply-promo", "Apply")}${error}</div>`;
}

function recommendations(state: AppState): string {
  if (!state.user) return "";
  const products = alsoBought(state.cart, state.orders);
  if (products.length === 0) return "";
  return `<aside class="also"><h3>Customers also bought</h3>${list(products, (p) => `${link(`#/product/${p.sku}`, p.name)} ${formatMoney(p.price)}`, "")}</aside>`;
}

export function renderCart(state: AppState): string {
  if (isEmpty(state.cart)) {
    return `<section class="cart"><h2>Your cart is empty</h2><p>${link("#/", "Continue shopping")}</p></section>`;
  }
  const totals = computeTotals(state.cart, { address: state.user?.address, method: "standard" });
  const toFree = amountToFreeShipping(state.cart);
  return `<section class="cart">
  <h2>Your cart</h2>
  ${errors(state.formErrors)}
  <table class="lines"><thead><tr><th>Item</th><th>Price</th><th>Qty</th><th>Total</th><th></th></tr></thead>
  <tbody>${state.cart.items.map(lineRow).join("")}</tbody></table>
  ${promoBlock(state)}
  ${toFree ? `<p class="hint">Add ${formatMoney(toFree)} more for free shipping.</p>` : ""}
  ${totalsTable(totals)}
  ${actionButton("go", "Check out", { to: "#/checkout" }, { kind: "primary" })}
  ${recommendations(state)}
</section>`;
}
