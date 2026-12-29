// Rolodex: the contact book as a place to find people (ADR 0024). The pure rules `mue contacts` (on the server) and the
// page (as you type) share: tag slugs and their names on screen, who counts as a person, what a search matches, why, in
// what order, and which tags it could narrow to. Filters are the Docs library's own (doc-tags.ts): OR within a group,
// AND across groups, `<group>:` for Not set.
import { compareGroups, facetOf, groupLabel, groupOf, isUnset, passes, selection, type Selection, type TagGroupDecl } from "./doc-tags.ts";
import { globMatch } from "./glob.ts";

export const SUMMARY_MAX = 280;
export const TAG_GROUP_MAX = 40;
export const TAG_VALUE_MAX = 120;
export const NOTE_MAX = 4000;
/** The two groups a person's line reads ("IT lead at Hazel Lane School"). They are always declared. */
export const COMPANY = "company";
export const ROLE = "role";

/** A group of contact tags the configuration declares (`contacts: tags:` in taxonomy/tags.yaml): a Docs group, and names for its values. Any other group works too, after these. */
export interface ContactGroup extends TagGroupDecl { labels?: Record<string, string> }
/** The groups an installation that declares none has. */
export const DEFAULT_GROUPS: readonly ContactGroup[] = [
  { group: COMPANY, label: "Company" }, { group: ROLE, label: "Role" }, { group: "concern", label: "Cares about" },
  { group: "feature", label: "Uses or wants" }, { group: "stage", label: "Stage" },
];

/** A live tag on a person. `label` is its value as shown; `evidence` and `thread` only for who may read that thread. `agent`: an agent wrote it itself, and `id` undoes it. */
export interface ContactTag { id: string; agent: boolean; tag: string; label: string; source: string; by: string | null; proposed_by: string | null; at: string | Date; evidence: string | null; thread: string | null }
/**
 * A team note, sent only to who may read it. `by`: null for one from the contact book before Rolodex, which did not record
 * who wrote it. `thread`: the one it is linked to, `closed` when not every member reads its channel. `agent`: an agent wrote
 * it itself, on `evidence`, and `id` undoes it.
 */
export interface ContactNote {
  id: string; agent: boolean; evidence: string | null; body: string; source: string; by: string | null; proposed_by: string | null; mine: boolean; at: string | Date; edited_at: string | Date | null;
  thread: { id: string; title: string; channel_path: string; closed: boolean } | null;
}
/** A person as `email.contacts.list` sends them: only what the reader may know (dates are strings once over the wire). */
export interface Contact {
  id: string; address: string; name: string; summary: { text: string; by: string | null; at: string | Date } | null; tags: ContactTag[];
  source: "hand" | "thread"; added_by: string | null; created_at: string | Date;
  /** Someone wrote about them or added them by hand; the rest are only addresses seen in mail. */
  person: boolean;
  ignored: { by: string | null; at: string | Date } | { pattern: string } | null;
  /** The notes the reader may read, latest first. */
  notes: ContactNote[];
  /** No mail goes to them: the reason to an admin, `true` to anyone else. */
  suppressed: string | boolean;
  /** Every mail from them came as a sender not on the thread. */
  flagged: boolean;
  /** Mail on threads the reader may read. */
  last_mail_at: string | Date | null; threads: number; follow_up_due: boolean;
}

/** One tag or one note proposed for a person, not written on them until someone accepts it. Sent only to who may decide it. */
export interface Proposal {
  id: string; tag: string | null; label: string | null; note: string | null; by: string | null; at: string | Date;
  /** Read by an agent's run in its thread's mail: untrusted text. False: a person's suggestion. */
  agent: boolean;
  /** `flagged`: the person wrote to it and is not on it. Null: a suggestion about no thread. */
  thread: { id: string; title: string; channel_path: string; flagged: boolean } | null;
  /** The person has the tag already, added since it was proposed: accepting it changes nothing. */
  on: { by: string | null; at: string | Date } | null;
  /** It was decided, and that was undone: `mue contacts redo <change>` takes it up again. */
  undone: { change: string; accepted: boolean; by: string | null; at: string | Date } | null;
}
/** Everything proposed for one person that waits for a yes or a no. */
export interface ProposalCard { contact: Pick<Contact, "id" | "address" | "name" | "summary" | "person"> & { tags: ContactTag[] }; proposals: Proposal[] }
/** Accepting takes the ones ticked, each as proposed or as changed. */
export interface Taken { id: string; value?: string }
/** What a decision did: `change` undoes it. */
export interface Decided {
  change: string; accepted: boolean; contact: { id: string; address: string; name: string };
  added: { tag: string; label: string }[]; notes: number;
  /** Ticked, and already on the person: left as they were. */
  already: { tag: string; label: string; by: string | null }[];
  /** How many were left out, or dismissed. */
  left: number;
}

