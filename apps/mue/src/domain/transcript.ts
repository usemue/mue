// A `maximum` transcript (ADR 0006) is T3 Code's thread transcript: its `items`, each a projected
// turn item. The server keeps them as `run_items` rows (`toRunItem`, `fromRunItem`); this renders
// them as readable text for `mue transcript` and the web page, and as the `normal` level's text.
// Pure, and tolerant of item types it does not know (they get one line) and of fields whose shape
// drifted or was edited in SQL (a wrong type renders as text, never throws).

type Row = Record<string, any>;

/** One projected turn item: `{ position, visibility, sourceThreadId, sourceItemId, item }`. */
export type TranscriptItem = Row;

const CLIP_LINES = 40;
const CLIP_CHARS = 4000;
/** The normal level keeps the last 200 turns, as the wrapper's snapshot (`turnLimit=200`) does. */
const NORMAL_TURNS = 200;

export const isObject = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);

/** Long text clipped to its first lines unless `full`. */
export function clip(text: string, full: boolean): string {
  if (full) return text;
  const lines = text.split("\n");
  let out = lines.slice(0, CLIP_LINES).join("\n");
  if (out.length > CLIP_CHARS) out = out.slice(0, CLIP_CHARS);
  return out.length < text.length ? `${out}\n… (${text.length - out.length} more characters; --full for everything)` : text;
}

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v, null, 2));
const list = (v: unknown): string => (Array.isArray(v) ? v.map(str).join(", ") : str(v));
const fence = (text: string, full: boolean): string => (text ? `\`\`\`\n${clip(text, full).replace(/```/g, "ˋˋˋ")}\n\`\`\`` : "");
const block = (...parts: string[]): string => parts.filter(Boolean).join("\n\n");

/** The item inside a projected row (or the row itself, if it is a bare item); null if neither is an object. */
const itemOf = (row: unknown): Row | null => (!isObject(row) ? null : isObject(row["item"]) ? row["item"] : row);
const byPosition = (rows: unknown[]): Row[] =>
  rows.filter(isObject).sort((a, b) => (Number(a["position"]) || 0) - (Number(b["position"]) || 0));

function renderItem(i: Row, full: boolean): string {
  const type = str(i["type"]);
  switch (type) {
    case "user_message":
      return block("## prompt", str(i["text"]));
    case "assistant_message":
      return block("## agent", str(i["text"]));
    case "reasoning":
      return i["text"] ? block("### reasoning", str(i["text"])) : "";
    case "command_execution":
      return block(
        `### command${i["exitCode"] !== undefined ? ` (exit ${str(i["exitCode"])})` : ""}${i["status"] === "failed" || i["outputIndicatesFailure"] ? " failed" : ""}`,
        fence(str(i["input"]), true),
        i["outputOmitted"] ? "(output omitted by T3)" : fence(str(i["output"]), full),
      );
    case "dynamic_tool":
      return block(
        `### tool ${str(i["toolName"]) || "(unnamed)"}${i["status"] === "failed" ? " failed" : ""}`,
        fence(str(i["input"]), full),
        i["outputOmitted"] ? "(output omitted by T3)" : fence(str(i["output"]), full),
      );
    case "file_change":
      return block(`### edit ${str(i["fileName"])}${i["additions"] !== undefined ? ` (+${str(i["additions"])} -${str(i["deletions"] ?? 0)})` : ""}`, fence(str(i["diffStr"]), full));
    case "file_search":
    case "web_search":
      return `### ${type.replace("_", " ")}: ${list(i["pattern"] ?? i["patterns"])}`;
    case "todo_list":
      return block("### todo", (Array.isArray(i["steps"]) ? i["steps"] : [i["steps"]]).filter((s) => s !== undefined && s !== null)
        .map((s) => (isObject(s) ? `- [${s["status"] === "completed" ? "x" : " "}] ${str(s["text"])}` : `- ${str(s)}`)).join("\n"));
    case "subagent":
      return block(`### subagent (${str(i["driver"]) || "?"})`, clip(str(i["prompt"]), full), i["result"] ? block("result:", clip(str(i["result"]), full)) : "");
    case "error": {
      const f = isObject(i["failure"]) ? i["failure"] : {};
      return `### error: ${str(f["message"] ?? f["class"] ?? i["failure"])}`;
    }
    case "compaction":
    case "handoff":
      return block(`### ${type}`, clip(str(i["summary"]), full));
    case "checkpoint":
      return `- checkpoint: ${Array.isArray(i["files"]) ? i["files"].length : 0} files`;
    default:
      return `- ${type}: ${str(i["title"] ?? i["message"] ?? i["prompt"] ?? i["reason"] ?? "").slice(0, 200)}`;
  }
}

