import { describe, expect, test } from "bun:test";
import { averageRating, ratingHistogram, reviewFromRecord, reviewSetFromPage, snippet } from "../src/reviews";

const record = { product_sku: "A1", author_name: null, stars: 4.4, title: "Fine", text: "Good  beans.", helpful_votes: 2 };

describe("reviews", () => {
  test("converts records", () => {
    expect(reviewFromRecord(record)).toEqual({ sku: "A1", author: "Anonymous", rating: 4, title: "Fine", body: "Good  beans.", helpful: 2 });
  });

  test("averages and histogram", () => {
    const set = reviewSetFromPage({ reviews: [record, { ...record, stars: 5, helpful_votes: 9 }], total: 2 });
    expect(set.average).toBe(4.5);
    expect(set.items[0]?.helpful).toBe(9);
    expect(averageRating([])).toBe(0);
    expect(ratingHistogram(set.items)).toEqual([0, 0, 0, 1, 1]);
  });

  test("snippets collapse whitespace", () => {
    expect(snippet("Good  beans.\nReally.")).toBe("Good beans. Really.");
  });
});
