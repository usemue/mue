import { describe, expect, test } from "bun:test";
import { addItem, emptyCart } from "../src/cart";
import { money } from "../src/money";
import { applyPromo, checkPromo, freeShipping } from "../src/promotions";

const cart = addItem(emptyCart(), "A1", 1, money(2400));

describe("promotions", () => {
  test("codes are case-insensitive and checked against the subtotal", () => {
    expect(checkPromo(" save10 ", money(2400)).ok).toBe(true);
    expect(checkPromo("SAVE10", money(1500))).toEqual({ ok: false, reason: "SAVE10 needs a subtotal of $20.00." });
    expect(checkPromo("NOPE", money(2400))).toEqual({ ok: false, reason: "NOPE is not a valid code." });
    expect(checkPromo("", money(2400))).toEqual({ ok: false, reason: "Enter a code." });
  });

  test("percentage and amount promos", () => {
    expect(applyPromo(cart, "SAVE10").cart.promo).toEqual({ code: "SAVE10", discount: money(240) });
    expect(applyPromo(cart, "WELCOME5").cart.promo).toEqual({ code: "WELCOME5", discount: money(500) });
  });

  test("a rejected code leaves the cart alone", () => {
    const result = applyPromo(cart, "BEANS15");
    expect(result.cart).toBe(cart);
    expect(result.error).toBe("BEANS15 needs a subtotal of $50.00.");
  });

  test("free shipping", () => {
    const big = addItem(cart, "B2", 1, money(4500));
    expect(freeShipping(applyPromo(big, "SHIPFREE").cart)).toBe(true);
    expect(freeShipping(applyPromo(big, "SAVE10").cart)).toBe(false);
  });
});
