// In-memory sliding windows (one server node): hooks' deliveries and failed class-token enrolments.

/**
 * Times within the last `windowMs`, per key. At most `maxKeys` keys are kept: recording a new one past that drops the
 * key least recently recorded, so a caller that varies its key cannot grow the map.
 */
export function slidingWindow(windowMs: number, maxKeys = 10_000) {
  const hits = new Map<string, number[]>();
  const recent = (key: string, now: number) => (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  return {
    /** Hits on `key` within the window. */
    count(key: string): number {
      const list = recent(key, Date.now());
      if (!list.length) hits.delete(key);
      return list.length;
    },
    /** Record a hit on `key` now; returns its hits within the window, this one included. */
    record(key: string): number {
      const now = Date.now();
      const list = [...recent(key, now), now];
      hits.delete(key); // re-inserted last: Map order is least recently recorded first
      hits.set(key, list);
      while (hits.size > maxKeys) hits.delete(hits.keys().next().value!);
      return list.length;
    },
    /** Take back the last hit recorded on `key` (a hit for work that did not happen). */
    forget(key: string): void {
      const list = hits.get(key);
      list?.pop();
      if (list && !list.length) hits.delete(key);
    },
  };
}

/** Set `key` last in `map`; full, the oldest entry goes, never all at once. */
export function putCapped<V>(map: Map<string, V>, key: string, value: V, max = 10_000): void {
  map.delete(key);
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, value);
}
