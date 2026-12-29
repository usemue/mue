// The whole application state.
import { emptyCart } from "./cart";
import { INITIAL_STOCK, type Stock } from "./inventory";
import { parseHash, type Route } from "./router";
import type { SortKey } from "./search";
import type { Cart, Category, Order, ReviewSet, ShippingMethod, User, WishItem } from "./types";

export interface Notice {
  readonly kind: "info" | "error";
  readonly text: string;
}

export interface AppState {
  readonly route: Route;
  readonly user: User | null;
  readonly cart: Cart;
  readonly stock: Stock;
  readonly orders: readonly Order[];
  readonly wishlist: readonly WishItem[];
  readonly reviews: Readonly<Record<string, ReviewSet>>;
  readonly recent: readonly string[];
  readonly category: Category | null;
  readonly sort: SortKey;
  readonly method: ShippingMethod;
  readonly promoError: string | null;
  readonly formErrors: readonly string[];
  readonly notice: Notice | null;
  readonly busy: number;
}

export function initialState(): AppState {
  return {
    route: parseHash("#/"),
    user: null,
    cart: emptyCart(),
    stock: INITIAL_STOCK,
    orders: [],
    wishlist: [],
    reviews: {},
    recent: [],
    category: null,
    sort: "relevance",
    method: "standard",
    promoError: null,
    formErrors: [],
    notice: null,
    busy: 0,
  };
}
