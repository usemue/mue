// Exit requests: validate against the pinned exit spec and render the help agents see.
// Pure: the snapshot is passed in, nothing else.
import type { AskSpec, ExitSpec, FieldSpec, SuccessorSpec } from "../schema/config.ts";
import type { Channel, CompiledSuccessor, Snapshot } from "./config.ts";
import { parseDuration, resolveChannelRef } from "./config.ts";

export interface AskInput {
  body: string;
  options?: string[];
  default?: string;
  deadline?: string;
  urgency?: string;
  evidence?: string[];
}

export interface ExitRequest {
  exit: string;
  summary?: string | null;
  fields?: Record<string, string>;
  bodies?: Record<string, string | string[]>;
  after?: string[];
  ask?: AskInput | null;
  asks?: Record<string, AskInput>;
  reason?: string | null;
  learning?: { body: string; tags?: string[] } | null;
}

export interface Issue { path: string; message: string }

export interface PlannedSuccessor {
  /** from_task: the server picks the project's next eligible task as a new lineage. */
  fromTask?: boolean;
  id: string;
  spec: SuccessorSpec;
  channelId: string;
  title: string;
  body: string;
  after: string[];
  ask: AskInput | null;
}

export interface ExitPlan {
  name: string;
  spec: ExitSpec;
  successors: PlannedSuccessor[];
  refs: Record<string, string>;
  missing: string[];
  invalid: Issue[];
}

const URL_RE = /^https?:\/\/\S+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/;

function checkField(snap: Snapshot, name: string, spec: FieldSpec, value: string | undefined, missing: string[], invalid: Issue[]): void {
  const path = `fields.${name}`;
  if (value === undefined || value === "") {
    if (spec.required) missing.push(path);
    return;
  }
  const bad = (message: string) => invalid.push({ path, message });
  switch (spec.type) {
    case "string": if (value.length > 500) bad("at most 500 characters"); break;
    case "markdown": if (value.length > 20000) bad("at most 20,000 characters"); break;
    case "url": if (!URL_RE.test(value)) bad("must be an http(s) URL"); break;
    case "number": if (!Number.isFinite(Number(value))) bad("must be a number"); break;
    case "enum": if (!spec.values?.includes(value)) bad(`must be one of ${spec.values?.join(", ")}`); break;
    case "member": if (!snap.byHandle.has(value.replace(/^@/, ""))) bad("unknown member handle"); break;
    case "thread": if (!/^th_[0-9a-z]{26}$/.test(value)) bad("must be a thread ID (th_…)"); break;
    case "date": if (!DATE_RE.test(value)) bad("must be an ISO date"); break;
    case "channel": if (!resolveChannelRef(snap, "", value)) bad("unknown channel"); break;
  }
}

function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => vars[k] ?? "");
}

function checkHandoff(path: string, body: string, invalid: Issue[]): void {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    invalid.push({ path, message: "structured hand-off must be JSON {goal, files[], checks[3..7], notes}" });
    return;
  }
  const o = v as { goal?: unknown; files?: unknown; checks?: unknown };
  if (typeof o.goal !== "string" || !Array.isArray(o.files) || !Array.isArray(o.checks)) {
    invalid.push({ path, message: "structured hand-off needs goal, files[] and checks[]" });
  } else if (o.checks.length < 3 || o.checks.length > 7) {
    invalid.push({ path, message: "structured hand-off needs 3–7 checks" });
  }
}

export function checkAsk(path: string, ask: AskInput | null | undefined, missing: string[], invalid: Issue[], spec: AskSpec | undefined): void {
  const freeText = spec?.pattern === "question";
  if (!ask) {
    missing.push(path);
    return;
  }
  if (!ask.body?.trim()) missing.push(`${path}.body`);
  const n = ask.options?.length ?? 0;
  if (!freeText && (n < 2 || n > 5)) invalid.push({ path: `${path}.options`, message: "2–5 options" });
  if (n > 5) invalid.push({ path: `${path}.options`, message: "at most 5 options" });
  for (const o of ask.options ?? []) {
    if (typeof o !== "string") invalid.push({ path: `${path}.options`, message: "options are plain strings, not objects" });
    else if (o.length > 60) invalid.push({ path: `${path}.options`, message: "options are ≤ 60 characters" });
  }
  if (ask.deadline) try {
    // Where the deadline takes an exit by default, the configured one is how long people have to object: never less.
    // With `default: hold` it only reminds them, as early as the ask wants.
    const ms = parseDuration(ask.deadline);
    if (spec?.deadline && spec.default && spec.default !== "hold" && ms < parseDuration(spec.deadline)) {
      invalid.push({ path: `${path}.deadline`, message: `at least ${spec.deadline}: with no answer by then, exit ${spec.default.exit} is taken` });
    }
  } catch (e) { invalid.push({ path: `${path}.deadline`, message: (e as Error).message }); }
}

