// The product catalog. Variant SKUs are the base SKU plus a suffix ("T2-M").
import { money } from "./money";
import type { Category, Product } from "./types";

export const CATEGORIES: readonly Category[] = ["coffee", "gear", "accessories", "apparel", "gifts"];

export const PRODUCTS: readonly Product[] = [
  {
    sku: "A1", name: "Espresso Beans 1 kg", category: "coffee", weightGrams: 1000,
    description: "A dark, chocolatey blend roasted for espresso.",
    price: money(2400), compareAt: money(2800), tags: ["espresso", "dark", "beans"],
    rating: { average: 4.6, count: 128 },
  },
  {
    sku: "A2", name: "Decaf Beans 500 g", category: "coffee", weightGrams: 500,
    description: "Swiss-water decaf with a soft caramel finish.",
    price: money(1350), tags: ["decaf", "beans"], rating: { average: 4.1, count: 37 },
  },
  {
    sku: "A3", name: "Single Origin Sampler", category: "coffee", weightGrams: 750,
    description: "Three 250 g bags from this season's single origins.",
    price: money(3600), compareAt: money(3900), tags: ["sampler", "light", "beans"],
  },
  {
    sku: "B2", name: "Pour-over Kettle", category: "gear", weightGrams: 1200,
    description: "A 1 l gooseneck kettle with a built-in thermometer.",
    price: money(4500), tags: ["kettle", "pour-over"], rating: { average: 4.4, count: 52 },
  },
  {
    sku: "B3", name: "Burr Grinder", category: "gear", weightGrams: 3100,
    description: "Conical steel burrs, 40 grind settings.",
    price: money(12900), compareAt: money(14900), tags: ["grinder", "burr"], rating: { average: 4.8, count: 211 },
  },
  {
    sku: "B4", name: "Digital Scale", category: "gear", weightGrams: 450,
    description: "0.1 g resolution with a built-in timer.",
    price: money(3800), tags: ["scale", "timer"],
  },
  {
    sku: "C1", name: "Paper Filters (100)", category: "accessories", weightGrams: 200,
    description: "Unbleached cone filters, size 02.",
    price: money(350), tags: ["filters", "pour-over"], rating: { average: 4.0, count: 19 },
  },
  {
    sku: "C2", name: "Cleaning Tablets", category: "accessories", weightGrams: 150,
    description: "Twenty tablets for espresso machine back-flushing.",
    price: money(900), tags: ["cleaning", "espresso"],
  },
  {
    sku: "T2", name: "Barista Apron", category: "apparel", weightGrams: 300,
    description: "Waxed canvas with leather straps.",
    price: money(3200), tags: ["apron", "canvas"], rating: { average: 4.3, count: 14 },
    variants: [{ sku: "T2-S", label: "Small" }, { sku: "T2-M", label: "Medium" }, { sku: "T2-L", label: "Large" }],
  },
  {
    sku: "T3", name: "Logo Mug", category: "apparel", weightGrams: 400,
    description: "A 350 ml stoneware mug.",
    price: money(1600), tags: ["mug"],
    variants: [{ sku: "T3-BLK", label: "Black" }, { sku: "T3-WHT", label: "White" }],
  },
  {
    sku: "D1", name: "Gift Card $25", category: "gifts", weightGrams: 0,
    description: "Delivered by email, never expires.",
    price: money(2500), tags: ["gift", "digital"],
  },
];

const BY_SKU = new Map(PRODUCTS.map((p) => [p.sku, p]));

export function baseSku(sku: string): string {
  return sku.split("-")[0] ?? sku;
}

export function findProduct(sku: string): Product | undefined {
  return BY_SKU.get(baseSku(sku));
}

export function requireProduct(sku: string): Product {
  const product = findProduct(sku);
  if (!product) throw new Error(`Unknown product ${sku}`);
  return product;
}

export function variantLabel(sku: string): string | null {
  const product = findProduct(sku);
  return product?.variants?.find((v) => v.sku === sku)?.label ?? null;
}

export function displayName(sku: string): string {
  const product = requireProduct(sku);
  const label = variantLabel(sku);
  return label ? `${product.name} (${label})` : product.name;
}

export function listProducts(category: Category | null = null): Product[] {
  return PRODUCTS.filter((p) => category === null || p.category === category);
}

export function isCategory(value: string): value is Category {
  return (CATEGORIES as readonly string[]).includes(value);
}

export function hasVariants(product: Product): boolean {
  return (product.variants?.length ?? 0) > 0;
}
