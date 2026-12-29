// Swarms (ADR 0017): the shapes the server answers with, and the pure rules the server, the wrapper and the web share.

import { globMatch } from "./glob.ts";

export const SWARM_STATES = ["active", "paused", "stopped", "ended"] as const;
export type SwarmState = (typeof SWARM_STATES)[number];
export const SEAT_ROLES = ["owner", "lead", "worker", "verifier"] as const;
export type SeatRole = (typeof SEAT_ROLES)[number];
export const SEAT_STATES = ["invited", "queued", "working", "idle", "waiting", "paused", "released"] as const;
export type SeatState = (typeof SEAT_STATES)[number];
export const DEFAULT_MAX_RUNNING = 6;
/** Bounds per swarm (refused with `swarm_cap`): seats of every role (forks included), board items and forks. */
export const SWARM_CAPS = { seats: 200, items: 500, forks: 50 } as const;
/** A working seat that has added no item and posted nothing for this long wakes its lead to re-brief it (or stop it). */
export const SEAT_QUIET_MINUTES = 15;
/**
 * A heartbeat's spend (L5): a delta above this many weighted tokens counts only this many (a wrapper's bug or a forged
 * number cannot drain a swarm in one beat); a `usage_seq` more than USAGE_SEQ_WINDOW past the last is not counted; and
 * a delta for a claim ended longer than USAGE_AFTER_END_MS ago is ignored (a wrapper's last reconcile comes after its
 * run winds down, at most 10 minutes: `windDownOver` in src/host/main.ts; this must stay longer than that). The delta
 * cap bounds one beat, not a rate: hosts are trusted (ADR 0017's threat model), so a host beating often is not limited.
 */
export const USAGE_DELTA_MAX = 5_000_000;
export const USAGE_SEQ_WINDOW = 1000;
export const USAGE_AFTER_END_MS = 15 * 60_000;
/**
 * How a pause ends a running claim (ADR 0017): its seat or swarm over a limit, its swarm's pause (or the stop rule), or
 * the seat's own pause (a manager's `pause --seat`). The wrapper parks on each.
 */
export const PAUSE_REASONS = ["budget_paused", "swarm_paused", "seat_paused"] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];
/** A swarm's live spend is pushed to its views at most this often (a `swarm.spend` event, L14). */
export const SPEND_PUSH_MS = 2000;

/**
 * Member text split into lines on every line terminator a reader may break on (CRLF, LF, CR, VT, FF, FS, GS, RS, NEL, LS, PS): the
 * one splitter of the server's prompt quote (`engineText`) and the CLI's, so no terminator leaves a line unquoted (L7).
 */
export const lines = (s: string): string[] => s.split(/\r\n|[\n\r\v\f\x1c-\x1e\u0085\u2028\u2029]/);

export interface Brief {
  target?: string;
  objective?: string;
  deliverable?: string;
  out_of_bounds?: string;
  done_when?: string;
  /** Comma-separated words: a board item that says one is relevant to the seat (`relevant`). */
  keywords?: string;
}

/** How many board items a seat is given at most: changed since its last turn (`DELTA_CAP`), or already there when it joins (`SLICE_CAP`). */
export const DELTA_CAP = 8;
export const SLICE_CAP = 10;
/** Member text cut to this many characters in a delta or a slice (the title, the summary). */
export const DELTA_TITLE_MAX = 200;
export const DELTA_SUMMARY_MAX = 300;

/**
 * What a seat looks at, for the relevant-board matcher: the paths in its target, its brief's keywords, and the items
 * that are its own (added, linked, authored evidence on, verified, or its fork's item).
 */
export interface SeatFocus { paths: string[]; keywords: string[]; items: ReadonlySet<string> }
/** A board item as the matcher reads it: its text and the target of the seat that added it. */
export interface MatchItem { id: string; title: string; summary: string; adder_target: string | null }

