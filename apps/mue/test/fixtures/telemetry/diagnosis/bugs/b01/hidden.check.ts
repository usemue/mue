import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { addItem, emptyCart, findLine, setQty } from "../../shopkit/src/cart";
import { money } from "../../shopkit/src/money";
import { subtotal } from "../../shopkit/src/pricing";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("quantity changes", () => {
  test("a line keeps its unit price", () => {
    const cart = setQty(addItem(emptyCart(), "A1", 1, money(2400)), "A1", 3);
    expect(findLine(cart, "A1")).toEqual({ sku: "A1", qty: 3, unitPrice: money(2400) });
    expect(subtotal(cart)).toEqual(money(7200));
  });

  test("the cart page after updating a quantity", async () => {
    const app = newApp();
    app.dispatch("add", act({ sku: "A1" }));
    await app.navigate("#/cart");
    app.dispatch("set-qty", act({ sku: "A1" }, { "qty-A1": "3" }));
    expect(app.render()).toContain("$72.00");
  });
});
