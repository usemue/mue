// The parts of a person Rolodex's screens draw the same way (ADR 0024): their initials, marked text, where something
// was read, and the box that adds a tag, with suggestions from people and documents.
import { A } from "@solidjs/router";
import { createResource, createSignal, createUniqueId, For, onMount, Show } from "solid-js";
import { api, problemText } from "../api.ts";
import { groupLabel, groupOf } from "../../domain/doc-tags.ts";
import { groupNamed, groupsWith, initials, markParts, matchingTags, parseTag, slug, type Contact, type ContactGroup, type KnownTag } from "../../domain/rolodex.ts";
import { Icon } from "../icons.tsx";
import { TagText } from "./docs-library.tsx";

export const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

/** An outside person's initials, drawn unlike a member's. */
export const Face = (props: { c: Pick<Contact, "name" | "address">; large?: boolean }) => <span class="avatar rx-face" classList={{ "rx-face-large": !!props.large }} aria-hidden="true">{initials(props.c)}</span>;

const SOURCE = { manual: ["Manual", "person"], thread: ["Thread", "hash"], email: ["Email", "send"] } as const;
const sourceOf = (source: string) => SOURCE[source as keyof typeof SOURCE] ?? [source, "person"];
export const sourceName = (source: string): string => sourceOf(source)[0];
/** Where something was read: by hand, in a thread, in outside mail. */
export const SourceMark = (props: { source: string }) => <span class="rx-source"><Icon name={sourceOf(props.source)[1]} />{sourceName(props.source)}</span>;

/** Why an agent could write this itself, under what it wrote. */
export const Allowed = (props: { by: string | null }) => <p class="muted">Applied without asking: @{props.by} is allowed by <A href="/config?path=taxonomy/tags.yaml">Configuration</A></p>;

/** Text with the words asked for marked; `starts`: only where they start a word, for a tag's label. */
export const Marked = (props: { text: string; words: readonly string[]; starts?: boolean }) => <For each={markParts(props.text, props.words, props.starts)}>{(part, i) => (i() % 2 ? <mark>{part}</mark> : part)}</For>;

interface Option { key: string; meta: string; fresh?: boolean; /** Fills the box with a group. */ fill?: string; /** Adds a tag, as typed when it is new. */ pick?: string }

/**
 * The box that adds tags: groups first (the declared ones, then others in use), then the tags people and documents carry,
 * then what was typed as a new one, in a group of its own if need be.
 * `onPick` gets `group:value` as typed, so a new company keeps its spelling, and answers with what went wrong, if anything. The
 * box is emptied only of what was added: what is typed while that is saved stays.
 */
