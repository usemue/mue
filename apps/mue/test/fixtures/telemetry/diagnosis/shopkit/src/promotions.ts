// Promo codes: a percentage off, an amount off, or free shipping.
import { formatMoney } from "./format";
import { money, percentOf, zero, minMoney, type Money } from "./money";
import { subtotal } from "./pricing";
import type { AppliedPromo, Cart } from "./types";

export type PromoKind = "percent" | "amount" | "shipping";

export interface Promo {
  readonly code: string;
  readonly kind: PromoKind;
  /** Percent for "percent", cents for "amount", unused for "shipping". */
  readonly value: number;
  readonly minSubtotal?: Money;
  readonly label: string;
}

const PROMOS: readonly Promo[] = [
  { code: "SAVE10", kind: "percent", value: 10, minSubtotal: money(2000), label: "10% off orders over $20" },
  { code: "WELCOME5", kind: "amount", value: 500, label: "$5 off your first order" },
  { code: "SHIPFREE", kind: "shipping", value: 0, minSubtotal: money(3000), label: "Free shipping over $30" },
  { code: "BEANS15", kind: "percent", value: 15, minSubtotal: money(5000), label: "15% off orders over $50" },
];

export type PromoCheck = { readonly ok: true; readonly promo: Promo } | { readonly ok: false; readonly reason: string };

export function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

export function findPromo(code: string): Promo | undefined {
  const wanted = normalizeCode(code);
  return PROMOS.find((p) => p.code === wanted);
}

export function checkPromo(code: string, sub: Money): PromoCheck {
  if (normalizeCode(code) === "") return { ok: false, reason: "Enter a code." };
  const promo = findPromo(code);
  if (!promo) return { ok: false, reason: `${normalizeCode(code)} is not a valid code.` };
  if (promo.minSubtotal && sub.amount < promo.minSubtotal.amount) {
    return { ok: false, reason: `${promo.code} needs a subtotal of ${formatMoney(promo.minSubtotal)}.` };
  }
  return { ok: true, promo };
}

export function promoDiscount(promo: Promo, sub: Money): Money {
  let discount: Money;
  if (promo.kind === "percent") discount = percentOf(sub, promo.value);
  else if (promo.kind === "amount") discount = minMoney(money(promo.value, sub.currency), sub);
  else discount = zero(sub.currency);
  if (discount.amount > sub.amount) throw new Error(`Discount for ${promo.code} exceeds the subtotal`);
  return discount;
}

export function freeShipping(cart: Cart): boolean {
  return cart.promo !== null && findPromo(cart.promo.code)?.kind === "shipping";
}

export function applyPromo(cart: Cart, code: string): { cart: Cart; error: string | null } {
  const sub = subtotal(cart);
  const check = checkPromo(code, sub);
  if (!check.ok) return { cart, error: check.reason };
  const applied: AppliedPromo = { code: check.promo.code, discount: promoDiscount(check.promo, sub) };
  return { cart: { ...cart, promo: applied }, error: null };
}

/** Re-prices the applied promo after the cart changed; drops it when the cart no longer qualifies. */
export function refreshPromo(cart: Cart): Cart {
  if (!cart.promo) return cart;
  const sub = subtotal(cart);
  const check = checkPromo(cart.promo.code, sub);
  if (!check.ok) return { ...cart, promo: null };
  return { ...cart, promo: { ...cart.promo, discount: promoDiscount(check.promo, sub) } };
}

export function removePromo(cart: Cart): Cart {
  return { ...cart, promo: null };
}

export function promoLabel(code: string): string {
  return findPromo(code)?.label ?? code;
}