/** The items as text, in T3's order: messages, reasoning, each tool call with input, exit code and output. */
export function renderTranscript(items: unknown[], opts: { full?: boolean } = {}): string {
  const full = !!opts.full;
  return byPosition(Array.isArray(items) ? items : [])
    .map(itemOf)
    .map((i) => (i ? renderItem(i, full) : ""))
    .filter(Boolean)
    .join("\n\n");
}

// ---- the normal level ------------------------------------------------------------------------

/** A message as the normal level shows it. */
export const messageBlock = (role: "agent" | "prompt", text: string): string => `## ${role}\n\n${text}`;
/**
 * A tool step (anything but a message) as the normal level shows it: one line, no output. `limit`
 * cuts the text; the wrapper passes none, so the server's scrub sees each value whole before its cut.
 */
export const stepLine = (i: Row, limit?: number): string =>
  `- ${i["type"]}: ${String(i["title"] ?? i["message"] ?? (isObject(i["failure"]) ? i["failure"]["message"] : undefined) ?? "").slice(0, limit)}`;

/**
 * The normal level's text from T3's items: what the wrapper renders from its snapshot (messages and
 * one line per tool step, last 200 turns, no tool output or exit detail). The server uses it when a
 * channel allows less than the maximum it was sent.
 */
export function renderNormal(items: unknown[]): string {
  const rows = byPosition(Array.isArray(items) ? items : []).map(itemOf).filter((i): i is Row => !!i);
  const turns = [...new Set(rows.map((i) => i["runId"]).filter((r) => typeof r === "string"))].slice(-NORMAL_TURNS);
  const kept = new Set(turns);
  return rows
    .filter((i) => typeof i["runId"] !== "string" || kept.has(i["runId"]))
    .map((i) => {
      if (i["type"] === "user_message" || i["type"] === "assistant_message") {
        return typeof i["text"] === "string" ? messageBlock(i["type"] === "assistant_message" ? "agent" : "prompt", i["text"]) : "";
      }
      return stepLine(i, 200);
    })
    .filter(Boolean)
    .join("\n\n");
}

/** The last agent message: a run's summary when only T3's items are at hand. */
export function summaryOf(items: unknown[]): string {
  const last = byPosition(Array.isArray(items) ? items : []).map(itemOf).filter((i) => i?.["type"] === "assistant_message" && typeof i["text"] === "string").at(-1);
  return String(last?.["text"] ?? "");
}

// ---- rows ------------------------------------------------------------------------------------

/** A `run_items` row (migration 0015), without its claim. */
export interface RunItem {
  position: number;
  type: string;
  status: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  title: string | null;
  tool_name: string | null;
  exit_code: number | null;
  input: string | null;
  output: string | null;
  text: string | null;
  extra: Row | null;
  source: Row | null;
}

const COLUMNS: Record<string, keyof RunItem> = {
  type: "type", status: "status", startedAt: "started_at", completedAt: "completed_at", title: "title",
  toolName: "tool_name", exitCode: "exit_code", input: "input", output: "output", text: "text",
};

