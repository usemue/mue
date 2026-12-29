// Feature flags. The host page provides the values on `globalThis.__SHOPKIT_FLAGS__`; anything missing is off.

export interface Flags {
  readonly compareAtPricing?: boolean;
  readonly expressShipping?: boolean;
  readonly loyaltyPoints?: boolean;
  readonly reviewSnippets?: boolean;
}

export type FlagName = keyof Flags;

const KNOWN: readonly FlagName[] = ["compareAtPricing", "expressShipping", "loyaltyPoints", "reviewSnippets"];

function currentFlags(): Flags {
  const host = globalThis as { __SHOPKIT_FLAGS__?: Flags };
  return host.__SHOPKIT_FLAGS__ ?? {};
}

export function flag(name: FlagName): boolean {
  return currentFlags()[name] === true;
}

export function enabledFlags(): FlagName[] {
  return KNOWN.filter((name) => flag(name));
}
