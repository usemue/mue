// Channel select mode: the batch verbs, which selected rows each applies to and why the rest are skipped, the call
// it makes per thread and the CLI line for it. Eligibility reads each row's `can` (threadCan on the server, what the
// thread page would offer); the server re-checks every thread and may still refuse one.
import type { RouteId } from "../schema/routes.ts";

export interface SelRow {
  id: string;
  title: string;
  state: string;
  can: Record<string, boolean>;
  following: boolean;
  projects: string[];
  retry_why_not: string | null;
  /** The exits its pinned process offers (only when it may settle), and whether that pin is older than the active one. */
  exits: SelExit[];
  pinned_old: boolean;
  /** How many live threads you can see a cascading cancel would also end, and their IDs (at most 100 of them). */
  successors: number;
  below: string[];
  run: { for: { handle: string } } | null;
}

/** An exit as a row's pin has it; merged over the selection by batchExits, where `kind` may read "mixed". */
export interface SelExit { name: string; kind: string; needs: string[]; summary_required?: boolean; reason_required?: boolean }

/** The step row's fields; every verb reads the ones it needs. */
export interface Opts {
  cascade?: boolean | undefined;
  repin?: boolean | undefined;
  for?: string | undefined;
  mode?: "now" | "next" | "last" | undefined;
  project?: string | undefined;
  priority?: string | undefined;
  clear?: boolean | undefined;
  ref?: string | undefined;
  body?: string | undefined;
  resume?: boolean | undefined;
  exit?: string | undefined;
  summary?: string | undefined;
  reason?: string | undefined;
}

const TERMINAL = ["settled", "failed", "cancelled", "migrated"];
const QUEUED = ["ready", "waiting", "blocked"];
const live = (r: SelRow) => !TERMINAL.includes(r.state);

interface Verb {
  label: string;
  cli: string;
  /** Head of the step row ("Run 21 of 25"), and the result's past tense ("23 cancelled"). */
  name: string;
  past: string;
  ing: string;
  form?: boolean;
  /** Needs the red confirm row (Run only with Now). */
  confirm?: (o: Opts) => boolean;
  ok: (r: SelRow, o: Opts) => boolean;
  /** Why a row is skipped: its state first, else the permission it lacks. */
  why: (r: SelRow, o: Opts) => string;
  aliases?: string;
}

