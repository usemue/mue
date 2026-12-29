// The checkout page.
import { checkoutProblems, checkoutTotals, effectiveMethod, shippingAddress } from "../../checkout";
import { displayName } from "../../catalog";
import { flag } from "../../flags";
import { formatAddress, formatDays, plural } from "../../format";
import { pointsFor } from "../../loyalty";
import { availableMethods, methodLabel, quoteShipping } from "../../shipping";
import type { AppState } from "../../state";
import { taxLabel } from "../../tax";
import { actionButton, errors, escapeHtml, link } from "../html";
import { totalsTable } from "./totals";

const PICKUP_COUNTER = { line1: "88 Market St", city: "Portland", region: "OR", postal: "97204", country: "US" } as const;

function methodChoices(state: AppState): string {
  const current = effectiveMethod(state);
  const address = state.user?.address;
  return availableMethods()
    .map((method) => {
      const eta = address || method === "pickup" ? ` <span class="muted">${formatDays(quoteShipping(state.cart, address ?? PICKUP_COUNTER, method).days)}</span>` : "";
      return actionButton("ship-method", `${current === method ? "● " : "○ "}${methodLabel(method)}`, { method }, { kind: "plain" }) + eta;
    })
    .join("<br>");
}

export function renderCheckout(state: AppState): string {
  const address = shippingAddress(state);
  const totals = checkoutTotals(state);
  const problems = checkoutProblems(state);
  const items = state.cart.items.map((l) => `<li>${l.qty} × ${escapeHtml(displayName(l.sku))}</li>`).join("");
  const shipTo = effectiveMethod(state) === "pickup"
    ? `<p>Pick up at ${escapeHtml(formatAddress(PICKUP_COUNTER))}</p>`
    : address
      ? `<p>Ship to ${escapeHtml(formatAddress(address))}</p>`
      : `<p class="error">No shipping address. ${link("#/account", "Add one")}</p>`;
  const points = flag("loyaltyPoints") ? `<p class="points">You will earn ${plural(pointsFor(totals.total, state.user), "point")}.</p>` : "";
  return `<section class="checkout">
  <h2>Checkout</h2>
  ${errors(state.formErrors)}
  <ul class="summary">${items}</ul>
  <h3>Delivery</h3>
  ${methodChoices(state)}
  ${shipTo}
  ${totalsTable(totals, address ? taxLabel(address) : "Tax")}
  ${points}
  ${actionButton("place-order", "Place order", {}, { kind: "primary", disabled: problems.length > 0 })}
</section>`;
}