const normPath = (p: string) => p.toLowerCase().replace(/^\.\//, "").replace(/[/.,:;)]+$/, "");
/**
 * What bounds the matcher's work, on both sides and in total (`relevant`). Member text: a token longer than PATH_MAX is
 * not a path, and an item stands for at most PATHS_MAX paths (its first). A seat's managers: a brief's `target` and
 * `keywords` are at most BRIEF_MATCH_MAX characters (longer is `bad_field`); a target (a seat's focus: a fork's is its
 * item's paths) names at most TARGET_PATHS_MAX paths, a glob longer than GLOB_MAX is not one, and only the first
 * KEYWORDS_MAX keywords count. In total: one
 * `relevant` call spends at most GLOB_BUDGET glob steps (glob length × path length, summed, over the pairs whose path
 * starts and ends with the glob's literal prefix and suffix: the others are rejected free); a glob pair past it is not
 * tried. So a slice or
 * a delta over N items costs O(N), whatever any text says.
 */
export const PATH_MAX = 256;
export const PATHS_MAX = 32;
export const BRIEF_MATCH_MAX = 500;
export const TARGET_PATHS_MAX = 8;
export const GLOB_MAX = 64;
export const KEYWORDS_MAX = 8;
export const GLOB_BUDGET = 1 << 16;
/** Where a URL starts in a word (`scheme://…`, `//host/…`), or -1: a URL is not a path. */
function urlAt(w: string): number {
  let k = w.indexOf("//");
  if (k > 0 && w[k - 1] === ":") for (k--; k > 0 && /[a-z0-9+.-]/i.test(w[k - 1]!); k--);
  return k;
}
/**
 * Whether a normalized token is a path: it has a slash, a file extension (`swarm-core.ts`) or, in a target, a glob star.
 * Prose is not: dotted abbreviations (`e.g`, `i.e`: single-letter segments), and slash pairs of single letters (`N/A`,
 * `I/O`, `w/o`) or of prose words (`and/or`, `yes/no`, `PROSE_PAIR`); `src/db` and `ui/web` stay paths.
 */
const isPath = (p: string, globs: boolean): boolean =>
  p.length > 1 && (globs || !p.includes("*"))
  && (p.includes("/") || p.includes("*") || /\.[a-z][a-z0-9]{0,7}$/.test(p))
  && !/^([a-z]\.)+[a-z]$/.test(p) && !/^[a-z]\/[a-z]$/.test(p) && !p.split("/").every((w) => PROSE_PAIR.has(w));
/** The words of a slash pair written in prose (`and/or`), never a path's. */
const PROSE_PAIR = new Set(["and", "or", "nor", "either", "neither", "yes", "no", "on", "off", "he", "she", "his", "her", "true", "false"]);
/**
 * The paths a text names (`isPath`), normalized (lower case, no leading `./`, no trailing slash or punctuation): the
 * words of the text, each cut where a URL starts, split on anything but word characters, `.`, `-`, `/` and `*`. Only a
 * target (`globs`, set by the swarm's managers) names globs; a star in member text makes no path.
 */
export function pathsIn(s: string | null | undefined, globs = false): string[] {
  const out = new Set<string>();
  for (const word of (s ?? "").split(/\s+/)) {
    if (word.length > PATH_MAX) continue;
    const u = urlAt(word);
    for (const tok of (u < 0 ? word : word.slice(0, u)).match(/[\w.*\-/]+/g) ?? []) {
      const p = normPath(tok);
      if (isPath(p, globs)) out.add(p);
      if (out.size >= PATHS_MAX) return [...out];
    }
  }
  return [...out];
}
/**
 * The paths a seat's target names (`pathsIn`, globs allowed); a target of one word with no path in it (`billing`,
 * `web`) is a module name, matched against path segments and file names.
 */
export function targetPaths(target: string | null | undefined): string[] {
  const p = pathsIn(target, true).filter((x) => !glob(x) || x.length <= GLOB_MAX).slice(0, TARGET_PATHS_MAX);
  const one = (target ?? "").trim().toLowerCase();
  return p.length || !/^[\w-]{2,}$/.test(one) || one.length > PATH_MAX ? p : [one];
}
/**
 * The paths an item stands for: those its text names; when it names none, or only bare file names (no folder), its
 * adder's target too (the file is most likely under it).
 */
export function itemPaths(i: Pick<MatchItem, "title" | "summary" | "adder_target">): string[] {
  const named = [...new Set([...pathsIn(i.title), ...pathsIn(i.summary)])];
  return (named.some((p) => p.includes("/")) ? named : [...new Set([...named, ...targetPaths(i.adder_target)])]).slice(0, PATHS_MAX);
}
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const stem = (p: string) => base(p).replace(/\.[^.]*$/, "");
const bare = (p: string) => !/[/*.]/.test(p);
const glob = (p: string) => p.includes("*");
/** A target's glob matches a path (`globMatch`): in a target, a `**` segment before `/` matches zero or more folders. */
const targetGlob = (g: string, v: string) => globMatch(g, v, true);
/** A module name is a segment of a path, or its file name's stem (`billing`: `src/billing.ts`). */
const inModule = (m: string, p: string) => p.split("/").includes(m) || stem(p) === m;
/**
 * Two paths overlap: the same, one a folder of the other, a glob matching the other (`targetGlob`, linear; `match` lets
 * `relevant` meter it), the same file name, or a module name (`targetPaths`) that names the other (`inModule`).
 */
export function pathsOverlap(a: string, b: string, match: (glob: string, value: string) => boolean = targetGlob): boolean {
  if (a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`)) return true;
  if (bare(a) || bare(b)) return (bare(a) && inModule(a, b)) || (bare(b) && inModule(b, a));
  if (glob(a) && match(a, b)) return true;
  if (glob(b) && match(b, a)) return true;
  const ba = base(a);
  return /\.[a-z]/.test(ba) && !glob(ba) && ba === base(b);
}
/** A brief's keywords: comma-separated, trimmed, lower case; the first KEYWORDS_MAX. */
export const keywordsOf = (b: Brief | null | undefined): string[] => [...new Set((b?.keywords ?? "").split(",").map((k) => k.trim().toLowerCase()).filter(Boolean))].slice(0, KEYWORDS_MAX);
/** The item IDs a text names (lower case): looked up in a seat's own items, so their number adds no scan of the text. */
const idsIn = (text: string): string[] => text.match(/it_[a-z0-9_]+/g) ?? [];
const hasWord = (text: string, w: string) => new RegExp(`(^|[^a-z0-9_])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9_])`).test(text);

/**
 * Whether a board item is relevant to a seat (deterministic, no model): a path of the seat's target overlaps one of the
 * item's (`itemPaths`); or the item is one of the seat's own, or names
 * one by ID; or it says one of the brief's keywords. Its work is bounded whatever the texts (see PATH_MAX): glob
 * matching stops at GLOB_BUDGET, charged only for a glob whose literal prefix and suffix start and end the path.
 */
export function relevant(f: SeatFocus, i: MatchItem): boolean {
  if (f.items.has(i.id)) return true;
  const text = `${i.title}\n${i.summary}`.toLowerCase();
  if (f.items.size && idsIn(text).some((id) => f.items.has(id))) return true;
  if (f.paths.length) {
    const theirs = itemPaths(i);
    let left = GLOB_BUDGET;
    // Free first: a value that does not start with the glob's literal prefix (before its first star), or end with its
    // literal suffix (after its last star, less a leading `/` a `**` may stand in for), cannot match.
    const metered = (g: string, v: string) => {
      const tail = g.slice(g.lastIndexOf("*") + 1);
      if (!v.startsWith(g.slice(0, g.indexOf("*"))) || !v.endsWith(tail[0] === "/" ? tail.slice(1) : tail)) return false;
      const cost = g.length * v.length;
      return cost <= left && ((left -= cost), targetGlob(g, v));
    };
    // The paths an item names first are tried against every glob before later ones spend the budget.
    if (theirs.some((q) => f.paths.some((p) => pathsOverlap(p, q, metered)))) return true;
  }
  return f.keywords.some((k) => hasWord(text, k));
}

/** Member text cut for a delta or a slice. */
export const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The board's statuses (N3): fixed, in this order; `confirmed` is the confirming one, reached only through the L8 gate. */
export const STATUSES = [
  { key: "open", title: "Open", confirming: false },
  { key: "investigating", title: "Investigating", confirming: false },
  { key: "confirmed", title: "Confirmed", confirming: true },
  { key: "dead_end", title: "Dead end", confirming: false },
] as const;
export type ItemStatus = (typeof STATUSES)[number]["key"];
export interface BoardStatus { key: ItemStatus; title: string; confirming: boolean }
export const CONFIRMED: ItemStatus = "confirmed";
/** Where a fork's write-back onto `confirmed` stops: one step short (L8). */
export const ONE_SHORT: ItemStatus = "investigating";
export const isStatus = (s: unknown): s is ItemStatus => STATUSES.some((x) => x.key === s);

export interface SeatView {
  id: string;
  member: { id: string; handle: string; kind: "human" | "agent" };
  role: SeatRole;
  state: SeatState;
  /** `fork`: a seat made by forking a board item (its thread may be in another channel); null: a person's seat. */
  kind: "seat" | "fork" | null;
  brief: Brief | null;
  target: string | null;
  thread_id: string | null;
  limit: number | null;
  spent: number;
  /** Why a paused seat is paused: over a limit, its swarm's pause, or a member's pause (`by`: its handle). */
  paused: { why: "budget" | "seat" | "swarm"; by: string | null } | null;
  /** A paused seat over a limit (L5): which limit holds it and the viewer's remedy (ADR 0017). */
  over: SeatOver | null;
}

/**
 * A held seat's limit and remedy, for the viewer. `limit`: a seat limit or the swarm's; `seat`: the seat whose limit it
 * is (the held seat's own, or its cap seat, whose limit the seats naming it share), null for the
 * swarm's. `remedy`: `adjust` only when the budget verb lets the viewer raise that limit, else `ask` (whom: handles with `@`).
 * `shared`: when a lead seat's limit holds it (its `cap_seat`), that limit, the spend it binds (the lead seat's and the
 * seats naming it), those seats, and whether the lead seat is released.
 */
export interface SeatOver {
  limit: "seat" | "swarm"; seat: string | null; remedy: "adjust" | "ask"; ask: string | null;
  shared: { limit: number | null; spent: number; seats: string[]; released: boolean } | null;
}

/** The CLI's command for raising the limit a held seat is over. */
export const raiseCmd = (huddle: string, o: Pick<SeatOver, "seat">): string => `mue swarm budget ${huddle}${o.seat ? ` --seat ${o.seat}` : ""} --limit …`;

/**
 * The CLI's hint for a held seat (L5): raise the limit (then resume the seat, when a member paused it too), or whom to
 * ask. `me`: the reader (`person`: a person's own session, no claim). A person's pause is lifted only by a person, so a
 * reader that is not one, nor the one who paused the seat, is told to ask whoever did.
 */
export function overHint(huddle: string, x: { id: string; paused: SeatView["paused"]; over: SeatOver }, me: { person: boolean; handle: string }): string {
  const o = x.over;
  if (o.remedy === "ask") return `ask ${o.ask} to raise it`;
  const raise = `raise it (${raiseCmd(huddle, o)})`;
  if (x.paused?.why !== "seat") return raise;
  if (me.person || x.paused.by === me.handle) return `${raise}, then resume the seat (mue swarm resume ${huddle} --seat ${x.id})`;
  return `${raise}, then ask @${x.paused.by ?? "?"} to resume the seat`;
}

/**
 * The limit holding a seat, as the CLI names it (`held by …`): the swarm's, the seat's own, or its lead seat's. A shared
 * limit (`over.shared`) adds whether the lead seat is released, the spend it binds over the limit and the seats naming it.
 * `fmt`: the reader's token formatter.
 */
export function heldBy(over: SeatOver, selfId: string, fmt: (n: number | null) => string): string {
  const sh = over.shared;
  const note = sh ? `${sh.released ? " (released)" : ""}, shared ${fmt(sh.spent)} / ${fmt(sh.limit)} (seats ${sh.seats.join(", ")})` : "";
  return over.limit === "swarm" ? "the swarm's limit" : over.seat === selfId ? `the seat's limit${note}` : `lead seat ${over.seat}'s limit${note}`;
}

/** A post into the huddle (`mue swarm post`): its seat, and whether it is the lead's digest. */
export interface PostView {
  id: string;
  seat_id: string | null;
  digest: boolean;
  author: { id: string | null; handle: string | null };
  body: string;
  created_at: string;
}

export interface ItemView {
  id: string;
  title: string;
  summary: string;
  status: ItemStatus;
  version: number;
  from_message: string | null;
  added_by: string | null;
  verifier: string | null;
  /** `thread_id` is null where the viewer may not read the fork's channel. */
  fork: { thread_id: string | null; mapping: Record<string, ItemStatus>; done: boolean } | null;
  links: { message_id: string; evidence: boolean; author_seat: string | null; body: string; thread_id: string }[];
  updated_at: string;
}

/** An item's history (N1): its `swarm.item.*` thread events, before and after. */
export interface ItemEventView { id: number; kind: string; actor: string | null; seat_id: string | null; before: unknown; after: unknown; at: string }

export interface SpendByRole { hunting: number; verification: number; triage: number; forks: number }

export interface SwarmView {
  thread_id: string;
  owner: { id: string; handle: string };
  goal: string;
  direction: string;
  state: SwarmState;
  paused_reason: string | null;
  max_running: number;
  running: number;
  /** The seat channel's path; null when the viewer may not see that channel. */
  seat_channel: string | null;
  /** The stop rule (N5): spend past this % of the limit pauses the swarm and asks the owner. */
  spend_pct: number | null;
  limit: number | null;
  spent: number;
  seats: SeatView[];
  posts: PostView[];
  /** Weighted spend by what the seats do: hunting (workers), verification (verifiers), triage (the lead), forks. */
  spend_by_role: SpendByRole;
  /**
   * What the viewer may do. `settings`: `max_running` and the stop rule (the person owner's alone); `budget`: the
   * swarm's own limit (the owner's). A seat's limit is also the lead's to change, but not its own member's seats'.
   * `forks`: a fork seat's Adjust, pause and resume (the owner keeps them on a stopped swarm's forks).
   */
  can: { manage: boolean; settings: boolean; budget: boolean; forks: boolean; member: boolean; my_seat: string | null };
}

/** Which line of `SpendByRole` a seat's spend counts on. */
export const roleLine = (role: SeatRole, kind: SeatView["kind"]): keyof SpendByRole | null =>
  kind === "fork" ? "forks" : role === "worker" ? "hunting" : role === "verifier" ? "verification" : role === "lead" ? "triage" : null;

export interface BoardView {
  swarm: { thread_id: string; state: SwarmState; read_only: boolean };
  statuses: BoardStatus[];
  items: ItemView[];
}

export interface ItemDetail {
  item: ItemView;
  history: ItemEventView[];
  statuses: BoardStatus[];
}

// ---- rules ----------------------------------------------------------------------------------------

/** One provider call's usage, as the wrapper reads it. */
export interface CallUsage {
  /** Input not read from or written to the cache. */
  uncached_input: number;
  cache_write: number;
  cache_read: number;
  output: number;
}

/** L4: uncached input + cache writes + output + one tenth of cache reads. */
export function weighted(u: CallUsage): number {
  const n = (x: number) => (Number.isFinite(x) && x > 0 ? Math.floor(x) : 0);
  return n(u.uncached_input) + n(u.cache_write) + n(u.output) + Math.floor(n(u.cache_read) / 10);
}

/** A limit as stored: null or 0 is "no limit"; anything else a whole number of weighted tokens. */
export function limitOf(raw: unknown): number | null | "bad" {
  if (raw === undefined || raw === null || raw === "" || raw === 0 || raw === "0") return null;
  const n = typeof raw === "string" ? Number(raw.replace(/[_,]/g, "").replace(/k$/i, "e3").replace(/m$/i, "e6")) : raw;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return "bad";
  return n === 0 ? null : n;
}

export const isOver = (b: { limit: number | null; spent: number }): boolean => b.limit !== null && b.spent >= b.limit;

/**
 * L8: who may confirm an item. Counted by seat: the item's adder and every evidence author are refused; an item with no
 * evidence cannot be confirmed. Null when allowed, else the reason.
 */
export function gateRefusal(item: { added_by: string | null }, evidence: { author_seat: string | null }[], verifierSeat: string | null): string | null {
  if (!evidence.length) return "no_evidence";
  if (!verifierSeat) return "not_a_member";
  if (item.added_by === verifierSeat) return "verifier_is_adder";
  if (evidence.some((e) => e.author_seat === verifierSeat)) return "verifier_is_evidence_author";
  return null;
}

/** One row of a fork's write-back as it takes effect: the exit, the status it moves the item to, and whether it asks to verify. */
export interface WriteBack { exit: string; status: ItemStatus; asks: boolean }

/** A fork's write-back as it takes effect (L8): onto `confirmed` it stops one step short and asks to verify. */
export function writeBacks(mapping: Record<string, ItemStatus>): WriteBack[] {
  return Object.entries(mapping).map(([exit, status]) => (status === CONFIRMED ? { exit, status: ONE_SHORT, asks: true } : { exit, status, asks: false }));
}
export const writeBackLine = (rows: WriteBack[]): string => rows.map((w) => `${w.exit}→${w.status}${w.asks ? " (asks to verify)" : ""}`).join(", ") || "(no mapping)";

/** The write-back mapping prefilled from names that match (child exit → board status). */
export function prefillMapping(exits: string[]): Record<string, ItemStatus> {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const out: Record<string, ItemStatus> = {};
  for (const e of exits) {
    const s = STATUSES.find((x) => norm(x.key) === norm(e) || norm(x.title) === norm(e));
    if (s) out[e] = s.key;
  }
  return out;
}
