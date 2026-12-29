// Domain types shared across the app.
import type { Money } from "./money";

export type Category = "coffee" | "gear" | "accessories" | "apparel" | "gifts";

export interface RatingSummary {
  readonly average: number;
  readonly count: number;
}

export interface Variant {
  readonly sku: string;
  readonly label: string;
}

export interface Product {
  readonly sku: string;
  readonly name: string;
  readonly category: Category;
  readonly description: string;
  readonly price: Money;
  readonly compareAt?: Money;
  readonly weightGrams: number;
  readonly tags: readonly string[];
  readonly variants?: readonly Variant[];
  readonly rating?: RatingSummary;
}

export interface CartLine {
  readonly sku: string;
  readonly qty: number;
  readonly unitPrice: Money;
}

export interface AppliedPromo {
  readonly code: string;
  readonly discount: Money;
}

export interface Cart {
  readonly items: readonly CartLine[];
  readonly currency: string;
  readonly promo: AppliedPromo | null;
}

export interface Address {
  readonly line1: string;
  readonly city: string;
  readonly region: string;
  readonly postal: string;
  readonly country: string;
}

export type Tier = "standard" | "gold";

export interface User {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly tier: Tier;
  readonly points: number;
  readonly address?: Address;
}

export type ShippingMethod = "standard" | "express" | "pickup";

export type DeliveryMethod = ShippingMethod | "digital";

export type OrderStatus = "placed" | "shipped" | "delivered" | "ready" | "cancelled";

export interface Order {
  readonly id: string;
  readonly placedAt: number;
  readonly status: OrderStatus;
  readonly method: DeliveryMethod;
  readonly items: readonly CartLine[];
  readonly total: Money;
  readonly shipTo?: Address;
}

export interface Review {
  readonly sku: string;
  readonly author: string;
  readonly rating: number;
  readonly title: string;
  readonly body: string;
  readonly helpful: number;
}

export interface ReviewSet {
  readonly items: readonly Review[];
  readonly average: number;
}

export interface WishItem {
  readonly sku: string;
  readonly addedAt: number;
}

export interface ShippingQuote {
  readonly method: ShippingMethod;
  readonly cost: Money;
  readonly days: readonly [number, number];
}