export function TagBox(props: { has: readonly string[]; groups: readonly ContactGroup[]; onPick: (typed: string) => Promise<string | void> | string | void; onClose: () => void }) {
  const list = createUniqueId();
  let input!: HTMLInputElement;
  const [q, setQ] = createSignal("");
  const [at, setAt] = createSignal(-1);
  const [err, setErr] = createSignal("");
  const [known] = createResource(() => api<{ tags: KnownTag[] }>("email.contacts.tags").then((r) => r.tags, (e: unknown) => { setErr(`Suggestions could not be loaded: ${problemText(e)}`); return []; }));
  onMount(() => input.focus());
  const counts = (t: KnownTag) => [t.people ? people(t.people) : "", t.docs ? `${t.docs} document${t.docs === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
  const groups = () => groupsWith(props.groups, [...(known() ?? []).map((t) => t.tag), ...props.has]);
  const isGroup = (group: string) => groups().some((g) => g.group === group);
  const group = () => (q().includes(":") ? groupNamed(q().slice(0, q().indexOf(":")), props.groups) : null);
  const typed = () => q().slice(q().indexOf(":") + 1).trim();
  /** What was typed as a tag of its group, or of every group when it names none; nothing when it is no tag yet. */
  const fresh = () => (typed() ? (group() === null ? groups().map((g) => g.group) : [group()!]) : []).flatMap((g) => {
    const text = `${g}:${typed()}`, r = parseTag(text, props.groups);
    return "tag" in r ? [{ text, tag: r.tag }] : [];
  });
  const options = (): Option[] => {
    const fills = (list: readonly ContactGroup[]) => list.map((g) => ({ key: `${g.group}:`, meta: groupLabel(g.group, groups()), fill: `${g.group}:` }));
    if (!q().trim()) return fills(groups());
    const near = matchingTags(known() ?? [], q(), props.groups).filter((t) => !props.has.includes(t.tag));
    return [
      ...(group() === null ? fills(groups().filter((g) => g.group.startsWith(slug(q())))) : []),
      ...near.slice(0, group() === null ? 4 : 6).map((t) => ({ key: t.tag, meta: counts(t), pick: t.tag })),
      ...fresh().filter((f) => !props.has.includes(f.tag) && !near.some((t) => t.tag === f.tag)).map((f) => ({ key: f.tag, meta: isGroup(groupOf(f.tag)) ? "New tag" : "New group", fresh: true, pick: f.text })),
    ];
  };
  const problem = () => {
    if (err()) return err();
    if (group() === null || (group() && !typed())) return "";
    const r = parseTag(q(), props.groups);
    return "problem" in r ? r.problem : props.has.includes(r.tag) ? "Already on this person." : "";
  };
  const saved = () => (group() !== null && fresh()[0] && fresh()[0]!.tag !== q().trim() ? fresh()[0]!.tag : "");
  const choose = async (o: Option) => {
    setErr("");
    if (o.fill) { setQ(o.fill); setAt(-1); input.focus(); return; }
    const asked = q(), wrong = await props.onPick(o.pick!);
    if (wrong) setErr(wrong); else { setErr(""); setAt(-1); if (q() === asked) setQ(""); }
    input.focus();
  };
  const key = (e: KeyboardEvent) => {
    const list = options();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length) setAt((at() + (e.key === "ArrowDown" ? 1 : at() < 0 ? 0 : -1) + list.length) % list.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      // With nothing chosen, Enter takes exactly what was typed, or the only suggestion.
      const exact = group() === null ? undefined : list.find((o) => o.pick && (o.key === fresh()[0]?.tag));
      const o = at() >= 0 ? list[at()] : exact ?? (list.length === 1 ? list[0] : undefined);
      if (o) void choose(o); else if (q().trim() && !problem()) setErr("Pick one below: arrow keys, then Enter.");
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      props.onClose();
    }
  };
  return (
    <div class="rx-tag-box">
      <span class="rx-tag-editor tag-editor">
        <input ref={input} type="text" role="combobox" autocomplete="off" spellcheck={false} aria-label="Add a tag" aria-expanded="true" aria-controls={list} aria-autocomplete="list" aria-activedescendant={at() >= 0 ? `${list}-${at()}` : undefined}
          placeholder="company:, role:, any group:…" value={q()} onInput={(e) => { setQ(e.currentTarget.value); setAt(-1); setErr(""); }} onKeyDown={key} />
        <button type="button" class="btn ghost icon-btn rx-x" aria-label="Stop adding a tag" onClick={() => props.onClose()}><Icon name="close" /></button>
      </span>
      <div class="rx-suggest" id={list} role="listbox" aria-label="Tags">
        <For each={options()}>{(o, i) => (
          <button type="button" role="option" id={`${list}-${i()}`} tabIndex={-1} aria-selected={i() === at()} class="rx-option" classList={{ on: i() === at() }} onMouseDown={(e) => e.preventDefault()} onClick={() => void choose(o)}>
            <span class="rx-option-tag"><Show when={o.pick} fallback={o.key}><TagText tag={o.key} /></Show></span><span class="muted small">{o.meta}</span>
          </button>
        )}</For>
      </div>
      <Show when={problem()} fallback={<Show when={saved()}><p class="muted small rx-saved">Saved as <code>{saved()}</code></p></Show>}><p class="error" role="alert">{problem()}</p></Show>
    </div>
  );
}
