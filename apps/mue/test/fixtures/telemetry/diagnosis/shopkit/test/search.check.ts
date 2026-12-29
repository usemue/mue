import { describe, expect, test } from "bun:test";
import { searchProducts, sortProducts, suggestions, tokenize } from "../src/search";

describe("search", () => {
  test("tokenizes and strips accents", () => {
    expect(tokenize("Café, Pour-Over & 2 cups")).toEqual(["cafe", "pour", "over", "cups"]);
  });

  test("finds by name, tag and description", () => {
    expect(searchProducts("kettle")[0]?.product.sku).toBe("B2");
    expect(searchProducts("espresso").map((h) => h.product.sku)).toEqual(["A1", "C2"]);
    expect(searchProducts("zzz")).toEqual([]);
    expect(searchProducts("").length).toBe(11);
  });

  test("sorts by price and by name", () => {
    const hits = searchProducts("beans");
    expect(sortProducts(hits, "price").map((p) => p.sku)).toEqual(["A2", "A1", "A3"]);
    expect(sortProducts(hits, "name").map((p) => p.sku)).toEqual(["A2", "A1", "A3"]);
  });

  test("suggestions", () => {
    expect(suggestions("po")).toEqual(["pour-over"]);
    expect(suggestions("p")).toEqual([]);
  });
});
