import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { INITIAL_STOCK, reserve } from "../../shopkit/src/inventory";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("reservations", () => {
  test("reserve within and beyond the free stock", () => {
    const stock = reserve(INITIAL_STOCK, "A1", 2);
    expect(stock["A1"]).toEqual({ onHand: 12, reserved: 2 });
    expect(reserve(stock, "A1", 10)["A1"]).toEqual({ onHand: 12, reserved: 12 });
    expect(() => reserve(stock, "A1", 11)).toThrow();
  });

  test("adding to the cart", () => {
    const app = newApp();
    app.dispatch("add", act({ sku: "A1" }));
    expect(app.store.get().cart.items).toHaveLength(1);
    expect(app.render()).toContain("Cart (1)");
  });
});
