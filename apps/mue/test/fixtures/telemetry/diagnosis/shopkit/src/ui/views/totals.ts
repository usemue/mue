// The totals table shared by the cart and checkout pages.
import { formatMoney } from "../../format";
import type { Totals } from "../../totals";
import { escapeHtml } from "../html";

export function totalsTable(totals: Totals, taxLabel = "Tax"): string {
  const row = (label: string, value: string, cls = "") => `<tr${cls ? ` class="${cls}"` : ""}><th>${escapeHtml(label)}</th><td>${value}</td></tr>`;
  const rows = [row("Subtotal", formatMoney(totals.subtotal))];
  if (totals.discount.amount > 0) rows.push(row("Discount", `-${formatMoney(totals.discount)}`, "discount"));
  rows.push(row("Shipping", totals.shipping ? (totals.shipping.amount === 0 ? "Free" : formatMoney(totals.shipping)) : "Calculated at checkout"));
  if (totals.tax) rows.push(row(taxLabel, formatMoney(totals.tax)));
  rows.push(row("Total", `<strong>${formatMoney(totals.total)}</strong>`, "total"));
  return `<table class="totals">${rows.join("")}</table>`;
}
