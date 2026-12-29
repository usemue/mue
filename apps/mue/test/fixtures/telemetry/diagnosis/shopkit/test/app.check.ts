import { describe, expect, test } from "bun:test";
import { createApi } from "../src/api";
import { createApp } from "../src/app";
import { loadSession } from "../src/session";

const app = () => createApp({ api: createApi(0) });

describe("app", () => {
  test("the shop front lists every product", () => {
    const html = app().render();
    expect(html).toContain("Espresso Beans 1 kg");
    expect(html).toContain("Gift Card $25");
    expect(html).toContain('data-action="add" data-sku="A1"');
  });

  test("filtering by category", () => {
    const a = app();
    a.dispatch("category", { dataset: { category: "gear" }, fields: {} });
    expect(a.render()).toContain("Burr Grinder");
    expect(a.render()).not.toContain("Espresso Beans 1 kg");
  });

  test("a product page loads its reviews", async () => {
    const a = app();
    const loading = a.navigate("#/product/B2");
    expect(a.render()).toContain("Loading reviews");
    await loading;
    expect(a.render()).toContain("Precise pour");
  });

  test("search results", async () => {
    const a = app();
    await a.navigate("#/search?q=mug");
    expect(a.render()).toContain("1 result for “mug”");
  });

  test("a session loads the profile and the saved cart", async () => {
    const session = await loadSession(createApi(0), "u2");
    expect(session.user).toMatchObject({ name: "Ben Ortiz", tier: "gold", address: { city: "Portland", postal: "97214" } });
    expect(session.savedCart.items).toEqual([]);
    expect(session.orders).toEqual([]);
  });
});
