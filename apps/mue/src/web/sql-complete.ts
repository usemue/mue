// Autocomplete for the SQL box (ADR 0012): keywords, the tables the member reaches and their columns. Pure, so it is
// tested without a browser. Context comes from the text before the caret: after FROM/JOIN/UPDATE/INTO a table is
// expected; after `name.` the columns of that table (or of the table an alias names); elsewhere columns of the tables
// the statement mentions, then keywords and tables.

export interface SchemaTable { schema: string; name: string; kind?: string; columns: { name: string; type: string; masked?: boolean; pk?: boolean }[] }

export interface Suggestion {
  label: string;
  kind: "keyword" | "table" | "column" | "function";
  detail: string;
  /** Text put in place of the word being typed. */
  insert: string;
}

export interface Completion { from: number; to: number; items: Suggestion[] }

const KEYWORDS = [
  "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL", "LIKE", "ILIKE", "BETWEEN", "EXISTS", "AS", "DISTINCT",
  "JOIN", "LEFT JOIN", "RIGHT JOIN", "INNER JOIN", "FULL JOIN", "CROSS JOIN", "ON", "USING", "GROUP BY", "ORDER BY", "HAVING",
  "LIMIT", "OFFSET", "ASC", "DESC", "UNION", "UNION ALL", "WITH", "CASE", "WHEN", "THEN", "ELSE", "END", "INSERT INTO", "VALUES",
  "UPDATE", "SET", "DELETE FROM", "RETURNING", "TRUE", "FALSE", "EXPLAIN", "BEGIN", "COMMIT", "ROLLBACK",
];
const FUNCTIONS = ["count(", "sum(", "avg(", "min(", "max(", "coalesce(", "lower(", "upper(", "length(", "now()", "date_trunc(", "cast("];

