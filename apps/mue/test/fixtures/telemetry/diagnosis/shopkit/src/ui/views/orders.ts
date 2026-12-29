// Order history and order details.
import { displayName } from "../../catalog";
import { formatAddress, formatDate, formatMoney, plural } from "../../format";
import { destinationLabel, findOrder, statusLabel } from "../../orders";
import { lineTotal } from "../../pricing";
import type { AppState } from "../../state";
import type { Order } from "../../types";
import { actionButton, escapeHtml, link, list } from "../html";

function orderRow(order: Order): string {
  return `${link(`#/orders/${order.id}`, order.id)} · ${formatDate(order.placedAt)} · ${plural(order.items.length, "item")} · ${formatMoney(order.total)} · ${escapeHtml(statusLabel(order))} · ${escapeHtml(destinationLabel(order))}`;
}

export function renderOrders(state: AppState): string {
  return `<section class="orders"><h2>Your orders</h2>${list(state.orders, orderRow, "You have not ordered anything yet.")}</section>`;
}

export function renderOrder(state: AppState): string {
  const id = state.route.params["id"] ?? "";
  const order = findOrder(state.orders, id);
  if (!order) return `<section><h2>Order ${escapeHtml(id)} not found</h2><p>${link("#/orders", "All orders")}</p></section>`;
  const lines = order.items
    .map((l) => `<tr><td>${escapeHtml(displayName(l.sku))}</td><td>${l.qty}</td><td>${formatMoney(lineTotal(l))}</td></tr>`)
    .join("");
  const destination = order.shipTo ? escapeHtml(formatAddress(order.shipTo)) : escapeHtml(destinationLabel(order));
  return `<section class="order">
  <h2>Order ${escapeHtml(order.id)}</h2>
  <p>${formatDate(order.placedAt)} · ${escapeHtml(statusLabel(order))}</p>
  <table class="lines"><tbody>${lines}</tbody></table>
  <p>Total <strong>${formatMoney(order.total)}</strong></p>
  <p>${destination}</p>
  ${actionButton("reorder", "Buy again", { id: order.id })}
  <p>${link("#/orders", "All orders")}</p>
</section>`;
}
