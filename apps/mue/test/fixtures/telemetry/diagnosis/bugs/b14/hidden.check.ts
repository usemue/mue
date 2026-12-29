import { describe, expect, test } from "bun:test";
import { createApi } from "../../shopkit/src/api";
import { createApp } from "../../shopkit/src/app";
import { addItem, emptyCart, mergeCarts } from "../../shopkit/src/cart";
import { money } from "../../shopkit/src/money";

const newApp = () => createApp({ api: createApi(0) });
const act = (data: Record<string, string> = {}, fields: Record<string, string> = {}) => ({ dataset: data, fields });

describe("signing in with a guest cart", () => {
  test("lines only in the guest cart are kept", () => {
    const guest = addItem(emptyCart(), "B2", 1, money(4500));
    const saved = addItem(emptyCart(), "A1", 1, money(2400));
    expect(mergeCarts(guest, saved).items.map((l) => [l.sku, l.qty])).toEqual([["A1", 1], ["B2", 1]]);
  });

  test("adding as a guest, then signing in", async () => {
    const app = newApp();
    app.dispatch("add", act({ sku: "B2" }));
    await app.dispatch("sign-in", act({ user: "u1" }));
    expect(app.store.get().cart.items.map((l) => l.sku)).toEqual(["A1", "B2"]);
  });
});
