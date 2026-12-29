// Sales tax by destination. Rates are percentages.
import { percentOf, type Money } from "./money";
import type { Address } from "./types";

const RATES: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  US: { CA: 7.25, NY: 8.875, OR: 0, WA: 6.5, TX: 6.25 },
  CA: { QC: 14.975, ON: 13, BC: 12, AB: 5 },
};

const COUNTRY_DEFAULT: Readonly<Record<string, number>> = { US: 0, CA: 5 };

export function taxRate(address: Address): number {
  const country = address.country.toUpperCase();
  return RATES[country]?.[address.region.toUpperCase()] ?? COUNTRY_DEFAULT[country] ?? 0;
}

export function taxFor(amount: Money, address: Address): Money {
  return percentOf(amount, taxRate(address));
}

export function taxLabel(address: Address): string {
  const rate = taxRate(address);
  return rate === 0 ? "No sales tax" : `Tax (${rate}%)`;
}
