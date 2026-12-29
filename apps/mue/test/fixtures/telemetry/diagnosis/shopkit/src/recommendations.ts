// "Customers also bought": products that appear in past orders together with what is in the cart.
import { baseSku, findProduct } from "./catalog";
import type { Cart, Order, Product } from "./types";

export function alsoBought(cart: Cart, orders: readonly Order[], limit = 3): Product[] {
  const inCart = new Set(cart.items.map((line) => baseSku(line.sku)));
  const counts = new Map<string, number>();
  for (const order of orders) {
    const skus = new Set(order.items.map((line) => baseSku(line.sku)));
    if (![...skus].some((sku) => inCart.has(sku))) continue;
    for (const sku of skus) if (!inCart.has(sku)) counts.set(sku, (counts.get(sku) ?? 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const products: Product[] = [];
  for (const [sku] of ranked) {
    const product = findProduct(sku);
    if (product && product.weightGrams > 0) products.push(product);
  }
  return products.slice(0, limit);
}
