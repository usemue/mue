// Loyalty points: one point per whole dollar spent, rewards every 500 points.
import type { Money } from "./money";
import type { User } from "./types";

export const POINTS_PER_REWARD = 500;
const GOLD_MULTIPLIER = 2;

export function pointsFor(total: Money, user: User | null): number {
  const base = Math.max(0, Math.floor(total.amount / 100));
  return user?.tier === "gold" ? base * GOLD_MULTIPLIER : base;
}

export function rewardsAvailable(points: number): number {
  return Math.floor(points / POINTS_PER_REWARD);
}

export function pointsToNextReward(points: number): number {
  return POINTS_PER_REWARD - (points % POINTS_PER_REWARD);
}

export function rewardProgress(points: number): number {
  return Math.round(((points % POINTS_PER_REWARD) / POINTS_PER_REWARD) * 100);
}
