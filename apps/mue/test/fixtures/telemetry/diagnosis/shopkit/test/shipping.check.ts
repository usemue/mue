import { describe, expect, test } from "bun:test";
import { addItem, emptyCart } from "../src/cart";
import { money } from "../src/money";
import { bracketCost, quoteShipping, zoneFor } from "../src/shipping";
import type { Address } from "../src/types";

const MONTREAL: Address = { line1: "1 Rue Peel", city: "Montréal", region: "QC", postal: "H3C 0A1", country: "CA" };
const BOSTON: Address = { line1: "1 Beacon St", city: "Boston", region: "MA", postal: "02108", country: "US" };

describe("shipping", () => {
  test("zones", () => {
    expect(zoneFor(BOSTON)).toBe("domestic");
    expect(zoneFor(MONTREAL)).toBe("near");
    expect(zoneFor({ ...BOSTON, country: "fr" })).toBe("international");
  });

  test("brackets by weight", () => {
    expect(bracketCost("domestic", 400)).toEqual(money(500));
    expect(bracketCost("domestic", 1500)).toEqual(money(900));
    expect(bracketCost("near", 25_000)).toEqual(money(3200));
  });

  test("quotes", () => {
    const cart = addItem(emptyCart(), "A1", 1, money(2400));
    expect(quoteShipping(cart, BOSTON, "standard")).toEqual({ method: "standard", cost: money(900), days: [2, 4] });
    expect(quoteShipping(cart, BOSTON, "express").cost).toEqual(money(1800));
    expect(quoteShipping(cart, MONTREAL, "pickup").cost).toEqual(money(0));
  });

  test("digital-only carts ship free", () => {
    const cart = addItem(emptyCart(), "D1", 1, money(2500));
    expect(quoteShipping(cart, BOSTON, "standard").cost).toEqual(money(0));
  });
});
