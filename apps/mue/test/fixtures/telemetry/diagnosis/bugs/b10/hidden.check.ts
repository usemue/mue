import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { wishFromRecord } from "../../shopkit/src/wishlist";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("saved items", () => {
  test("records", () => {
    expect(wishFromRecord({ product_sku: "B3", added_at: "2026-10-01T12:00:00Z" })).toEqual({ sku: "B3", addedAt: Date.UTC(2026, 9, 1, 12) });
  });

  test("the account page lists them", async () => {
    const app = newApp();
    await app.dispatch("sign-in", act({ user: "u1" }));
    const html = app.render();
    expect(html).toContain("Burr Grinder");
    expect(html).toContain("Logo Mug");
  });
});
