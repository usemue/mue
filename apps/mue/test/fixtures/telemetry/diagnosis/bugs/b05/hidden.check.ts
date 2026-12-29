import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { orderFromRecord } from "../../shopkit/src/orders";
import { money } from "../../shopkit/src/money";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("older orders", () => {
  test("schema 1 records keep their lines", () => {
    const order = orderFromRecord({
      id: "o-1", schema: 1, placed_at: "2025-11-02T10:00:00Z", status: "delivered", method: "standard", currency: "USD",
      total_cents: 5150, items: [{ sku: "A1", qty: 2, price: 2400 }, { sku: "C1", qty: 1, price: 350 }], ship_to: null,
    });
    expect(order.items).toEqual([
      { sku: "A1", qty: 2, unitPrice: money(2400) },
      { sku: "C1", qty: 1, unitPrice: money(350) },
    ]);
  });

  test("the order history and an older order's page", async () => {
    const app = newApp();
    await app.dispatch("sign-in", act({ user: "u1" }));
    await app.navigate("#/orders");
    expect(app.render()).toContain("o-1001");
    await app.navigate("#/orders/o-1001");
    expect(app.render()).toContain("Paper Filters (100)");
  });
});
