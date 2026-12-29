import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { parseHash } from "../../shopkit/src/router";

const newApp = () => createApp({ api: createApi(0) });

describe("routes without a query string", () => {
  test("have an empty query", () => {
    expect(parseHash("#/search").query).toEqual({});
    expect(parseHash("#/cart").query).toEqual({});
  });

  test("the search page with no query", async () => {
    const app = newApp();
    await app.navigate("#/search");
    expect(app.render()).toContain("All products");
  });
});
