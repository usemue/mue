// Checkout: the shipping choice, the final totals, and placing the order.
import type { Api } from "./api";
import { isEmpty } from "./cart";
import { orderFromRecord, orderRequest } from "./orders";
import { availableMethods } from "./shipping";
import type { AppState } from "./state";
import { computeTotals, type Totals } from "./totals";
import type { Address, Order, ShippingMethod } from "./types";

export function shippingAddress(state: AppState): Address | undefined {
  return state.method === "pickup" ? undefined : state.user?.address;
}

export function effectiveMethod(state: AppState): ShippingMethod {
  return availableMethods().includes(state.method) ? state.method : "standard";
}

export function checkoutTotals(state: AppState): Totals {
  return computeTotals(state.cart, { address: shippingAddress(state), method: effectiveMethod(state) });
}

export function checkoutProblems(state: AppState): string[] {
  const problems: string[] = [];
  if (!state.user) problems.push("Sign in to check out.");
  if (isEmpty(state.cart)) problems.push("Your cart is empty.");
  if (effectiveMethod(state) !== "pickup" && !state.user?.address) problems.push("Add a shipping address to your account.");
  return problems;
}

export async function submitOrder(api: Api, state: AppState): Promise<Order> {
  const user = state.user;
  if (!user) throw new Error("Checkout requires a signed-in user");
  const totals = checkoutTotals(state);
  const request = orderRequest(user, state.cart, effectiveMethod(state), totals.total, shippingAddress(state));
  return orderFromRecord(await api.submitOrder(request));
}
