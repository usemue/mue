import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { addItem, emptyCart } from "../../shopkit/src/cart";
import { money } from "../../shopkit/src/money";
import { cartWeight } from "../../shopkit/src/shipping";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("parcel weight", () => {
  test("variants weigh what their product weighs", () => {
    const cart = addItem(addItem(emptyCart(), "T2-M", 2, money(3200)), "A1", 1, money(2400));
    expect(cartWeight(cart)).toBe(1600);
  });

  test("checking out with a variant", async () => {
    const app = newApp();
    await app.dispatch("sign-in", act({ user: "u1" }));
    app.dispatch("add", act({ sku: "T2-M" }));
    await app.navigate("#/checkout");
    const html = app.render();
    expect(html).toContain("Ship to 4520 Rue Saint-Denis");
    expect(html).toContain("$19.00");
  });
});
