// Hash routing: "#/product/A1?tab=reviews" → { name: "product", params: { sku: "A1" }, query: { tab: "reviews" } }.

export type RouteName =
  | "catalog"
  | "product"
  | "search"
  | "cart"
  | "checkout"
  | "signin"
  | "account"
  | "orders"
  | "order"
  | "not-found";

export interface Route {
  readonly name: RouteName;
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
}

const TABLE: readonly (readonly [string, RouteName])[] = [
  ["/", "catalog"],
  ["/product/:sku", "product"],
  ["/search", "search"],
  ["/cart", "cart"],
  ["/checkout", "checkout"],
  ["/signin", "signin"],
  ["/account", "account"],
  ["/orders", "orders"],
  ["/orders/:id", "order"],
];

export const MAX_REDIRECTS = 5;

export function parseQuery(search: string | undefined): Record<string, string> {
  if (!search) return {};
  const query: Record<string, string> = {};
  for (const pair of search.split("&")) {
    if (pair === "") continue;
    const [key = "", value = ""] = pair.split("=");
    query[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, " "));
  }
  return query;
}

export function matchPattern(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split("/").filter(Boolean);
  const have = path.split("/").filter(Boolean);
  if (want.length !== have.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const segment = want[i]!;
    const actual = have[i]!;
    if (segment.startsWith(":")) params[segment.slice(1)] = decodeURIComponent(actual);
    else if (segment !== actual) return null;
  }
  return params;
}

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, "") || "/";
  const [pathPart = "/", search] = raw.split("?");
  const path = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
  const query = parseQuery(search);
  for (const [pattern, name] of TABLE) {
    const params = matchPattern(pattern, path);
    if (params) return { name, path, params, query };
  }
  return { name: "not-found", path, params: {}, query };
}

export function resolveRoute(hash: string, redirect: (route: Route) => string | null): Route {
  let route = parseHash(hash);
  for (let hops = 0; hops < MAX_REDIRECTS; hops++) {
    const next = redirect(route);
    if (next === null) return route;
    route = parseHash(next);
  }
  throw new Error(`Too many redirects while resolving ${hash}`);
}
