import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { addItem, emptyCart, setQty } from "../../shopkit/src/cart";
import { money } from "../../shopkit/src/money";
import { applyPromo, refreshPromo } from "../../shopkit/src/promotions";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("promo after cart changes", () => {
  test("the discount follows the new subtotal", () => {
    const applied = applyPromo(addItem(emptyCart(), "A1", 1, money(2400)), "SAVE10").cart;
    expect(refreshPromo(setQty(applied, "A1", 2)).promo).toEqual({ code: "SAVE10", discount: money(480) });
    expect(refreshPromo(setQty(applied, "A1", 0)).promo).toBeNull();
  });

  test("updating a quantity with a code applied", async () => {
    const app = newApp();
    app.dispatch("add", act({ sku: "A1" }));
    await app.navigate("#/cart");
    app.dispatch("apply-promo", act({}, { promo: "SAVE10" }));
    app.dispatch("set-qty", act({ sku: "A1" }, { "qty-A1": "2" }));
    expect(app.render()).toContain("(−$4.80)");
  });
});
