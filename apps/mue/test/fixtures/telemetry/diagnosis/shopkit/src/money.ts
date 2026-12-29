// Money is always an integer number of minor units (cents) plus an ISO currency code.

export interface Money {
  readonly amount: number;
  readonly currency: string;
}

export const DEFAULT_CURRENCY = "USD";

export function money(amount: number, currency: string = DEFAULT_CURRENCY): Money {
  return { amount: Math.round(amount), currency };
}

export function zero(currency: string = DEFAULT_CURRENCY): Money {
  return money(0, currency);
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new Error(`Cannot combine ${a.currency} and ${b.currency} amounts`);
  }
}

export function addMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amount + b.amount, a.currency);
}

export function subtractMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amount - b.amount, a.currency);
}

export function multiplyMoney(m: Money, factor: number): Money {
  return money(m.amount * factor, m.currency);
}

export function percentOf(m: Money, percent: number): Money {
  return money((m.amount * percent) / 100, m.currency);
}

export function sumMoney(amounts: readonly Money[], currency: string = DEFAULT_CURRENCY): Money {
  let total = zero(currency);
  for (const m of amounts) total = addMoney(total, m);
  return total;
}

export function minMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return a.amount <= b.amount ? a : b;
}

export function maxMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return a.amount >= b.amount ? a : b;
}

export function isZero(m: Money): boolean {
  return m.amount === 0;
}

export function sameMoney(a: Money, b: Money): boolean {
  return a.amount === b.amount && a.currency === b.currency;
}

export function compareMoney(a: Money, b: Money): number {
  assertSameCurrency(a, b);
  return a.amount - b.amount;
}
