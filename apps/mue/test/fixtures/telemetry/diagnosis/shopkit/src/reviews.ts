// Product reviews.
import type { ReviewPage, ReviewRecord } from "./api";
import { truncate } from "./format";
import type { Review, ReviewSet } from "./types";

export function reviewFromRecord(record: ReviewRecord): Review {
  return {
    sku: record.product_sku,
    author: record.author_name ?? "Anonymous",
    rating: Math.min(5, Math.max(1, Math.round(record.stars))),
    title: record.title,
    body: record.text,
    helpful: record.helpful_votes,
  };
}

export function averageRating(reviews: readonly Review[]): number {
  if (reviews.length === 0) return 0;
  const sum = reviews.reduce((n, r) => n + r.rating, 0);
  return Math.round((sum / reviews.length) * 10) / 10;
}

export function reviewSetFromPage(page: ReviewPage): ReviewSet {
  const items = page.reviews.map(reviewFromRecord);
  return { items: byHelpfulness(items), average: averageRating(items) };
}

export function byHelpfulness(reviews: readonly Review[]): Review[] {
  return [...reviews].sort((a, b) => b.helpful - a.helpful || b.rating - a.rating);
}

export function snippet(text: string, max = 90): string {
  return truncate(text.replace(/\s+/g, " ").trim(), max);
}

export function ratingHistogram(reviews: readonly Review[]): number[] {
  const counts = [0, 0, 0, 0, 0];
  for (const r of reviews) counts[r.rating - 1] = (counts[r.rating - 1] ?? 0) + 1;
  return counts;
}
