import { describe, expect, test } from "bun:test";
import { addItem, emptyCart, findLine, itemCount, MAX_LINE_QTY, mergeCarts, removeItem, setQty } from "../src/cart";
import { money } from "../src/money";

const PRICE = money(2400);

describe("cart", () => {
  test("adding the same SKU twice grows one line", () => {
    let cart = addItem(emptyCart(), "A1", 1, PRICE);
    cart = addItem(cart, "A1", 2, PRICE);
    expect(cart.items).toHaveLength(1);
    expect(findLine(cart, "A1")?.qty).toBe(3);
    expect(itemCount(cart)).toBe(3);
  });

  test("a line never exceeds the maximum quantity", () => {
    const cart = addItem(emptyCart(), "C1", MAX_LINE_QTY + 5, money(350));
    expect(findLine(cart, "C1")?.qty).toBe(MAX_LINE_QTY);
  });

  test("removing and zeroing a line", () => {
    const cart = addItem(addItem(emptyCart(), "A1", 1, PRICE), "C1", 2, money(350));
    expect(removeItem(cart, "A1").items.map((l) => l.sku)).toEqual(["C1"]);
    expect(setQty(cart, "C1", 0).items.map((l) => l.sku)).toEqual(["A1"]);
  });

  test("setting a quantity", () => {
    const cart = setQty(addItem(emptyCart(), "A1", 1, PRICE), "A1", 4);
    expect(findLine(cart, "A1")?.qty).toBe(4);
    expect(itemCount(cart)).toBe(4);
  });

  test("merging keeps the larger quantity for a SKU in both carts", () => {
    const guest = addItem(emptyCart(), "A1", 3, PRICE);
    const saved = addItem(emptyCart(), "A1", 1, PRICE);
    expect(findLine(mergeCarts(guest, saved), "A1")?.qty).toBe(3);
    expect(mergeCarts(emptyCart(), saved)).toEqual(saved);
  });
});
