// Workflow schedules in the web form: a list of times and weekdays, stored as one cron per distinct
// minute ("9:00 and 15:30" is two crons). Anything the form cannot show stays raw cron.

export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export interface SimpleSchedule {
  times: string[]; // "HH:MM", sorted
  days: number[]; // 0 = Sunday, sorted
}

function numbers(field: string, lo: number, hi: number): number[] | null {
  if (field === "*") return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]), b = m[2] !== undefined ? Number(m[2]) : a;
    if (a < lo || b > hi || a > b) return null;
    for (let i = a; i <= b; i++) out.add(i);
  }
  return [...out].sort((x, y) => x - y);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The form's view of a cron field, or null when it needs raw cron (steps, month or day-of-month rules). */
export function parseSimple(cron: string | readonly string[]): SimpleSchedule | null {
  const list = typeof cron === "string" ? [cron] : cron;
  if (!list.length) return null;
  const times = new Set<string>();
  let days: string | null = null;
  for (const c of list) {
    const f = c.trim().split(/\s+/);
    if (f.length !== 5 || f[2] !== "*" || f[3] !== "*") return null;
    const mins = numbers(f[0]!, 0, 59), hours = numbers(f[1]!, 0, 23);
    // Sunday may be written 7.
    const dow = numbers(f[4]!.replace(/\b7\b/g, "0"), 0, 6);
    if (!mins || !hours || !dow || f[0] === "*" || f[1] === "*") return null;
    const key = dow.join(",");
    if (days !== null && days !== key) return null;
    days = key;
    for (const h of hours) for (const m of mins) times.add(`${pad(h)}:${pad(m)}`);
  }
  return { times: [...times].sort(), days: days!.split(",").map(Number) };
}

function compress(ns: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < ns.length; ) {
    let j = i;
    while (j + 1 < ns.length && ns[j + 1] === ns[j]! + 1) j++;
    out.push(j - i >= 2 ? `${ns[i]}-${ns[j]}` : ns.slice(i, j + 1).join(","));
    i = j + 1;
  }
  return out.join(",");
}

/** Times and days as cron: one expression per distinct minute. A single one stays a plain string. */
export function toCron(s: SimpleSchedule): string | string[] {
  const dow = s.days.length === 7 ? "*" : compress([...s.days].sort((a, b) => a - b));
  const byMinute = new Map<number, number[]>();
  for (const t of [...new Set(s.times)].sort()) {
    const [h, m] = t.split(":").map(Number) as [number, number];
    byMinute.set(m, [...(byMinute.get(m) ?? []), h]);
  }
  const list = [...byMinute].map(([m, hs]) => `${m} ${compress(hs.sort((a, b) => a - b))} * * ${dow}`);
  return list.length === 1 ? list[0]! : list;
}

/** A workflow's name in buttons: its title without the {{date}} placeholder. */
export function workflowName(title: string): string {
  return title.replace(/\s*\{\{date\}\}\s*/g, " ").trim() || title;
}

/** "Mon–Fri at 09:00, 21:00", or the raw cron. */
export function describe(cron: string | readonly string[], tz: string): string {
  const s = parseSimple(cron);
  if (!s) return `cron ${(typeof cron === "string" ? [cron] : cron).join(" · ")} (${tz})`;
  const d = s.days.join(",");
  const days = d === "0,1,2,3,4,5,6" ? "Every day" : d === "0,6" ? "Weekends" : compress(s.days).split(",").map((r) => r.split("-").map((n) => DAYS[Number(n)]).join("–")).join(", ");
  return `${days} at ${s.times.join(", ")} (${tz})`;
}