// ---- tags ----------------------------------------------------------------------------------------------------------

/** A tag's value as it is kept: "Acme Corp" → `acme-corp`, "Café Zürich" → `cafe-zurich`. "" when nothing is left. */
export const slug = (text: string): string => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC").toLowerCase()
  .replace(/[\s_/.\p{Pd}]+/gu, "-").replace(/[^\p{L}\p{M}\p{N}-]/gu, "").replace(/-+/g, "-").replace(/^-|-$/g, "");

/**
 * The group a typed one means: a declared one, by its slug or by its label ("Cares about" is `concern`), else its own slug
 * ("Tech Stack" is `tech-stack`). "" when nothing is left of it that can name a group.
 */
export function groupNamed(typed: string, groups: readonly ContactGroup[]): string {
  const group = slug(typed), written = typed.trim().toLowerCase();
  const declared = groups.find((g) => g.group === written) ?? groups.find((g) => g.group === group) ?? (group ? groups.find((g) => g.label && slug(g.label) === group) : undefined);
  return declared?.group ?? (facetOf(`${group}:`) ? group : "");
}
/** The declared groups, then the others these tags are in, A–Z. */
export const groupsWith = (groups: readonly ContactGroup[], tags: readonly string[]): ContactGroup[] =>
  [...groups, ...[...new Set(tags.map(groupOf))].filter((g) => !groups.some((d) => d.group === g)).sort(compareGroups(groups)).map((group) => ({ group }))];

/**
 * A typed `group:value` as the tag to keep, with the value as typed when the slug loses something ("ACME Corp", not
 * "acme corp"); a value typed as its label in the configuration is that value. Any group will do; `problem` says what is wrong with text that is no tag.
 */
export function parseTag(text: string, groups: readonly ContactGroup[]): { tag: string; spelling: string } | { problem: string } {
  const i = text.indexOf(":");
  if (i < 0) return { problem: `a tag is group:value, like role:teacher (groups: ${groups.map((g) => g.group).join(", ")}, or one of your own)` };
  const name = text.slice(0, i).trim(), group = groupNamed(name, groups), typed = text.slice(i + 1).replace(/\s+/g, " ").trim();
  if (!group) return { problem: name ? `“${name}” cannot name a group: that takes letters from a to z, digits and dashes` : "a tag needs a group before its colon, like role:teacher" };
  if (group.length > TAG_GROUP_MAX && !groups.some((g) => g.group === group)) return { problem: `a tag's group is at most ${TAG_GROUP_MAX} characters` };
  const named = labelled(group, typed, groups);
  if (named) return { tag: `${group}:${named}`, spelling: "" };
  const value = slug(typed);
  if (!value) return { problem: typed ? `“${typed}” has no letter or digit to make a tag of` : `${group}: needs a value` };
  if (typed.length > TAG_VALUE_MAX || value.length > TAG_VALUE_MAX) return { problem: `a tag's value is at most ${TAG_VALUE_MAX} characters` };
  return { tag: `${group}:${value}`, spelling: typed.replace(/[\s-]+/g, "-") === value ? "" : typed };
}

/** What was typed after a `group:` already on screen; the group typed again is not part of it. "" when nothing is left. */
export const typedValue = (group: string, text: string, groups: readonly ContactGroup[]): string => {
  const i = text.indexOf(":");
  return (i >= 0 && groupNamed(text.slice(0, i), groups) === group ? text.slice(i + 1) : text).trim();
};

