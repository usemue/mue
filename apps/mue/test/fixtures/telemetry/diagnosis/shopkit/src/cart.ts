// Cart operations. Carts are immutable: every operation returns a new cart.
import type { SavedCartRecord } from "./api";
import { DEFAULT_CURRENCY, money, type Money } from "./money";
import type { Cart, CartLine } from "./types";

export const MAX_LINE_QTY = 20;

export function emptyCart(currency: string = DEFAULT_CURRENCY): Cart {
  return { items: [], currency, promo: null };
}

export function findLine(cart: Cart, sku: string): CartLine | undefined {
  return cart.items.find((line) => line.sku === sku);
}

export function itemCount(cart: Cart): number {
  return cart.items.reduce((n, line) => n + line.qty, 0);
}

export function isEmpty(cart: Cart): boolean {
  return cart.items.length === 0;
}

function upsertLine(cart: Cart, next: CartLine): Cart {
  const exists = cart.items.some((line) => line.sku === next.sku);
  const items = exists ? cart.items.map((line) => (line.sku === next.sku ? next : line)) : [...cart.items, next];
  return { ...cart, items };
}

export function addItem(cart: Cart, sku: string, qty: number, unitPrice: Money): Cart {
  const existing = findLine(cart, sku);
  const nextQty = Math.min(MAX_LINE_QTY, (existing?.qty ?? 0) + qty);
  return upsertLine(cart, { sku, qty: nextQty, unitPrice: existing?.unitPrice ?? unitPrice });
}

export function removeItem(cart: Cart, sku: string): Cart {
  return { ...cart, items: cart.items.filter((line) => line.sku !== sku) };
}

export function setQty(cart: Cart, sku: string, qty: number): Cart {
  if (qty <= 0) return removeItem(cart, sku);
  const clamped = Math.min(MAX_LINE_QTY, Math.floor(qty));
  return { ...cart, items: cart.items.map((line) => (line.sku === sku ? { ...line, qty: clamped } : line)) };
}

/** On sign-in, lines added as a guest join the saved cart; for a SKU in both, the larger quantity wins. */
export function mergeCarts(guest: Cart, saved: Cart): Cart {
  let merged = saved;
  for (const line of guest.items) {
    const existing = findLine(merged, line.sku);
    const qty = existing ? Math.max(existing.qty, line.qty) : line.qty;
    merged = upsertLine(merged, { ...line, qty });
  }
  return { ...merged, promo: guest.promo ?? saved.promo };
}

export function cartFromRecord(record: SavedCartRecord): Cart {
  const items = record.lines.map((line) => ({
    sku: line.sku,
    qty: line.quantity,
    unitPrice: money(line.unit_price_cents, record.currency),
  }));
  return { items, currency: record.currency, promo: null };
}

export function cartToRecord(cart: Cart): SavedCartRecord {
  return {
    currency: cart.currency,
    lines: cart.items.map((line) => ({ sku: line.sku, quantity: line.qty, unit_price_cents: line.unitPrice.amount })),
  };
}