// A high surrogate not followed by a low one, or a low one not preceded by a high one.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A value Postgres text and jsonb can hold: every string (keys too) loses NUL and lone surrogate
 * halves (half an emoji cut by a clip), each replaced by U+FFFD. jsonb refuses both.
 */
export function storable(v: unknown): unknown {
  if (typeof v === "string") return v.replaceAll("\u0000", "�").replace(LONE_SURROGATE, "�");
  if (Array.isArray(v)) return v.map(storable);
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [storable(k) as string, storable(x)]));
  return v;
}

const time = (v: unknown): Date | null => {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * One projected item as a row. A field goes to its column when it has the column's type (input,
 * output and text also take a structured value, as its JSON); anything else stays in `extra`, so
 * reading the row back gives the item. Throws on a row that is not an object.
 */
export function toRunItem(row: unknown, position: number): RunItem {
  const clean = storable(row);
  if (!isObject(clean)) throw new TypeError("a transcript item must be an object");
  if (clean["item"] !== undefined && !isObject(clean["item"])) throw new TypeError("a transcript item's `item` must be an object");
  const { item, position: _p, ...source } = clean;
  const i: Row = isObject(item) ? item : {};
  const out: RunItem = { position, type: "unknown", status: null, started_at: null, completed_at: null, title: null, tool_name: null, exit_code: null, input: null, output: null, text: null, extra: null, source: Object.keys(source).length ? source : null };
  const extra: Row = {};
  for (const [k, v] of Object.entries(i)) {
    const col = COLUMNS[k];
    if (col === "started_at" || col === "completed_at") {
      if (time(v)) out[col] = time(v);
      else extra[k] = v;
    } else if (col === "exit_code") {
      if (Number.isInteger(v) && Math.abs(v as number) < 2 ** 31) out.exit_code = v as number;
      else extra[k] = v;
    } else if (col === "input" || col === "output" || col === "text") {
      if (typeof v === "string") out[col] = v;
      else if (v !== null && v !== undefined) out[col] = JSON.stringify(v, null, 2);
    } else if (col === "type" || col === "status" || col === "title" || col === "tool_name") {
      if (typeof v === "string") out[col] = v;
      else extra[k] = v;
    } else extra[k] = v;
  }
  if (Object.keys(extra).length) out.extra = extra;
  return out;
}

/** A stored row back as a projected item, for the renderer and `--json`. Null columns are left out. */
export function fromRunItem(r: RunItem): TranscriptItem {
  const item: Row = {};
  for (const [field, col] of Object.entries(COLUMNS)) {
    const v = r[col];
    if (v === null || v === undefined) continue;
    item[field] = v instanceof Date ? v.toISOString() : v;
  }
  return { position: r.position, ...(isObject(r.source) ? r.source : {}), item: { ...item, ...(isObject(r.extra) ? r.extra : {}) } };
}

// ---- reading -----------------------------------------------------------------------------------

/** A transcript as `GET /v1/claims/:id/transcript` answers it (the parts the readers show). */
export interface TranscriptView { level: string; transcript?: string | null; items?: unknown[] | null; trimmed?: boolean; continues?: string | null }

/** What a reader is told besides the items: where the conversation's start is, and whether storage was trimmed. */
export function transcriptNotes(r: TranscriptView): string[] {
  return [
    ...(r.continues ? [`Continues run ${r.continues} in the same conversation: the items before these are in its transcript.`] : []),
    ...(r.trimmed ? ["Items trimmed: some of this run's items were removed or shortened after they were stored."] : []),
  ];
}

/** Why a reader sees no transcript text. */
export function missingTranscript(r: TranscriptView): string {
  if (r.level === "none") return "Only the summary was kept for this run.";
  if (!r.items && !r.transcript) return "The full transcript is limited to the lineage owner and admins.";
  return r.trimmed ? "Items trimmed: nothing of this run's transcript is left in storage." : "No transcript items of its own were kept for this run.";
}
