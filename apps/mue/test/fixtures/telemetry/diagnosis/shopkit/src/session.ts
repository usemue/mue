// Signing in loads everything the account owns in one go.
import type { Api } from "./api";
import { cartFromRecord } from "./cart";
import { orderFromRecord, sortNewestFirst } from "./orders";
import type { Cart, Order, User, WishItem } from "./types";
import { userFromRecord } from "./users";
import { wishFromRecord } from "./wishlist";

export interface Session {
  readonly user: User;
  readonly savedCart: Cart;
  readonly orders: Order[];
  readonly wishlist: WishItem[];
}

export async function loadSession(api: Api, userId: string): Promise<Session> {
  const [userRecord, cartRecord, orderRecords, wishRecords] = await Promise.all([
    api.fetchUser(userId),
    api.fetchSavedCart(userId),
    api.fetchOrders(userId),
    api.fetchWishlist(userId),
  ]);
  return {
    user: userFromRecord(userRecord),
    savedCart: cartFromRecord(cartRecord),
    orders: sortNewestFirst(orderRecords.map(orderFromRecord)),
    wishlist: wishRecords.map(wishFromRecord),
  };
}

export const DEMO_ACCOUNTS: readonly { readonly id: string; readonly label: string }[] = [
  { id: "u1", label: "Ana Lima" },
  { id: "u2", label: "Ben Ortiz (Gold)" },
];