/** The value a label in the configuration names, whatever its case. */
const labelled = (group: string, typed: string, groups: readonly ContactGroup[]): string | undefined =>
  Object.entries(groups.find((g) => g.group === group)?.labels ?? {}).find(([, label]) => label.toLowerCase() === typed.toLowerCase())?.[0];

/**
 * A filter as typed: its group and value made slugs, so `Company:Acme Corp` finds `company:acme-corp`; one typed as its label
 * in the configuration is that group or value. A tag written as it is kept is always itself. Null when it is not one.
 */
export function filterTag(text: string, groups: readonly ContactGroup[] = []): string | null {
  const i = text.indexOf(":");
  const f = facetOf(text.trim()) ?? { group: i < 0 ? "" : groupNamed(text.slice(0, i), groups), value: text.slice(i + 1) };
  if (!f.group) return null;
  const slugged = slug(f.value), value = (slugged !== f.value && labelled(f.group, f.value.replace(/\s+/g, " ").trim(), groups)) || slugged;
  return value || !f.value.trim() ? `${f.group}:${value}` : null;
}

/** The tag a typed one is written as (`parseTag`), to show before it is saved; for one that is refused, the nearest to it, or null. */
export function writtenTag(text: string, groups: readonly ContactGroup[]): string | null {
  const r = parseTag(text, groups);
  return "tag" in r ? r.tag : filterTag(text, groups);
}

const capital = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);
/** A slug in plain words: a company as a name (`acme-corp` → "Acme Corp"), anything else as a phrase ("Data residency"). */
const plainWords = (tag: string): string => {
  const f = facetOf(tag);
  if (!f) return tag;
  return f.group === COMPANY ? f.value.split("-").map(capital).join(" ") : capital(f.value.replace(/-/g, " "));
};
/** A tag's name on screen: the configuration's label; for a company, else, the spelling someone gave it; else plain words. */
export function tagLabel(tag: string, groups: readonly ContactGroup[], spelling = ""): string {
  if (isUnset(tag)) return "Not set";
  const f = facetOf(tag);
  const labels = groups.find((g) => g.group === f?.group)?.labels;
  return (labels && Object.hasOwn(labels, f!.value) ? labels[f!.value]! : "") || (f?.group === COMPANY && spelling) || plainWords(tag);
}
/** The name of any tag, a filter's too: as the people who carry it have it, else by its group's labels. */
export function labeller(people: readonly Contact[], groups: readonly ContactGroup[]): (tag: string) => string {
  const known = new Map(people.flatMap((c) => c.tags.map((t) => [t.tag, t.label] as const)));
  return (tag) => known.get(tag) ?? tagLabel(tag, groups);
}

// ---- who ------------------------------------------------------------------------------------------------------------

export const nameOf = (c: Pick<Contact, "name" | "address">): string => c.name || c.address;
/** A person's initials, from their name; with none, from the address. */
export const initials = (c: Pick<Contact, "name" | "address">): string => nameOf(c).split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]).join("").toUpperCase();

/**
 * The role and company a person's line names, each the first they were given; a second one stays a tag. A company whose
 * name is their own ("Allotment Office") is left out of the line.
 */
export function lineOf(c: Pick<Contact, "name" | "tags">): { role: ContactTag | null; company: ContactTag | null } {
  const first = (group: string) => c.tags.find((t) => groupOf(t.tag) === group) ?? null;
  const company = first(COMPANY);
  return { role: first(ROLE), company: company && company.label.toLowerCase() !== c.name.toLowerCase() ? company : null };
}
/** "IT lead at Hazel Lane School", or "" with neither. */
export const lineText = (c: Pick<Contact, "name" | "tags">): string => { const { role, company } = lineOf(c); return [role?.label, company?.label].filter(Boolean).join(" at "); };

/** The configuration's pattern an address matches (`no-reply@*`), if any. Both sides are lower case. */
export const ignoredBy = (address: string, patterns: readonly string[]): string | null => patterns.find((p) => globMatch(p.toLowerCase(), address)) ?? null;

