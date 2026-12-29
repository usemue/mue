import { describe, expect, test } from "bun:test";
import { addMoney, compareMoney, money, percentOf, subtractMoney, sumMoney, zero } from "../src/money";

describe("money", () => {
  test("adds and subtracts in minor units", () => {
    expect(addMoney(money(1050), money(250))).toEqual(money(1300));
    expect(subtractMoney(money(1050), money(250))).toEqual(money(800));
  });

  test("rounds percentages to whole cents", () => {
    expect(percentOf(money(2399), 10)).toEqual(money(240));
    expect(percentOf(money(1000), 14.975)).toEqual(money(150));
  });

  test("sums a list, starting from zero", () => {
    expect(sumMoney([money(100), money(200), money(300)])).toEqual(money(600));
    expect(sumMoney([])).toEqual(zero());
  });

  test("refuses to mix currencies", () => {
    expect(() => addMoney(money(100, "USD"), money(100, "CAD"))).toThrow("Cannot combine USD and CAD amounts");
    expect(() => compareMoney(money(1, "EUR"), money(1, "USD"))).toThrow();
  });
});
