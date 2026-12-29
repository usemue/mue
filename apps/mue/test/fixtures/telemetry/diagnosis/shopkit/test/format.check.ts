import { describe, expect, test } from "bun:test";
import { formatAddress, formatDays, formatMoney, formatPostal, initials, plural, stars, truncate } from "../src/format";
import { money } from "../src/money";

describe("format", () => {
  test("formats money with symbol, grouping and sign", () => {
    expect(formatMoney(money(2400))).toBe("$24.00");
    expect(formatMoney(money(1234567))).toBe("$12,345.67");
    expect(formatMoney(money(-505))).toBe("-$5.05");
    expect(formatMoney(money(1999, "CAD"))).toBe("CA$19.99");
    expect(formatMoney(money(100, "JPY"))).toBe("JPY 1.00");
  });

  test("pluralizes counts", () => {
    expect(plural(1, "item")).toBe("1 item");
    expect(plural(3, "item")).toBe("3 items");
  });

  test("initials", () => {
    expect(initials("Ana Lima")).toBe("AL");
    expect(initials("ben")).toBe("B");
  });

  test("addresses and postal codes", () => {
    expect(formatPostal("h2j2l3", "CA")).toBe("H2J 2L3");
    expect(formatPostal("97214", "US")).toBe("97214");
    expect(formatAddress({ line1: "1 Main St", city: "Springfield", region: "OR", postal: "97477", country: "US" })).toBe(
      "1 Main St, Springfield, OR 97477, US",
    );
  });

  test("days, stars and truncation", () => {
    expect(formatDays([2, 4])).toBe("2–4 days");
    expect(formatDays([1, 1])).toBe("1 day");
    expect(stars(4.6)).toBe("★★★★★");
    expect(stars(3.2)).toBe("★★★☆☆");
    expect(truncate("short", 10)).toBe("short");
    expect(truncate("a sentence that is far too long to show", 20)).toBe("a sentence that is…");
  });
});