const VERB_TABLE = {
  cancel: {
    label: "Cancel", cli: "cancel", name: "Cancel", past: "cancelled", ing: "Cancelling", confirm: () => true,
    ok: (r) => !!r.can["cancel"],
    why: (r) => (live(r) || r.state === "failed" ? "cancelling needs a channel admin, an operator or the lineage owner" : "finished threads can't be cancelled"),
    aliases: "stop drop",
  },
  retry: {
    label: "Retry", cli: "retry", name: "Retry", past: "retried", ing: "Retrying", form: true,
    ok: (r) => !!r.can["retry"],
    why: (r) => (r.state === "failed" ? lower(r.retry_why_not ?? "it can't be retried") : "only failed threads can be retried"),
  },
  run: {
    label: "Run…", cli: "run", name: "Run", past: "staged", ing: "Staging", form: true, confirm: (o) => o.mode === "now",
    ok: (r) => !!r.can["run"],
    why: (r) => (QUEUED.includes(r.state) ? "no agent you may run them with works here" : "threads in progress or finished can't be run"),
    aliases: "queue dispatch now next last",
  },
  tag: {
    label: "Tag…", cli: "tag", name: "Tag", past: "tagged", ing: "Tagging", form: true,
    ok: (r, o) => !!r.can["tag"] && !(o.project && r.projects.includes(o.project)),
    why: (r) => (r.can["tag"] ? "they already have this tag" : "you can't tag threads"),
    aliases: "project",
  },
  untag: {
    label: "Untag…", cli: "untag", name: "Untag", past: "untagged", ing: "Untagging", form: true,
    ok: (r, o) => !!r.can["tag"] && (o.project ? r.projects.includes(o.project) : r.projects.length > 0),
    why: (r, o) => (!r.can["tag"] ? "you can't untag threads" : o.project ? "they don't have this tag" : "they have no project tag"),
    aliases: "project",
  },
  ready: {
    label: "Move to ready", cli: "ready", name: "Move to ready", past: "moved to ready", ing: "Moving", ok: (r) => !!r.can["ready"],
    why: (r) => (r.state === "waiting" ? "you can't move them to ready" : "only waiting threads move to ready"),
    aliases: "unwait wake",
  },
  release: {
    label: "Release work", cli: "release", name: "Release", past: "released", ing: "Releasing", ok: (r) => !!r.can["release"],
    why: (r) => (r.state === "claimed" ? "only their worker or a channel admin can release them" : "only threads in progress can be released"),
    aliases: "unclaim",
  },
  reopen: {
    label: "Reopen", cli: "reopen", name: "Reopen", past: "reopened", ing: "Reopening", ok: (r) => !!r.can["reopen"],
    why: (r) => (r.state === "settled" ? "reopening needs a channel admin or an operator" : "only completed threads reopen"),
  },
  repin: {
    label: "Re-pin to active configuration", cli: "repin", name: "Re-pin", past: "re-pinned", ing: "Re-pinning", ok: (r) => !!r.can["repin"],
    why: (r) => (!QUEUED.includes(r.state) ? "only ready, waiting or blocked threads are re-pinned" : !r.pinned_old ? "they are on the active configuration" : "re-pinning needs a channel admin or an operator"),
    aliases: "pin configuration",
  },
  unstage: {
    label: "Unstage", cli: "unstage", name: "Unstage", past: "unstaged", ing: "Unstaging", ok: (r) => !!r.can["unstage"],
    why: (r) => (!r.run ? "they have no staged run" : r.state === "claimed" ? "their run has started" : "only whoever staged the run, or may stage it, can unstage it"),
  },
  claim: {
    label: "Take work", cli: "claim", name: "Take", past: "taken", ing: "Taking", ok: (r) => !!r.can["claim"],
    why: (r) => (r.state === "ready" ? "you can't take work here" : "only ready threads can be taken"),
    aliases: "take",
  },
  exit: {
    label: "Finish step…", cli: "exit", name: "Finish", past: "finished", ing: "Finishing", form: true,
    ok: (r, o) => !!r.can["settle"] && (o.exit ? !!rowExit(r, o.exit) : r.exits.some((e) => !e.needs.length)),
    why: (r, o) => (TERMINAL.includes(r.state) ? "finished threads have no next step"
      : !r.can["settle"] ? (r.state === "claimed" ? "others are working on them" : r.state === "waiting" ? "they wait for someone else's answer, or you don't work this channel" : "you don't work this channel")
      : !o.exit ? "each of their exits needs more than a summary: open the thread"
      : r.exits.some((e) => e.name === o.exit) ? "this exit needs more than a summary for them: open the thread"
      : r.pinned_old ? "pinned to an older configuration without this exit" : "their configuration has no such exit"),
    aliases: "settle finish done",
  },
  rework: {
    label: "Rework", cli: "rework", name: "Rework", past: "reworked", ing: "Reworking", confirm: () => true, ok: (r) => !!r.can["rework"],
    why: (r) => (TERMINAL.includes(r.state) ? "reworking needs a channel admin or an operator" : "only finished threads can be reworked"),
  },
  fail: {
    label: "Mark failed…", cli: "fail", name: "Mark failed", past: "marked failed", ing: "Marking failed", form: true, confirm: () => true, ok: (r) => !!r.can["fail"],
    why: (r) => (live(r) ? "marking failed needs a channel admin or an operator" : "they are already finished"),
    aliases: "failed",
  },
  priority: {
    label: "Set priority…", cli: "priority", name: "Set priority on", past: "updated", ing: "Setting priority on", form: true, ok: (r) => !!r.can["priority"],
    why: () => "setting a priority needs a channel admin or an operator", aliases: "prio",
  },
  ref: {
    label: "Set ref…", cli: "ref", name: "Set the ref on", past: "updated", ing: "Setting the ref on", form: true, ok: (r) => !!r.can["ref"],
    why: () => "setting a ref needs someone who works this channel",
  },
  reply: {
    label: "Reply…", cli: "reply", name: "Reply to", past: "replied to", ing: "Replying to", form: true, ok: (r) => !!r.can["reply"],
    why: () => "you can't reply here", aliases: "message post comment resume",
  },
  follow: {
    label: "Follow", cli: "follow", name: "Follow", past: "followed", ing: "Following", ok: (r) => !r.following,
    why: () => "you follow them already", aliases: "watch",
  },
  unfollow: {
    label: "Unfollow", cli: "unfollow", name: "Unfollow", past: "unfollowed", ing: "Unfollowing", ok: (r) => r.following,
    why: () => "you don't follow them", aliases: "unwatch mute",
  },
} satisfies Record<string, Verb>;

