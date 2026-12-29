import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { searchProducts, sortProducts } from "../../shopkit/src/search";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("sorting by rating", () => {
  test("rated products first, best first", () => {
    const skus = sortProducts(searchProducts(""), "rating").map((p) => p.sku);
    expect(skus.slice(0, 3)).toEqual(["B3", "A1", "B2"]);
    expect(skus).toHaveLength(11);
  });

  test("on the search page", async () => {
    const app = newApp();
    await app.navigate("#/search?q=beans");
    app.dispatch("sort", act({ key: "rating" }));
    expect(app.render()).toContain("3 results");
  });
});