export const VIEWS = ["people", "all", "ignored"] as const;
export type View = (typeof VIEWS)[number];
/** People: someone wrote about them (a tag, a summary, a note you may read) or added them. All addresses: everyone else too. Ignored: left out of both. */
export const inView = (people: readonly Contact[], view: View): Contact[] =>
  people.filter((c) => (view === "ignored" ? !!c.ignored : !c.ignored && (view === "all" || c.person)));

// ---- asking ---------------------------------------------------------------------------------------------------------

/** Lower case with accents off, position by position of the composed text, so a match can be marked where it was found. */
const fold = (text: string): string => {
  if (!/[^\0-\x7f]/.test(text)) return text.toLowerCase();
  let s = "";
  for (const c of text.normalize("NFC").split("")) s += c.normalize("NFD")[0]!.toLowerCase()[0];
  return s;
};
export const wordsOf = (q: string): string[] => [...new Set(fold(q).split(/\s+/).filter(Boolean))];
const says = (text: string, w: string) => fold(text).includes(w);
/**
 * A text cut where the words are found, for marking: every second part is a match. `starts`: only at the start of a word,
 * for a tag's label, as `namesTag` matches it ("sso" is not in "Association").
 */
export function markParts(raw: string, words: readonly string[], starts = false): string[] {
  const text = raw.normalize("NFC"), low = fold(text), parts: string[] = [];
  let from = 0;
  const next = (w: string) => {
    if (starts && w.length < 2) return -1;
    let i = low.indexOf(w, from);
    while (starts && i > 0 && !/[\s-]/.test(low[i - 1]!)) i = low.indexOf(w, i + 1);
    return i;
  };
  for (;;) {
    let at = -1, len = 0;
    for (const w of words) { const i = next(w); if (i >= 0 && (at < 0 || i < at || (i === at && w.length > len))) (at = i), (len = w.length); }
    if (at < 0) return [...parts, text.slice(from)];
    parts.push(text.slice(from, at), text.slice(at, at + len));
    from = at + len;
  }
}

/** Whether a word names a tag: the start of a word of its value or its label ("sso", "data", "self-host"), or `concern:s`. */
export function namesTag(t: { tag: string; label: string }, w: string): boolean {
  if (w.includes(":")) return fold(t.tag).startsWith(w);
  if (w.length < 2) return false;
  const value = facetOf(t.tag)?.value ?? "", starts = (s: string) => s.startsWith(w) || s.split(/[\s-]+/).some((part) => part.startsWith(w));
  return starts(fold(value)) || starts(fold(t.label));
}

export type Reason = { kind: "tag"; tag: ContactTag } | { kind: "note"; note: ContactNote } | { kind: "summary" | "name" | "address" };
/**
 * Why a person matches: the tags asked for, then what the words were found in. Null when a word is nowhere, so everyone
 * listed has said why. One company's people all share it, so with other filters beside it the company is no reason.
 */