/** Validate an exit request in the pre-phase (no locks). */
export function planExit(snap: Snapshot, ch: Channel, thread: { id: string; title: string }, req: ExitRequest): ExitPlan | null {
  // Own keys only: `toString` is no exit, and no field.
  const exits = ch.process.exits ?? {};
  const spec = Object.hasOwn(exits, req.exit) ? exits[req.exit] : undefined;
  if (!spec) return null;
  const missing: string[] = [];
  const invalid: Issue[] = [];
  const summary = req.summary ?? "";
  if (spec.summary?.required && !summary.trim()) missing.push("summary");
  if (summary.length > (spec.summary?.max ?? 4000)) invalid.push({ path: "summary", message: `at most ${spec.summary?.max ?? 4000} characters` });
  if (spec.kind === "fail" && spec.reason?.required !== false && !req.reason?.trim()) missing.push("reason");
  const fields = req.fields ?? {};
  for (const [name, fspec] of Object.entries(spec.fields ?? {})) checkField(snap, name, fspec, fields[name], missing, invalid);
  for (const k of Object.keys(fields)) if (!Object.hasOwn(spec.fields ?? {}, k)) invalid.push({ path: `fields.${k}`, message: "not a field of this exit" });
  if (spec.kind === "wait" && spec.ask) checkAsk("ask", req.ask, missing, invalid, spec.ask);
  if (req.learning && !spec.learning) invalid.push({ path: "learning", message: "this exit takes no learning" });
  if (spec.learning === "required" && !req.learning?.body) missing.push("learning");

  const refs: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec.refs ?? {})) {
    const val = v.startsWith("fields.") ? fields[v.slice(7)] : v;
    if (val) refs[k] = val;
  }

  const vars = { "thread.title": thread.title, "thread.id": thread.id, "channel.title": ch.title };
  const successors: PlannedSuccessor[] = [];
  for (const [i, s] of (spec.create ?? []).entries()) {
    const sid = s.id ?? `s${i}`;
    let channelId: string | null;
    if (s.channel.startsWith("fields.")) channelId = resolveChannelRef(snap, ch.path, fields[s.channel.slice(7)] ?? "");
    else channelId = resolveChannelRef(snap, ch.path, s.channel);
    if (!channelId) {
      invalid.push({ path: `create.${sid}`, message: `target channel '${s.channel}' does not resolve` });
      continue;
    }
    if (s.from_task) {
      successors.push({ fromTask: true, id: sid, spec: s, channelId: channelId!, title: "", body: "", after: [], ask: null });
      continue;
    }
    const supplied = req.bodies?.[sid];
    const list = s.count === "0..n" ? (Array.isArray(supplied) ? supplied : supplied ? [supplied] : []) : [Array.isArray(supplied) ? supplied[0] ?? "" : supplied ?? ""];
    if (s.count === "0..n" && list.length > 20) invalid.push({ path: `bodies.${sid}`, message: "at most 20 successors" });
    list.forEach((b, j) => {
      const path = `bodies.${sid}${s.count === "0..n" ? `[${j}]` : ""}`;
      let body = b;
      if (s.body === "required" && !b.trim()) missing.push(path);
      if (!b.trim() && s.body && s.body !== "required" && s.body !== "optional") body = render(s.body, vars);
      if (spec.handoff === "structured" && b.trim()) checkHandoff(path, b, invalid);
      let ask: AskInput | null = null;
      if (s.start === "waiting") {
        ask = req.asks?.[sid] ?? null;
        checkAsk(`asks.${sid}`, ask, missing, invalid, s.ask);
      }
      successors.push({
        id: list.length > 1 ? `${sid}#${j}` : sid,
        spec: s,
        channelId: channelId!,
        title: render(s.title ?? "{{thread.title}}", vars),
        body,
        after: [],
        ask,
      });
    });
  }
  // Sibling dependencies refer to successor ids.
  for (const p of successors) {
    const base = p.id.split("#")[0]!;
    const s = (spec.create ?? []).find((c, i) => (c.id ?? `s${i}`) === base);
    p.after = (s?.after ?? []).flatMap((a) => successors.filter((o) => o.id.split("#")[0] === a).map((o) => o.id));
  }
  for (const a of req.after ?? []) if (!/^th_[0-9a-z]{26}$/.test(a)) invalid.push({ path: "after", message: `'${a}' is not a thread ID` });
  return { name: req.exit, spec, successors, refs, missing, invalid };
}

/** The exits help an agent reads in its prompt and in every 422. Bounded and deterministic. */
export function renderExits(ch: Channel, threadId: string): string {
  const lines: string[] = [];
  for (const [name, e] of Object.entries(ch.process.exits ?? {})) {
    const flags: string[] = [`mue exit ${name} --thread ${threadId}`];
    if (e.summary?.required) flags.push(`--summary "…"`);
    for (const [f, s] of Object.entries(e.fields ?? {})) {
      flags.push(`${s.required ? "" : "["}--field ${f}=<${s.type === "enum" ? s.values?.join("|") : s.type}>${s.required ? "" : "]"}`);
    }
    for (const [i, s] of (e.create ?? []).entries()) {
      if (s.body === "required") flags.push(`--body ${s.id ?? `s${i}`}=@<file>`);
      if (s.start === "waiting") flags.push(`--ask-file ${s.id ?? `s${i}`}=@<yaml>`);
    }
    if (e.kind === "wait" && e.ask) flags.push("--ask-file <yaml>");
    if (e.kind === "fail") flags.push(`--reason "…"`);
    const what = e.description ?? (e.kind === "settle" ? (e.create?.length ? `settle, then ${e.create.map((c) => ((c as CompiledSuccessor).closes ? `out → ${c.channel.slice(1)}` : c.channel)).join(", ")}` : "settle") : e.kind);
    lines.push(`- ${name} (${what}): ${flags.join(" ")}`);
  }
  return lines.join("\n");
}

export function exitTry(ch: Channel, threadId: string, exit: string): string {
  const line = renderExits(ch, threadId).split("\n").find((l) => l.startsWith(`- ${exit} `));
  return line ? line.slice(line.indexOf(": ") + 2) : `mue exits ${threadId}`;
}
