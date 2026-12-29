// Route guards: where to send a visitor who may not see a page yet.
import type { Route, RouteName } from "./router";
import type { AppState } from "./state";

const SIGNED_IN_ONLY: ReadonlySet<RouteName> = new Set(["account", "orders", "order", "checkout"]);

export function redirectFor(route: Route, state: AppState): string | null {
  if (SIGNED_IN_ONLY.has(route.name) && !state.user) {
    return `/signin?next=${encodeURIComponent(route.path)}`;
  }
  if (route.name === "signin" && state.user) return route.query["next"] ?? "/account";
  if (route.name === "checkout" && state.cart.items.length === 0) return "/cart";
  return null;
}
