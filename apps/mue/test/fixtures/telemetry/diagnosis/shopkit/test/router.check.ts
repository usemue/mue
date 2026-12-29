import { describe, expect, test } from "bun:test";
import { matchPattern, parseHash, resolveRoute } from "../src/router";

describe("router", () => {
  test("matches static and parameterized paths", () => {
    expect(parseHash("#/").name).toBe("catalog");
    expect(parseHash("").name).toBe("catalog");
    expect(parseHash("#/cart").name).toBe("cart");
    const product = parseHash("#/product/T2-M");
    expect(product.name).toBe("product");
    expect(product.params).toEqual({ sku: "T2-M" });
    expect(parseHash("#/orders/o-1002").params).toEqual({ id: "o-1002" });
    expect(parseHash("#/nowhere").name).toBe("not-found");
  });

  test("parses the query string", () => {
    expect(parseHash("#/search?q=pour+over&page=2").query).toEqual({ q: "pour over", page: "2" });
    expect(parseHash("#/search?q=caf%C3%A9").query).toEqual({ q: "café" });
  });

  test("matchPattern", () => {
    expect(matchPattern("/orders/:id", "/orders/o-1")).toEqual({ id: "o-1" });
    expect(matchPattern("/orders/:id", "/orders")).toBeNull();
  });

  test("follows redirects", () => {
    const route = resolveRoute("#/checkout", (r) => (r.name === "checkout" ? "/cart" : null));
    expect(route.name).toBe("cart");
    expect(() => resolveRoute("#/a", () => "/a")).toThrow("Too many redirects");
  });
});
