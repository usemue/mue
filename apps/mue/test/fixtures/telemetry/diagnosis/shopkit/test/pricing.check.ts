import { describe, expect, test } from "bun:test";
import { addItem, emptyCart } from "../src/cart";
import { requireProduct } from "../src/catalog";
import { money } from "../src/money";
import { bulkDiscount, lineTotal, percentOff, subtotal, unitPrice } from "../src/pricing";
import type { User } from "../src/types";

const GOLD: User = { id: "u9", name: "Gold Customer", email: "g@example.com", tier: "gold", points: 0 };

describe("pricing", () => {
  test("gold members pay 10% less", () => {
    const kettle = requireProduct("B2");
    expect(unitPrice(kettle, null)).toEqual(money(4500));
    expect(unitPrice(kettle, GOLD)).toEqual(money(4050));
  });

  test("line totals and the half-dozen coffee discount", () => {
    const line = { sku: "A1", qty: 6, unitPrice: money(2400) };
    expect(lineTotal(line)).toEqual(money(14400));
    expect(bulkDiscount(line)).toEqual(money(720));
    expect(bulkDiscount({ ...line, qty: 5 })).toEqual(money(0));
  });

  test("subtotal", () => {
    const cart = addItem(addItem(emptyCart(), "A1", 1, money(2400)), "C1", 2, money(350));
    expect(subtotal(cart)).toEqual(money(3100));
  });

  test("percent off", () => {
    expect(percentOff(money(2800), money(2400))).toBe(14);
    expect(percentOff(money(0), money(100))).toBe(0);
  });
});
