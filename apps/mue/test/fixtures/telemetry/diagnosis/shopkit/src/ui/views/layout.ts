// The page frame: header, notice, and the view for the current route.
import { itemCount } from "../../cart";
import { initials } from "../../format";
import type { AppState } from "../../state";
import { actionButton, escapeHtml, link } from "../html";
import { renderAccount } from "./account";
import { renderCart } from "./cart";
import { renderCatalog } from "./catalog";
import { renderCheckout } from "./checkout";
import { renderOrder, renderOrders } from "./orders";
import { renderProduct } from "./product";
import { renderSearch } from "./search";
import { renderSignIn } from "./signin";

function header(state: AppState): string {
  const count = itemCount(state.cart);
  const who = state.user
    ? `<span class="avatar" title="${escapeHtml(state.user.name)}">${escapeHtml(initials(state.user.name))}</span> ${link("#/account", "Account")}`
    : link("#/signin", "Sign in");
  return `<header class="top">
  <h1 class="brand">${link("#/", "shopkit")}</h1>
  <nav>${link("#/", "Shop")} ${link("#/search", "Search")} ${state.user ? link("#/orders", "Orders") : ""}</nav>
  <div class="who">${who} ${link("#/cart", count > 0 ? `Cart (${count})` : "Cart")}</div>
</header>`;
}

function notice(state: AppState): string {
  if (!state.notice) return "";
  return `<div class="notice notice-${state.notice.kind}">${escapeHtml(state.notice.text)} ${actionButton("dismiss", "×", {}, { kind: "link" })}</div>`;
}

function view(state: AppState): string {
  switch (state.route.name) {
    case "catalog":
      return renderCatalog(state);
    case "product":
      return renderProduct(state);
    case "search":
      return renderSearch(state);
    case "cart":
      return renderCart(state);
    case "checkout":
      return renderCheckout(state);
    case "signin":
      return renderSignIn();
    case "account":
      return renderAccount(state);
    case "orders":
      return renderOrders(state);
    case "order":
      return renderOrder(state);
    case "not-found":
      return `<section><h2>Page not found</h2><p>${link("#/", "Back to the shop")}</p></section>`;
  }
}

export function renderApp(state: AppState): string {
  return `<div class="shell" data-busy="${state.busy}">${header(state)}${notice(state)}<main>${view(state)}</main></div>`;
}
