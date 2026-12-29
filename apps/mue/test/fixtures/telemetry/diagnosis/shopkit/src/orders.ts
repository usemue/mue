// Order history.
import type { LineRecord, OrderRecord, SubmitOrderRequest } from "./api";
import { money } from "./money";
import { addressFromRecord, addressToRecord } from "./users";
import type { CartLine, Order, OrderStatus, ShippingMethod, User } from "./types";
import type { Address, Cart } from "./types";
import type { Money } from "./money";

function lineFromRecord(line: LineRecord, currency: string): CartLine {
  return { sku: line.sku, qty: line.quantity, unitPrice: money(line.unit_price_cents, currency) };
}

function legacyLines(record: OrderRecord): CartLine[] {
  return (record.items ?? []).map((item) => ({ sku: item.sku, qty: item.qty, unitPrice: money(item.price, record.currency) }));
}

export function orderFromRecord(record: OrderRecord): Order {
  const items = record.schema === 1 ? legacyLines(record) : (record.lines ?? []).map((l) => lineFromRecord(l, record.currency));
  const order: Order = {
    id: record.id,
    placedAt: Date.parse(record.placed_at),
    status: record.status,
    method: record.method,
    items,
    total: money(record.total_cents, record.currency),
  };
  return record.ship_to ? { ...order, shipTo: addressFromRecord(record.ship_to) } : order;
}

export function orderRequest(user: User, cart: Cart, method: ShippingMethod, total: Money, shipTo: Address | undefined): SubmitOrderRequest {
  return {
    user_id: user.id,
    method,
    currency: cart.currency,
    total_cents: total.amount,
    lines: cart.items.map((line) => ({ sku: line.sku, quantity: line.qty, unit_price_cents: line.unitPrice.amount })),
    ship_to: shipTo ? addressToRecord(shipTo) : null,
  };
}

export function findOrder(orders: readonly Order[], id: string): Order | undefined {
  return orders.find((order) => order.id === id);
}

export function orderUnits(order: Order): number {
  return order.items.reduce((n, line) => n + line.qty, 0);
}

export function destinationLabel(order: Order): string {
  return order.shipTo ? `${order.shipTo.city}, ${order.shipTo.region}` : order.method === "pickup" ? "Store pickup" : "Email delivery";
}

const STATUS_LABELS: Readonly<Record<OrderStatus, string>> = {
  placed: "Placed",
  shipped: "On its way",
  delivered: "Delivered",
  ready: "Ready for pickup",
  cancelled: "Cancelled",
};

export function statusLabel(order: Order): string {
  return STATUS_LABELS[order.status];
}

export function sortNewestFirst(orders: readonly Order[]): Order[] {
  return [...orders].sort((a, b) => b.placedAt - a.placedAt);
}

/** Lines to put back in the cart for "Buy again"; prices are re-read from the catalog by the caller. */
export function reorderLines(order: Order): { sku: string; qty: number }[] {
  return order.items.map((line) => ({ sku: line.sku, qty: line.qty }));
}
