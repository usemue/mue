// The demo backend's contents: two customers, their saved carts, order history, wishlists, and product reviews.
import type { OrderRecord, ReviewRecord, SavedCartRecord, UserRecord, WishRecord } from "./api";

export interface DemoDb {
  users: Record<string, UserRecord>;
  carts: Record<string, SavedCartRecord>;
  orders: Record<string, OrderRecord[]>;
  wishlists: Record<string, WishRecord[]>;
  reviews: ReviewRecord[];
}

const MONTREAL = { street: "4520 Rue Saint-Denis", city: "Montréal", region: "QC", postal_code: "H2J 2L3", country: "CA" };
const PORTLAND = { street: "1220 SE Hawthorne Blvd", city: "Portland", region: "OR", postal_code: "97214", country: "US" };

export const DEMO_DB: DemoDb = {
  users: {
    u1: { id: "u1", full_name: "Ana Lima", email: "ana@example.com", tier: "standard", points: 240, shipping_address: MONTREAL },
    u2: { id: "u2", full_name: "Ben Ortiz", email: "ben@example.com", tier: "gold", points: 1810, shipping_address: PORTLAND },
  },
  carts: {
    u1: { currency: "USD", lines: [{ sku: "A1", quantity: 1, unit_price_cents: 2400 }] },
    u2: { currency: "USD", lines: [] },
  },
  orders: {
    u1: [
      {
        id: "o-1004", schema: 2, placed_at: "2026-09-09T16:20:00Z", status: "ready", method: "pickup", currency: "USD",
        total_cents: 1350, lines: [{ sku: "A2", quantity: 1, unit_price_cents: 1350 }], ship_to: null,
      },
      {
        id: "o-1003", schema: 2, placed_at: "2026-06-20T09:05:00Z", status: "delivered", method: "digital", currency: "USD",
        total_cents: 2500, lines: [{ sku: "D1", quantity: 1, unit_price_cents: 2500 }], ship_to: null,
      },
      {
        id: "o-1002", schema: 2, placed_at: "2026-03-02T18:40:00Z", status: "delivered", method: "standard", currency: "USD",
        total_cents: 9640,
        lines: [{ sku: "B2", quantity: 1, unit_price_cents: 4500 }, { sku: "T2-M", quantity: 1, unit_price_cents: 3200 }],
        ship_to: MONTREAL,
      },
      {
        id: "o-1001", schema: 1, placed_at: "2025-12-14T15:00:00Z", status: "delivered", method: "standard", currency: "USD",
        total_cents: 6440, items: [{ sku: "A1", qty: 2, price: 2400 }, { sku: "C1", qty: 1, price: 350 }], ship_to: MONTREAL,
      },
    ],
    u2: [],
  },
  wishlists: {
    u1: [{ product_sku: "B3", added_at: "2026-10-01T12:00:00Z" }, { product_sku: "T3-WHT", added_at: "2026-11-15T08:30:00Z" }],
    u2: [{ product_sku: "A3", added_at: "2026-11-02T19:45:00Z" }],
  },
  reviews: [
    { product_sku: "A1", author_name: "Marco", stars: 5, title: "Daily driver", text: "Pulls a thick, sweet shot even on a cheap machine. I have bought six bags so far.", helpful_votes: 14 },
    { product_sku: "A1", author_name: null, stars: 4, title: "Good but oily", text: "Tastes great, but the beans are oily enough to clog my hopper now and then.", helpful_votes: 6 },
    { product_sku: "A1", author_name: "Priya", stars: 5, title: "Chocolate bomb", text: "Exactly what the bag says: dark chocolate and a little cherry.", helpful_votes: 3 },
    { product_sku: "A2", author_name: "Tom", stars: 4, title: "Best decaf yet", text: "Finally a decaf that does not taste like cardboard.", helpful_votes: 8 },
    { product_sku: "B2", author_name: "Jules", stars: 5, title: "Precise pour", text: "The spout gives real control and the thermometer is accurate to a degree.", helpful_votes: 11 },
    { product_sku: "B2", author_name: "Sam", stars: 4, title: "Handle gets warm", text: "Pours beautifully; the handle gets warm after a few minutes on the stove.", helpful_votes: 2 },
    { product_sku: "B3", author_name: "Ines", stars: 5, title: "Huge upgrade", text: "Consistent grind from Turkish to French press. Quiet, too.", helpful_votes: 21 },
    { product_sku: "C1", author_name: "Lee", stars: 4, title: "Fine filters", text: "They do the job. Rinse them first.", helpful_votes: 1 },
    { product_sku: "T2", author_name: "Rosa", stars: 4, title: "Sturdy", text: "Heavy canvas, runs a little small.", helpful_votes: 4 },
  ],
};