export function reasonsFor(c: Contact, words: readonly string[], sel: Selection): Reason[] | null {
  const summary = c.summary?.text ?? "";
  if (!words.every((w) => says(c.name, w) || says(c.address, w) || says(summary, w) || c.tags.some((t) => namesTag(t, w)) || c.notes.some((n) => says(n.body, w)))) return null;
  const asked = new Set([...sel].filter(([g]) => g !== COMPANY || sel.size === 1).flatMap(([, values]) => values));
  const found = (text: string) => words.some((w) => says(text, w));
  return [
    ...c.tags.filter((t) => asked.has(t.tag) || words.some((w) => namesTag(t, w))).map((tag) => ({ kind: "tag" as const, tag })),
    ...c.notes.filter((n) => found(n.body)).map((note) => ({ kind: "note" as const, note })),
    ...(["summary", "name", "address"] as const).filter((k) => found(k === "summary" ? summary : c[k])).map((kind) => ({ kind })),
  ];
}
/** The line of a note the words are found in, as plain text, cut around the first of them. */
export function noteLine(body: string, words: readonly string[], max = 160): string {
  const lines = body.normalize("NFC").split("\n").filter((l) => l.trim());
  const line = lines.find((l) => words.some((w) => says(l, w))) ?? lines[0] ?? "";
  const text = line.trim().replace(/^(#+|>|[-*]|\d+[.)])\s+/, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\*([^*]+)\*/g, "$1").replace(/`([^`]+)`/g, "$1");
  if (text.length <= max) return text;
  const at = Math.min(...words.map((w) => fold(text).indexOf(w)).filter((i) => i >= 0), text.length);
  const from = at > max - 40 && at < text.length ? Math.min(at - 40, text.length - max) : 0;
  return `${from ? "…" : ""}${text.slice(from, from + max).trim()}${from + max < text.length ? "…" : ""}`;
}

type Told = Extract<Reason, { kind: "tag" } | { kind: "note" }>;
/**
 * The reasons a row does not already show in place: a match in the name, address, line or summary is marked there. A tag
 * of the line that the words name only by its slug (`acme-corp`) has no mark, so it is told.
 */
export const toldReasons = (c: Contact, why: readonly Reason[], words: readonly string[]): Told[] => {
  const line = lineOf(c);
  const shown = (t: ContactTag) => (t === line.role || t === line.company) && (markParts(t.label, words, true).length > 1 || !words.some((w) => namesTag(t, w)));
  return why.flatMap((r) => (r.kind === "note" || (r.kind === "tag" && !shown(r.tag)) ? [r] : []));
};

/** A reason in words, as `mue contacts --why` prints it. */
export const reasonText = (r: Reason, groups: readonly ContactGroup[], words: readonly string[] = []): string =>
  r.kind === "note" ? `Note: ${noteLine(r.note.body, words)}${r.note.by ? ` · @${r.note.by}` : ""}`
  : r.kind === "tag" ? `${groupLabel(groupOf(r.tag.tag), groups)}: ${r.tag.label}${r.tag.evidence ? ` · ${r.tag.evidence}` : ""}` : `in the ${r.kind}`;

export interface Match { c: Contact; why: Reason[] }
/** Whom the words find, before any filter (what the filters count), and those who pass it: most reasons first, then latest contact, then name. */
export function find(people: readonly Contact[], q: string, tags: readonly string[], groups: readonly ContactGroup[]): { found: Match[]; shown: Match[] } {
  const words = wordsOf(q), sel = selection(tags, groups);
  const found = people.flatMap((c) => { const why = reasonsFor(c, words, sel); return why ? [{ c, why }] : []; });
  const at = (m: Match) => (m.c.last_mail_at ? +new Date(m.c.last_mail_at) : 0);
  const shown = found.filter((m) => passes(m.c.tags.map((t) => t.tag), sel))
    .sort((a, b) => b.why.length - a.why.length || at(b) - at(a) || nameOf(a.c).localeCompare(nameOf(b.c)) || (a.c.id < b.c.id ? -1 : 1));
  return { found, shown };
}

// ---- suggesting tags ------------------------------------------------------------------------------------------------

/** A tag in use, and how many people and documents (that the reader may see) carry it. */
export interface KnownTag { tag: string; label: string; people: number; docs: number }
/** The tags people carry, the most used first. `docs`: the documents' tags, whose spelling should win too. */
export function vocabulary(people: readonly Contact[], groups: readonly ContactGroup[], docs: readonly string[] = []): KnownTag[] {
  const out = new Map<string, KnownTag>();
  const label = labeller(people, groups);
  const hit = (tag: string, k: "people" | "docs") => { const t = out.get(tag) ?? { tag, label: label(tag), people: 0, docs: 0 }; t[k]++; out.set(tag, t); };
  for (const c of people) if (!c.ignored) for (const t of c.tags) hit(t.tag, "people");
  for (const t of docs) hit(t, "docs");
  return [...out.values()].sort((a, b) => b.people + b.docs - a.people - a.docs || a.tag.localeCompare(b.tag));
}
/** The known tags a half-typed one could mean: `company:green c`, or words of a value in any group. */
export function matchingTags(known: readonly KnownTag[], typed: string, groups: readonly ContactGroup[]): KnownTag[] {
  const i = typed.indexOf(":"), group = i < 0 ? null : groupNamed(typed.slice(0, i), groups);
  const words = fold(typed.slice(i + 1)).split(/[\s-]+/).filter(Boolean);
  return known.filter((t) => (group === null || groupOf(t.tag) === group)
    && words.every((w) => [slug(facetOf(t.tag)?.value ?? ""), t.label].some((s) => fold(s).split(/[\s-]+/).some((part) => part.startsWith(w)))));
}
/** "Narrow to": the tags a question already names, with the words choosing one uses up. */
export function offers(known: readonly KnownTag[], q: string, tags: readonly string[]): (KnownTag & { rest: string })[] {
  const words = wordsOf(q);
  return known.filter((t) => t.people && !tags.includes(t.tag)).map((t) => ({ t, on: words.filter((w) => namesTag(t, w)) })).filter((x) => x.on.length)
    .sort((a, b) => b.on.length - a.on.length || b.t.people - a.t.people).slice(0, 4)
    .map(({ t, on }) => ({ ...t, rest: q.split(/\s+/).filter((w) => w && !on.includes(fold(w))).join(" ") }));
}

/** A filter in words: "Cares about: SSO or Data residency and Role: IT lead". */
export const filterText = (sel: Selection, groups: readonly ContactGroup[], label: (tag: string) => string): string =>
  [...sel].map(([g, values]) => `${groupLabel(g, groups)}: ${values.map(label).join(" or ")}`).join(" and ");

// ---- the timeline ---------------------------------------------------------------------------------------------------

export const TIMELINE = ["email", "changes"] as const;
/** A thread they mailed on: how many mails to or from them, and the last one (`from`: the member who sent it, null when they did). */
export interface MailEvent {
  kind: "email"; at: string | Date; thread: { id: string; title: string; state: string; channel_path: string };
  mails: number; message: string | null; from: string | null; follow_up: "due" | "waiting" | null; flagged: boolean;
}
/** What one member wrote about them at one time (`by` null: moved from the contact book before Rolodex). */
export interface ChangeEvent { kind: "changes"; at: string | Date; by: string | null; person: boolean; added: string[]; removed: string[]; summary: "wrote" | "cleared" | null }
/**
 * What an agent wrote about one person at one time (`agent`), or what someone accepted of what agents proposed. `id` undoes
 * it, or redoes it: `can` says which the reader may do now. `from`: what it was read in, only for who may read that thread.
 * `undone`: when nothing of it is left. An undone note's text is sent only to who undid it and to administrators.
 */
export interface BookChange {
  id: string; at: string | Date; by: string | null; agent: boolean; proposed_by: string[];
  tags: { id: string; tag: string; label: string; undone: Undoing | null }[]; notes: { id: string; body: string | null; undone: Undoing | null }[];
  from: { evidence: string | null; id: string; title: string; channel_path: string }[]; undone: Undoing | null; can: "undo" | "redo" | null;
}
interface Undoing { by: string | null; at: string | Date }
export type AgentEvent = { kind: "agent" } & BookChange;
export type TimelineEvent = MailEvent | ChangeEvent | AgentEvent;

export const TOGETHER = 10 * 60_000;
/** Changes as they were made, one a row, put together when one member made them within ten minutes. Latest first. */
export function togetherAtOnce(rows: readonly ({ at: Date; by: string | null } & Partial<Pick<ChangeEvent, "person" | "summary"> & { added: string; removed: string }>)[]): ChangeEvent[] {
  const out: (ChangeEvent & { at: Date })[] = [], last = new Map<string | null, ChangeEvent & { at: Date }>();
  for (const r of [...rows].reverse().sort((a, b) => +b.at - +a.at)) {
    let g = last.get(r.by);
    if (!g || +g.at - +r.at > TOGETHER) last.set(r.by, (g = { kind: "changes", at: r.at, by: r.by, person: false, added: [], removed: [], summary: null })), out.push(g);
    if (r.person) g.person = true;
    if (r.added) g.added.unshift(r.added);
    if (r.removed) g.removed.unshift(r.removed);
    if (r.summary) g.summary = r.summary;
  }
  return out;
}
