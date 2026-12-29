// The application core: state, navigation and user actions, with no DOM access (see ui/mount.ts for that).
import { createApi, type Api } from "./api";
import { addItem, emptyCart, findLine, mergeCarts, removeItem, setQty } from "./cart";
import { baseSku, isCategory, requireProduct } from "./catalog";
import { checkoutProblems, submitOrder } from "./checkout";
import { redirectFor } from "./guards";
import { adjust, available, INITIAL_STOCK, release, reserve } from "./inventory";
import { findOrder } from "./orders";
import { unitPrice } from "./pricing";
import { applyPromo, refreshPromo, removePromo } from "./promotions";
import { pushRecent } from "./recent";
import { reviewSetFromPage } from "./reviews";
import { resolveRoute, type Route } from "./router";
import { isSortKey } from "./search";
import { loadSession } from "./session";
import { initialState, type AppState } from "./state";
import { createStore, type Store } from "./store";
import type { Cart, ShippingMethod } from "./types";
import { renderApp } from "./ui/views/layout";
import { cleanProfile, profileErrors } from "./users";
import { addWish, removeWish } from "./wishlist";

export interface ActionInput {
  /** The clicked element's data-* attributes. */
  readonly dataset: Readonly<Record<string, string | undefined>>;
  /** The current value of every input on the page, by element id. */
  readonly fields: Readonly<Record<string, string>>;
}

export interface AppOptions {
  readonly api?: Api;
  readonly now?: () => number;
  /** Changes the location (the browser then calls navigate); without it, navigate is called directly. */
  readonly go?: (hash: string) => void;
  /** Rewrites the location without a new navigation, after a redirect. */
  readonly replace?: (hash: string) => void;
}

export interface App {
  readonly store: Store<AppState>;
  dispatch(action: string, input?: ActionInput): void | Promise<void>;
  navigate(hash: string): Promise<void>;
  render(): string;
}

type Handler = (input: ActionInput) => void | Promise<void>;

const NO_INPUT: ActionInput = { dataset: {}, fields: {} };
const METHODS: readonly ShippingMethod[] = ["standard", "express", "pickup"];

