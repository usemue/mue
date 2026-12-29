// Recently viewed products, newest first.

export const RECENT_LIMIT = 5;

export function pushRecent(list: readonly string[], sku: string, limit = RECENT_LIMIT): string[] {
  return [sku, ...list.filter((s) => s !== sku)].slice(0, limit);
}

export function recentExcept(list: readonly string[], sku: string): string[] {
  return list.filter((s) => s !== sku);
}
