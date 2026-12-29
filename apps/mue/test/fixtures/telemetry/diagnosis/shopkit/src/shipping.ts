// Shipping quotes by zone and parcel weight.
import { requireProduct } from "./catalog";
import { flag } from "./flags";
import { money, multiplyMoney, zero, type Money } from "./money";
import type { Address, Cart, ShippingMethod, ShippingQuote } from "./types";

export type Zone = "domestic" | "near" | "international";

interface Bracket {
  readonly upTo: number;
  readonly cost: Money;
}

const BRACKETS: Readonly<Record<Zone, readonly Bracket[]>> = {
  domestic: [{ upTo: 500, cost: money(500) }, { upTo: 2000, cost: money(900) }, { upTo: Infinity, cost: money(1500) }],
  near: [{ upTo: 500, cost: money(1100) }, { upTo: 2000, cost: money(1900) }, { upTo: Infinity, cost: money(3200) }],
  international: [{ upTo: 500, cost: money(1800) }, { upTo: 2000, cost: money(3400) }, { upTo: Infinity, cost: money(5900) }],
};

const TRANSIT_DAYS: Readonly<Record<Zone, readonly [number, number]>> = {
  domestic: [2, 4],
  near: [4, 8],
  international: [7, 15],
};

export const FREE_SHIPPING_OVER = money(7500);

export function zoneFor(address: Address): Zone {
  const country = address.country.toUpperCase();
  if (country === "US") return "domestic";
  return country === "CA" || country === "MX" ? "near" : "international";
}

export function cartWeight(cart: Cart): number {
  let grams = 0;
  for (const line of cart.items) grams += requireProduct(line.sku).weightGrams * line.qty;
  return grams;
}

export function isShippable(cart: Cart): boolean {
  return cart.items.some((line) => requireProduct(line.sku).weightGrams > 0);
}

export function bracketCost(zone: Zone, grams: number): Money {
  const brackets = BRACKETS[zone];
  const bracket = brackets.find((b) => grams <= b.upTo) ?? brackets[brackets.length - 1]!;
  return bracket.cost;
}

export function availableMethods(): ShippingMethod[] {
  return flag("expressShipping") ? ["standard", "express", "pickup"] : ["standard", "pickup"];
}

export function quoteShipping(cart: Cart, address: Address, method: ShippingMethod): ShippingQuote {
  if (method === "pickup" || !isShippable(cart)) return { method, cost: zero(cart.currency), days: [0, 0] };
  const zone = zoneFor(address);
  const base = bracketCost(zone, cartWeight(cart));
  if (method === "express") return { method, cost: multiplyMoney(base, 2), days: [1, 2] };
  return { method, cost: base, days: TRANSIT_DAYS[zone] };
}

export function methodLabel(method: ShippingMethod): string {
  return { standard: "Standard", express: "Express", pickup: "Pick up in store" }[method];
}
