// The storefront backend client. Records use the server's snake_case shapes; each domain module converts them.
import { DEMO_DB, type DemoDb } from "./demo-data";

export interface AddressRecord {
  street: string;
  city: string;
  region: string;
  postal_code: string;
  country: string;
}

export interface UserRecord {
  id: string;
  full_name: string;
  email: string;
  tier: "standard" | "gold";
  points: number;
  shipping_address: AddressRecord | null;
}

export interface LineRecord {
  sku: string;
  quantity: number;
  unit_price_cents: number;
}

export interface SavedCartRecord {
  currency: string;
  lines: LineRecord[];
}

/** Orders placed before the 2026 checkout carry `items` (schema 1); newer ones carry `lines` (schema 2). */
export interface OrderRecord {
  id: string;
  schema: 1 | 2;
  placed_at: string;
  status: "placed" | "shipped" | "delivered" | "ready" | "cancelled";
  method: "standard" | "express" | "pickup" | "digital";
  currency: string;
  total_cents: number;
  lines?: LineRecord[];
  items?: { sku: string; qty: number; price: number }[];
  ship_to: AddressRecord | null;
}

export interface WishRecord {
  product_sku: string;
  added_at: string;
}

export interface ReviewRecord {
  product_sku: string;
  author_name: string | null;
  stars: number;
  title: string;
  text: string;
  helpful_votes: number;
}

export interface ReviewPage {
  reviews: ReviewRecord[];
  total: number;
}

export interface SubmitOrderRequest {
  user_id: string;
  method: "standard" | "express" | "pickup";
  currency: string;
  total_cents: number;
  lines: LineRecord[];
  ship_to: AddressRecord | null;
}

export interface Api {
  fetchUser(id: string): Promise<UserRecord>;
  fetchSavedCart(userId: string): Promise<SavedCartRecord>;
  fetchOrders(userId: string): Promise<OrderRecord[]>;
  fetchWishlist(userId: string): Promise<WishRecord[]>;
  fetchReviews(sku: string): Promise<ReviewPage>;
  submitOrder(request: SubmitOrderRequest): Promise<OrderRecord>;
  saveProfile(userId: string, fields: { full_name: string; email: string }): Promise<UserRecord>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

/** An in-memory backend with a little latency, so the UI behaves as it does against the real one. */
export function createApi(latencyMs = 25, db: DemoDb = copy(DEMO_DB)): Api {
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, latencyMs));
  let nextOrder = 2001;

  async function user(id: string): Promise<UserRecord> {
    await wait();
    const record = db.users[id];
    if (!record) throw new ApiError(404, `No user ${id}`);
    return copy(record);
  }

  return {
    fetchUser: user,
    async fetchSavedCart(userId) {
      await wait();
      return copy(db.carts[userId] ?? { currency: "USD", lines: [] });
    },
    async fetchOrders(userId) {
      await wait();
      return copy(db.orders[userId] ?? []);
    },
    async fetchWishlist(userId) {
      await wait();
      return copy(db.wishlists[userId] ?? []);
    },
    async fetchReviews(sku) {
      await wait();
      const reviews = db.reviews.filter((r) => r.product_sku === sku);
      return { reviews: copy(reviews), total: reviews.length };
    },
    async submitOrder(request) {
      await wait();
      const record: OrderRecord = {
        id: `o-${nextOrder++}`,
        schema: 2,
        placed_at: new Date().toISOString(),
        status: "placed",
        method: request.method,
        currency: request.currency,
        total_cents: request.total_cents,
        lines: request.lines,
        ship_to: request.ship_to,
      };
      (db.orders[request.user_id] ??= []).unshift(record);
      return copy(record);
    },
    async saveProfile(userId, fields) {
      const current = await user(userId);
      const next = { ...current, ...fields };
      db.users[userId] = next;
      return copy(next);
    },
  };
}
