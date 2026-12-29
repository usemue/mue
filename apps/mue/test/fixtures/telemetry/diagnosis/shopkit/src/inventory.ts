// Stock levels per SKU. Units in carts are reserved so two tabs cannot oversell the same shelf.
// SKUs without an entry (digital goods) are never limited.

export interface StockLevel {
  readonly onHand: number;
  readonly reserved: number;
}

export type Stock = Readonly<Record<string, StockLevel>>;

export const LOW_STOCK = 3;

export const INITIAL_STOCK: Stock = {
  A1: { onHand: 12, reserved: 0 },
  A2: { onHand: 6, reserved: 0 },
  A3: { onHand: 2, reserved: 0 },
  B2: { onHand: 9, reserved: 0 },
  B3: { onHand: 4, reserved: 0 },
  B4: { onHand: 0, reserved: 0 },
  C1: { onHand: 40, reserved: 0 },
  C2: { onHand: 25, reserved: 0 },
  "T2-S": { onHand: 3, reserved: 0 },
  "T2-M": { onHand: 5, reserved: 0 },
  "T2-L": { onHand: 1, reserved: 0 },
  "T3-BLK": { onHand: 10, reserved: 0 },
  "T3-WHT": { onHand: 8, reserved: 0 },
};

export function available(stock: Stock, sku: string): number {
  const level = stock[sku];
  return level ? Math.max(0, level.onHand - level.reserved) : Number.POSITIVE_INFINITY;
}

export function isLow(stock: Stock, sku: string): boolean {
  const left = available(stock, sku);
  return left > 0 && left <= LOW_STOCK;
}

export function reserve(stock: Stock, sku: string, qty: number): Stock {
  const level = stock[sku];
  if (!level || qty <= 0) return stock;
  const free = level.onHand - level.reserved;
  if (qty > free) throw new Error(`Not enough stock for ${sku}: ${qty} requested, ${free} free`);
  return { ...stock, [sku]: { ...level, reserved: level.reserved + qty } };
}

export function release(stock: Stock, sku: string, qty: number): Stock {
  const level = stock[sku];
  if (!level || qty <= 0) return stock;
  return { ...stock, [sku]: { ...level, reserved: Math.max(0, level.reserved - qty) } };
}

/** Moves a reservation from one quantity to another, in either direction. */
export function adjust(stock: Stock, sku: string, from: number, to: number): Stock {
  return to > from ? reserve(stock, sku, to - from) : release(stock, sku, from - to);
}

export function stockLabel(stock: Stock, sku: string): string {
  const left = available(stock, sku);
  if (left === 0) return "Out of stock";
  if (left === Number.POSITIVE_INFINITY) return "Available";
  return isLow(stock, sku) ? `Only ${left} left` : "In stock";
}
