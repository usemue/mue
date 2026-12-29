// Unit prices, line totals and subtotals.
import { requireProduct } from "./catalog";
import { addMoney, money, multiplyMoney, percentOf, subtractMoney, zero, type Money } from "./money";
import type { Cart, CartLine, Product, User } from "./types";

export const GOLD_DISCOUNT_PERCENT = 10;
export const BULK_THRESHOLD = 6;
export const BULK_DISCOUNT_PERCENT = 5;

export function unitPrice(product: Product, user: User | null): Money {
  if (user?.tier !== "gold") return product.price;
  return subtractMoney(product.price, percentOf(product.price, GOLD_DISCOUNT_PERCENT));
}

export function percentOff(was: Money, now: Money): number {
  if (was.amount <= 0) return 0;
  return Math.round((100 * (was.amount - now.amount)) / was.amount);
}

export function lineTotal(line: CartLine): Money {
  return multiplyMoney(line.unitPrice, line.qty);
}

/** Coffee bought by the half-dozen gets a small discount per line. */
export function bulkDiscount(line: CartLine): Money {
  const product = requireProduct(line.sku);
  if (product.category !== "coffee" || line.qty < BULK_THRESHOLD) return zero(line.unitPrice.currency);
  return percentOf(lineTotal(line), BULK_DISCOUNT_PERCENT);
}

export function lineNet(line: CartLine): Money {
  return subtractMoney(lineTotal(line), bulkDiscount(line));
}

export function subtotal(cart: Cart): Money {
  let sum = zero(cart.currency);
  for (const line of cart.items) sum = addMoney(sum, lineNet(line));
  return sum;
}

export function priceRange(product: Product): { low: Money; high: Money } {
  return { low: product.price, high: product.compareAt ?? money(product.price.amount, product.price.currency) };
}
