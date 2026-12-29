import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { addItem, emptyCart } from "../../shopkit/src/cart";
import { money } from "../../shopkit/src/money";
import { applyPromo } from "../../shopkit/src/promotions";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("amount-off promos on small carts", () => {
  test("the discount is capped at the subtotal", () => {
    const cart = addItem(emptyCart(), "C1", 1, money(350));
    expect(applyPromo(cart, "WELCOME5").cart.promo).toEqual({ code: "WELCOME5", discount: money(350) });
  });

  test("applying it on the cart page", async () => {
    const app = newApp();
    app.dispatch("add", act({ sku: "C1" }));
    await app.navigate("#/cart");
    app.dispatch("apply-promo", act({}, { promo: "WELCOME5" }));
    expect(app.render()).toContain("(−$3.50)");
  });
});