export function createApp(options: AppOptions = {}): App {
  const api = options.api ?? createApi();
  const now = options.now ?? Date.now;
  const store = createStore<AppState>(initialState());

  function go(hash: string): Promise<void> {
    if (!options.go) return navigate(hash);
    options.go(hash);
    return Promise.resolve();
  }

  async function busy<T>(work: Promise<T>): Promise<T> {
    store.set((s) => ({ busy: s.busy + 1 }));
    try {
      return await work;
    } finally {
      store.set((s) => ({ busy: s.busy - 1 }));
    }
  }

  function navigate(hash: string): Promise<void> {
    const route = resolveRoute(hash, (r) => redirectFor(r, store.get()));
    const wanted = hash.replace(/^#/, "") || "/";
    if (!wanted.startsWith(route.path)) {
      const search = new URLSearchParams(route.query).toString();
      options.replace?.(`#${route.path}${search ? `?${search}` : ""}`);
    }
    const sku = route.name === "product" ? route.params["sku"] : undefined;
    store.set((s) => ({
      route,
      notice: null,
      formErrors: [],
      promoError: null,
      recent: sku ? pushRecent(s.recent, baseSku(sku)) : s.recent,
    }));
    return load(route);
  }

  async function load(route: Route): Promise<void> {
    const sku = route.name === "product" ? route.params["sku"] : undefined;
    if (!sku) return;
    const base = baseSku(sku);
    if (store.get().reviews[base]) return;
    const page = await busy(api.fetchReviews(base));
    store.set((s) => ({ reviews: { ...s.reviews, [base]: reviewSetFromPage(page) } }));
  }

  function updateCart(next: Cart, extra: Partial<AppState> = {}): void {
    store.set({ ...extra, cart: refreshPromo(next) });
  }

  function addToCart(sku: string, qty: number): void {
    const state = store.get();
    const product = requireProduct(sku);
    const stock = reserve(state.stock, sku, qty);
    updateCart(addItem(state.cart, sku, qty, unitPrice(product, state.user)), {
      stock,
      notice: { kind: "info", text: `Added ${product.name} to your cart.` },
    });
  }

  const handlers: Readonly<Record<string, Handler>> = {
    go: ({ dataset }) => go(dataset["to"] ?? "#/"),
    category: ({ dataset }) => {
      const value = dataset["category"] ?? "";
      store.set({ category: isCategory(value) ? value : null });
    },
    add: ({ dataset }) => addToCart(dataset["sku"] ?? "", 1),
    remove: ({ dataset }) => {
      const state = store.get();
      const sku = dataset["sku"] ?? "";
      const line = findLine(state.cart, sku);
      if (!line) return;
      updateCart(removeItem(state.cart, sku), { stock: release(state.stock, sku, line.qty) });
    },
    "set-qty": ({ dataset, fields }) => {
      const state = store.get();
      const sku = dataset["sku"] ?? "";
      const line = findLine(state.cart, sku);
      if (!line) return;
      const wanted = Number.parseInt(fields[`qty-${sku}`] ?? "", 10);
      if (Number.isNaN(wanted)) {
        store.set({ formErrors: ["Enter a quantity."] });
        return;
      }
      const qty = Math.max(0, Math.min(wanted, line.qty + available(state.stock, sku)));
      updateCart(setQty(state.cart, sku, qty), { stock: adjust(state.stock, sku, line.qty, qty), formErrors: [] });
    },
    "apply-promo": ({ fields }) => {
      const result = applyPromo(store.get().cart, fields["promo"] ?? "");
      store.set({ cart: result.cart, promoError: result.error });
    },
    "remove-promo": () => store.set((s) => ({ cart: removePromo(s.cart), promoError: null })),
    search: ({ fields }) => go(`#/search?q=${encodeURIComponent((fields["q"] ?? "").trim())}`),
    sort: ({ dataset }) => {
      const key = dataset["key"] ?? "";
      if (isSortKey(key)) store.set({ sort: key });
    },
    wish: ({ dataset }) => store.set((s) => ({ wishlist: addWish(s.wishlist, dataset["sku"] ?? "", now()) })),
    unwish: ({ dataset }) => store.set((s) => ({ wishlist: removeWish(s.wishlist, dataset["sku"] ?? "") })),
    "move-to-cart": ({ dataset }) => {
      const sku = dataset["sku"] ?? "";
      addToCart(sku, 1);
      store.set((s) => ({ wishlist: removeWish(s.wishlist, sku) }));
    },
    "sign-in": async ({ dataset }) => {
      const session = await busy(loadSession(api, dataset["user"] ?? ""));
      const state = store.get();
      updateCart(mergeCarts(state.cart, session.savedCart), {
        user: session.user,
        orders: session.orders,
        wishlist: [...state.wishlist, ...session.wishlist.filter((w) => !state.wishlist.some((x) => x.sku === w.sku))],
        notice: { kind: "info", text: `Welcome back, ${session.user.name}.` },
      });
      await go(`#${state.route.query["next"] ?? "/account"}`);
    },
    "sign-out": () => {
      store.set({ user: null, cart: emptyCart(), orders: [], wishlist: [], stock: INITIAL_STOCK, method: "standard" });
      return go("#/");
    },
    "save-profile": ({ fields }) => {
      const user = store.get().user;
      if (!user) return;
      const form = { name: fields["name"] ?? "", email: fields["email"] ?? "" };
      const errors = profileErrors(form);
      if (errors.length > 0) {
        store.set({ formErrors: errors });
        return;
      }
      const clean = cleanProfile(form);
      store.set({ user: { ...user, ...clean }, formErrors: [], notice: { kind: "info", text: "Profile saved." } });
      return busy(api.saveProfile(user.id, { full_name: clean.name, email: clean.email })).then(() => undefined);
    },
    "ship-method": ({ dataset }) => {
      const method = METHODS.find((m) => m === dataset["method"]);
      if (method) store.set({ method });
    },
    "place-order": async () => {
      const problems = checkoutProblems(store.get());
      if (problems.length > 0) {
        store.set({ formErrors: problems });
        return;
      }
      const order = await busy(submitOrder(api, store.get()));
      store.set((s) => ({ orders: [order, ...s.orders], cart: emptyCart(s.cart.currency), method: "standard" }));
      await go(`#/orders/${order.id}`);
    },
    reorder: ({ dataset }) => {
      const order = findOrder(store.get().orders, dataset["id"] ?? "");
      if (!order) return;
      for (const line of order.items) addToCart(line.sku, line.qty);
      return go("#/cart");
    },
    dismiss: () => store.set({ notice: null }),
  };

  return {
    store,
    dispatch(action, input = NO_INPUT) {
      const handler = handlers[action];
      if (!handler) throw new Error(`Unknown action "${action}"`);
      return handler(input);
    },
    navigate,
    render: () => renderApp(store.get()),
  };
}
