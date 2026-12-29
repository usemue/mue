// Everything the cart and checkout pages show at the bottom.
import { compareMoney, subtractMoney, sumMoney, zero, type Money } from "./money";
import { subtotal } from "./pricing";
import { freeShipping } from "./promotions";
import { FREE_SHIPPING_OVER, quoteShipping } from "./shipping";
import { taxFor } from "./tax";
import type { Address, Cart, ShippingMethod } from "./types";

export interface Totals {
  readonly subtotal: Money;
  readonly discount: Money;
  readonly shipping: Money | null;
  readonly tax: Money | null;
  readonly total: Money;
}

export interface TotalsInput {
  readonly address?: Address | undefined;
  readonly method: ShippingMethod;
}

export function computeTotals(cart: Cart, input: TotalsInput): Totals {
  const sub = subtotal(cart);
  const discount = cart.promo ? cart.promo.discount : zero(cart.currency);
  const discounted = subtractMoney(sub, discount);
  let shipping: Money | null = null;
  if (input.method === "pickup" || freeShipping(cart) || compareMoney(discounted, FREE_SHIPPING_OVER) >= 0) {
    shipping = zero(cart.currency);
  } else if (input.address) {
    shipping = quoteShipping(cart, input.address, input.method).cost;
  }
  const tax = input.address ? taxFor(discounted, input.address) : null;
  const total = sumMoney([discounted, shipping ?? zero(cart.currency), tax ?? zero(cart.currency)], cart.currency);
  return { subtotal: sub, discount, shipping, tax, total };
}

export function amountToFreeShipping(cart: Cart): Money | null {
  const sub = subtotal(cart);
  const missing = subtractMoney(FREE_SHIPPING_OVER, sub);
  return missing.amount > 0 ? missing : null;
}
