// Display formatting: money, dates, counts, names and addresses.
import type { Money } from "./money";
import type { Address } from "./types";

const SYMBOLS: Readonly<Record<string, string>> = { USD: "$", CAD: "CA$", EUR: "€", GBP: "£" };

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function groupThousands(units: number): string {
  const digits = String(units);
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) groups.unshift(digits.slice(Math.max(0, end - 3), end));
  return groups.join(",");
}

export function formatMoney(m: Money): string {
  const symbol = SYMBOLS[m.currency] ?? `${m.currency} `;
  const sign = m.amount < 0 ? "-" : "";
  const abs = Math.abs(m.amount);
  const cents = String(abs % 100).padStart(2, "0");
  return `${sign}${symbol}${groupThousands(Math.floor(abs / 100))}.${cents}`;
}

export function formatDate(timestamp: number): string {
  const d = new Date(timestamp);
  const month = MONTH_NAMES[d.getUTCMonth()];
  if (month === undefined) throw new RangeError(`No month name for ${d.toISOString()}`);
  return `${month} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

export function formatDays([min, max]: readonly [number, number]): string {
  if (min === 0 && max === 0) return "today";
  return min === max ? plural(min, "day") : `${min}–${max} days`;
}

export function plural(count: number, word: string): string {
  return `${count} ${count === 1 ? word : `${word}s`}`;
}

export function initials(name: string): string {
  return name.trim().split(/\s+/).map((part) => part[0]!.toUpperCase()).join("").slice(0, 2);
}

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

export function formatAddress(a: Address): string {
  return `${a.line1}, ${a.city}, ${a.region} ${a.postal}, ${a.country}`;
}

export function formatPostal(postal: string, country: string): string {
  const compact = postal.replace(/\s+/g, "").toUpperCase();
  return country === "CA" && compact.length === 6 ? `${compact.slice(0, 3)} ${compact.slice(3)}` : compact;
}

export function stars(average: number): string {
  const full = Math.round(average);
  return "★".repeat(full) + "☆".repeat(Math.max(0, 5 - full));
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}