export type VerbKey = keyof typeof VERB_TABLE;
export const VERBS: Record<VerbKey, Verb> = VERB_TABLE;
export const VERB_KEYS = Object.keys(VERBS) as VerbKey[];
const verb = (v: VerbKey): Verb => VERBS[v];
/** Whether the verb, with these options, asks for the red confirm first (cancel, mark failed, rework, run now). */
export const needsConfirm = (v: VerbKey, o: Opts) => !!verb(v).confirm?.(o);

/** Verbs that only make sense on one thread at a time; the picker lists them disabled. */
export const SINGLE = [["rename", "Rename thread"], ["waive", "Make soft (waive)"], ["edit", "Edit message"], ["answer", "Answer"]] as const;

export const lower = (x: string) => x.charAt(0).toLowerCase() + x.slice(1);
export const threadsWord = (n: number) => `${n} ${n === 1 ? "thread" : "threads"}`;

/** The selected rows `v` acts on with these options. */
export const eligible = (v: VerbKey, rows: readonly SelRow[], o: Opts = {}) => rows.filter((r) => verb(v).ok(r, o));

/** Why the rest are skipped, most common first, with how many each. */
export function skipped(v: VerbKey, rows: readonly SelRow[], o: Opts = {}): { why: string; n: number }[] {
  const by = new Map<string, number>();
  for (const r of rows) if (!verb(v).ok(r, o)) by.set(verb(v).why(r, o), (by.get(verb(v).why(r, o)) ?? 0) + 1);
  return [...by].map(([why, n]) => ({ why, n })).sort((a, b) => b.n - a.n);
}

/** "the other 4 are skipped: threads in progress or finished can't be run", reasons counted when there are several. */
export function skipLine(v: VerbKey, rows: readonly SelRow[], o: Opts = {}): string {
  const s = skipped(v, rows, o);
  const n = s.reduce((a, x) => a + x.n, 0);
  if (!n) return "";
  return `the other ${n} ${n === 1 ? "is" : "are"} skipped: ${s.length === 1 ? s[0]!.why : s.map((x) => `${x.why} (${x.n})`).join("; ")}`;
}

/** Whether `q` finds the verb: by its label, its CLI name or an alias, at a word start. */
export function matches(v: VerbKey, q: string): boolean {
  const query = q.trim().toLowerCase();
  if (!query) return true;
  const hay = `${verb(v).label} ${verb(v).cli} ${verb(v).aliases ?? ""}`.toLowerCase();
  return hay.split(/[^a-z-]+/).some((w) => w.startsWith(query)) || hay.includes(query);
}

/** The picker: verbs that apply to at least one selected row (with their count), the rest with a reason, the single ones. */
export function pickerList(rows: readonly SelRow[], q: string) {
  const all = VERB_KEYS.filter((v) => matches(v, q)).map((v) => ({ v, n: eligible(v, rows).length, why: skipped(v, rows)[0]?.why ?? "" }));
  const query = q.trim().toLowerCase();
  return { on: all.filter((x) => x.n), off: all.filter((x) => !x.n), single: SINGLE.filter(([cli, l]) => !query || `${l} ${cli}`.toLowerCase().includes(query)) };
}

/** A row's exit `name` as its own pin has it, when one summary or reason is all it needs. */
const rowExit = (r: SelRow, name: string) => r.exits.find((e) => e.name === name && !e.needs.length);

/**
 * The exits a batch can take: each one some selected row may take with one summary or reason, from that row's own pin.
 * Over rows on different revisions it requires a summary or reason when any of their pins does, and its kind is
 * "mixed" when they disagree; each thread is still sent its own pin's request (request).
 */
