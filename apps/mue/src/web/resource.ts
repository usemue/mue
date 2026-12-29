// Reading a Solid resource that failed throws its error, which reaches the app's error boundary and
// takes the page (and its navigation) with it. Pages that show their own message on failure read
// through `loaded`.

/** A resource's value once it has loaded; undefined while it loads or after it failed. */
export const loaded = <T>(r: { (): T | undefined; error?: unknown }): T | undefined => (r.error ? undefined : r());

/**
 * A resource read that never throws (a failed refetch must not take the page down): while the resource refetches or is
 * in error it returns the last good value, and `error()` says why. Create it once, in a page's body; read nothing else.
 *
 * The last good value belongs to the source `key` it was loaded for (pass the resource's source; omit it for a fixed
 * source). Once the key changes, that value is gone: while the new key loads or after its fetch failed this returns
 * undefined, never another key's data under this one's actions. A null or false key (no fetch) has no value.
 */
export function kept<T>(
  r: { readonly latest: T | undefined; readonly error?: unknown; readonly state: string },
  key: () => unknown = () => true,
): { (): T | undefined; error: () => unknown } {
  let last: { key: unknown; value: T | undefined } | undefined;
  const value = () => {
    const k = key();
    if (k == null || k === false) return undefined;
    if (r.error === undefined && r.state === "ready") last = { key: k, value: r.latest };
    return last && last.key === k ? last.value : undefined;
  };
  return Object.assign(value, { error: () => r.error });
}