/** Keywords after which the next word names a table. */
const TABLE_CONTEXT = /\b(from|join|update|into|table|describe|truncate)\s+([\w."]*)$/i;

const unquote = (s: string) => s.replace(/^"|"$/g, "").replace(/^`|`$/g, "");

function qualified(t: SchemaTable, defaultSchema: string): string {
  return t.schema === defaultSchema ? t.name : `${t.schema}.${t.name}`;
}

/** Tables the statement names, with their aliases: `from users u join orders as o`. */
export function tablesInStatement(sql: string, tables: SchemaTable[], defaultSchema: string): Map<string, SchemaTable> {
  const out = new Map<string, SchemaTable>();
  const re = /\b(?:from|join|update|into)\s+([\w."`]+)(?:\s+(?:as\s+)?(?!(?:where|on|using|join|left|right|inner|full|cross|set|values|group|order|limit|natural)\b)(\w+))?/gi;
  for (const m of sql.matchAll(re)) {
    const ref = m[1]!.split(".").map(unquote);
    const t = ref.length === 2
      ? tables.find((x) => x.schema.toLowerCase() === ref[0]!.toLowerCase() && x.name.toLowerCase() === ref[1]!.toLowerCase())
      : tables.find((x) => x.name.toLowerCase() === ref[0]!.toLowerCase() && x.schema === defaultSchema) ?? tables.find((x) => x.name.toLowerCase() === ref[0]!.toLowerCase());
    if (!t) continue;
    out.set(t.name.toLowerCase(), t);
    if (m[2]) out.set(m[2].toLowerCase(), t);
  }
  return out;
}

function rank(label: string, word: string): number {
  const l = label.toLowerCase(), w = word.toLowerCase();
  if (!w) return 1;
  if (l.startsWith(w)) return 0;
  if (l.includes(`_${w}`) || l.includes(`.${w}`)) return 1;
  return l.includes(w) ? 2 : -1;
}

function columnItems(t: SchemaTable): Suggestion[] {
  return t.columns.map((c) => ({ label: c.name, kind: "column" as const, detail: `${t.name} · ${c.type}${c.pk ? " · key" : ""}${c.masked ? " · hidden (****)" : ""}`, insert: c.name }));
}

/**
 * Suggestions for the caret at `pos`. `explicit` (Ctrl+Space) also answers on an empty word. Uppercase keywords
 * follow the case the member is typing in.
 */
export function complete(sql: string, pos: number, tables: SchemaTable[], defaultSchema: string, explicit = false): Completion | null {
  const before = sql.slice(0, pos);
  // Never inside a string literal or a comment.
  const quotes = (before.match(/'/g) ?? []).length;
  if (quotes % 2 === 1 || /--[^\n]*$/.test(before)) return null;
  const word = /[\w$]*$/.exec(before)![0];
  const from = pos - word.length;
  const to = pos + /^[\w$]*/.exec(sql.slice(pos))![0].length;
  const lower = word === word.toLowerCase() && word !== "";
  const pick = (items: Suggestion[]) => {
    const scored = items.map((s) => ({ s, r: rank(s.label, word) })).filter((x) => x.r >= 0 && x.s.label.toLowerCase() !== word.toLowerCase());
    scored.sort((a, b) => a.r - b.r);
    const seen = new Set<string>();
    return scored.map((x) => x.s).filter((s) => !seen.has(`${s.kind}:${s.label}`) && seen.add(`${s.kind}:${s.label}`)).slice(0, 50);
  };
  const keywordCase = (k: string) => (lower ? k.toLowerCase() : k);

  // `alias.` or `table.`: that table's columns; `schema.`: its tables.
  const dotted = /([\w$"`]+)\.([\w$]*)$/.exec(before);
  if (dotted) {
    const owner = unquote(dotted[1]!).toLowerCase();
    const named = tablesInStatement(sql, tables, defaultSchema).get(owner)
      ?? tables.find((t) => t.name.toLowerCase() === owner && t.schema === defaultSchema) ?? tables.find((t) => t.name.toLowerCase() === owner);
    const inSchema = tables.filter((t) => t.schema.toLowerCase() === owner);
    const items = [...(named ? columnItems(named) : []), ...inSchema.map((t) => ({ label: t.name, kind: "table" as const, detail: `${t.kind ?? "table"} · ${t.columns.length} columns`, insert: t.name }))];
    return items.length ? { from, to, items: pick(items) } : null;
  }
  if (!word && !explicit) return null;

  if (TABLE_CONTEXT.test(before)) {
    const items = tables.map((t) => ({ label: qualified(t, defaultSchema), kind: "table" as const, detail: `${t.kind ?? "table"} · ${t.columns.length} columns`, insert: qualified(t, defaultSchema) }));
    const out = pick(items);
    return out.length ? { from, to, items: out } : null;
  }

  const mentioned = [...new Set(tablesInStatement(sql, tables, defaultSchema).values())];
  const items: Suggestion[] = [
    ...mentioned.flatMap(columnItems),
    ...KEYWORDS.map((k) => ({ label: keywordCase(k), kind: "keyword" as const, detail: "keyword", insert: keywordCase(k) })),
    ...FUNCTIONS.map((f) => ({ label: f, kind: "function" as const, detail: "function", insert: f })),
    ...tables.map((t) => ({ label: qualified(t, defaultSchema), kind: "table" as const, detail: `${t.kind ?? "table"}`, insert: qualified(t, defaultSchema) })),
    // Columns of tables not named yet come last: useful while the FROM is still to be written.
    ...(mentioned.length ? [] : tables.flatMap(columnItems)),
  ];
  const out = pick(items);
  return out.length ? { from, to, items: out } : null;
}

/** The text after accepting `s`, and where the caret goes. */
export function accept(sql: string, c: Completion, s: Suggestion): { text: string; caret: number } {
  const text = sql.slice(0, c.from) + s.insert + sql.slice(c.to);
  return { text, caret: c.from + s.insert.length };
}