export function batchExits(rows: readonly SelRow[]): SelExit[] {
  const by = new Map<string, SelExit>();
  for (const r of rows) {
    if (!r.can["settle"]) continue;
    for (const e of r.exits) {
      if (e.needs.length) continue;
      const m = by.get(e.name);
      by.set(e.name, m ? { ...m, kind: m.kind === e.kind ? m.kind : "mixed", summary_required: !!(m.summary_required || e.summary_required), reason_required: !!(m.reason_required || e.reason_required) } : { ...e });
    }
  }
  return [...by.values()];
}

/** The `done` settle exit when it needs nothing at all (no summary, reason, field or successor body): one click takes it. */
export const quickDone = <E extends { name: string; kind: string; needs?: readonly string[]; summary_required?: boolean; reason_required?: boolean }>(exits: readonly E[]) =>
  exits.find((e) => e.name === "done" && e.kind === "settle" && e.needs?.length === 0 && !e.summary_required && !e.reason_required);

/** Whether every row (at least one) may take its own pin's one-click `done` (quickDone): select mode's Mark done. */
export const allQuickDone = (rows: readonly SelRow[]) => rows.length > 0 && rows.every((r) => !!r.can["settle"] && !!quickDone(r.exits));

/** Whether an exit (merged by batchExits) may take a reason: a fail exit in some selected row's pin. */
export const takesReason = (e: SelExit | undefined) => e?.kind === "fail" || e?.kind === "mixed";

/**
 * How many more threads a cascading cancel of `rows` reaches that you can see: the union of what lies below each,
 * less the rows themselves (a successor of two, or a selected row under another, counts once). `more` when a row's IDs
 * were cut short, so the count is a floor.
 */
export function cascadeCount(rows: readonly SelRow[]): { n: number; more: boolean } {
  const picked = new Set(rows.map((r) => r.id));
  const ids = new Set(rows.flatMap((r) => r.below).filter((id) => !picked.has(id)));
  return { n: ids.size, more: rows.some((r) => r.successors > r.below.length) };
}

/** An inline problem with the step row's fields, or "". */
export function validate(v: VerbKey, o: Opts, exits: readonly SelExit[] = []): string {
  if (v === "priority" && !o.clear && !(/^\d+$/.test((o.priority ?? "").trim()) && Number(o.priority) <= 65535)) return "Enter a number from 0 to 65535, or clear the override.";
  if (v === "ref" && !/^[^=\s]+=\S/.test((o.ref ?? "").trim())) return "Write it as key=value, e.g. github.pr=https://…";
  if (v === "reply" && !o.body?.trim()) return "Write the message first.";
  if (v === "fail" && !o.reason?.trim()) return "Say why they fail.";
  if ((v === "tag" || v === "untag") && !o.project) return "Choose a project.";
  if (v === "run" && !o.for) return "Choose an agent.";
  if (v === "exit") {
    const e = exits.find((x) => x.name === o.exit);
    if (!e) return "Choose an exit.";
    if (e.summary_required && !o.summary?.trim()) return "Write the summary first.";
    if (e.reason_required && !o.reason?.trim()) return "Say why they fail.";
  }
  return "";
}

/**
 * A retry's body: `repin: true` only when `repins`, the server's per-viewer fact that this viewer's retry re-pins
 * (`can.retry_repin`, the failed list's `repin`). Anyone else's retry goes back to ready on the thread's own pin. The
 * thread page, the Needs me card and the batch picker all build it here.
 */
export function retryBody(repins: boolean): { repin?: true } {
  return repins ? { repin: true } : {};
}

