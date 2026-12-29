import { describe, expect, test } from "bun:test";
import { adjust, available, INITIAL_STOCK, isLow, release, stockLabel } from "../src/inventory";

describe("inventory", () => {
  test("availability and labels", () => {
    expect(available(INITIAL_STOCK, "A1")).toBe(12);
    expect(available(INITIAL_STOCK, "D1")).toBe(Number.POSITIVE_INFINITY);
    expect(stockLabel(INITIAL_STOCK, "B4")).toBe("Out of stock");
    expect(stockLabel(INITIAL_STOCK, "A3")).toBe("Only 2 left");
    expect(stockLabel(INITIAL_STOCK, "C1")).toBe("In stock");
    expect(stockLabel(INITIAL_STOCK, "D1")).toBe("Available");
    expect(isLow(INITIAL_STOCK, "T2-L")).toBe(true);
  });

  test("releasing never goes below zero", () => {
    const stock = { ...INITIAL_STOCK, A1: { onHand: 12, reserved: 2 } };
    expect(release(stock, "A1", 5)["A1"]).toEqual({ onHand: 12, reserved: 0 });
    expect(adjust(stock, "A1", 2, 1)["A1"]).toEqual({ onHand: 12, reserved: 1 });
  });
});