/** The call one thread gets: the same route the thread page uses for it. `exits`: that thread's own (SelRow.exits). */
export function request(v: VerbKey, id: string, o: Opts, exits: readonly SelExit[] = [], retryRepins = false): [RouteId, Record<string, string>, unknown?] {
  const p = { id };
  switch (v) {
    case "cancel": return ["threads.cancel", p, { cascade: !!o.cascade }];
    // `retryRepins`: that thread's `can.retry_repin`; a ticked --repin re-pins only the threads whose retry may.
    case "retry": return ["threads.retry", p, retryBody(!!o.repin && retryRepins)];
    case "run": return ["threads.run", p, { for: o.for, mode: o.mode ?? "next" }];
    case "tag": return ["threads.tag", { id, project: o.project! }];
    case "untag": return ["threads.untag", { id, project: o.project! }];
    case "ready": return ["threads.ready", p, {}];
    case "release": return ["threads.release", p];
    case "reopen": return ["threads.reopen", p, {}];
    case "repin": return ["threads.repin", p];
    case "unstage": return ["threads.unstage", p];
    case "claim": return ["threads.claim", p];
    case "exit": {
      const kind = exits.find((e) => e.name === o.exit)?.kind;
      return ["threads.exit", p, { exit: o.exit, summary: o.summary?.trim() || null, ...(kind === "fail" ? { reason: o.reason?.trim() || null } : {}) }];
    }
    case "rework": return ["threads.rework", p, {}];
    case "fail": return ["threads.fail", p, { reason: o.reason?.trim() }];
    case "priority": return ["threads.priority", p, { priority: o.clear ? null : Number(o.priority) }];
    case "ref": {
      const r = (o.ref ?? "").trim();
      const i = r.indexOf("=");
      return ["threads.ref", p, { key: r.slice(0, i).trim(), value: r.slice(i + 1).trim() }];
    }
    case "reply": return ["threads.reply", p, { body: o.body, resume: !!o.resume }];
    case "follow": return ["threads.follow", p];
    case "unfollow": return ["threads.unfollow", p];
  }
}

const quote = (x: string) => (/^[\w./:=@-]+$/.test(x) ? x : `"${x.replace(/(["\\$`])/g, "\\$1")}"`);

/** The `mue` command for the batch: every thread's ID, then the verb's arguments. */
export function cliCommand(v: VerbKey | null, ids: readonly string[], o: Opts = {}): string {
  const list = ids.length ? ids.join(" ") : "<threads>";
  if (!v) return `mue <verb> ${list}`;
  switch (v) {
    case "cancel": return `mue cancel ${list}${o.cascade ? " --cascade" : ""}`;
    case "retry": return `mue retry ${list}${o.repin ? " --repin" : ""}`;
    case "run": return `mue run ${list} --for ${o.for ?? "<agent>"} --${o.mode ?? "next"}`;
    case "tag":
    case "untag": return `mue ${v} ${list} ${o.project ?? "<project>"}`;
    case "exit": return `mue exit ${o.exit ?? "<exit>"} ${ids.length ? ids.map((id) => `--thread ${id}`).join(" ") : "--thread <thread>"}${o.summary?.trim() ? ` --summary ${quote(o.summary.trim())}` : ""}${o.reason?.trim() ? ` --reason ${quote(o.reason.trim())}` : ""}`;
    case "fail": return `mue fail ${list} --reason ${o.reason?.trim() ? quote(o.reason.trim()) : "<reason>"}`;
    case "priority": return `mue priority ${list} ${o.clear ? "none" : o.priority?.trim() || "<priority>"}`;
    case "ref": return `mue ref ${list} ${o.ref?.trim() ? quote(o.ref.trim()) : "<key=value>"}`;
    case "reply": return `mue reply ${list} --body ${o.body?.trim() ? quote(o.body.trim()) : "<message>"}${o.resume ? " --resume" : ""}`;
    default: return `mue ${verb(v).cli} ${list}`;
  }
}

/** The rows between `from` and `to` in list order, both included (Shift+click); `to` alone when `from` is gone. */
export function range(order: readonly string[], from: string | null, to: string): string[] {
  const a = from ? order.indexOf(from) : -1, b = order.indexOf(to);
  if (a < 0 || b < 0) return [to];
  return order.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** The quick-select chips: each state present in the tab, in the order rows usually move through them. */
export function quickStates(rows: readonly { state: string }[]): [string, number][] {
  const order = ["ready", "claimed", "waiting", "blocked", "failed", "settled", "cancelled", "migrated"];
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.state, (counts.get(r.state) ?? 0) + 1);
  return order.filter((s) => counts.has(s)).map((s) => [s, counts.get(s)!]);
}

/** Whether a verb moves threads out of a tab, so the ok line offers the tab they went to. */
export function movesTo(v: VerbKey, kind?: string): "done" | "failed" | null {
  if (v === "cancel") return "done";
  if (v === "fail") return "failed";
  if (v === "exit") return kind === "fail" ? "failed" : kind === "settle" ? "done" : null;
  return null;
}
