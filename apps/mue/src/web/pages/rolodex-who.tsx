// Who a person is, as their page and the card in an email thread both show and edit it (ADR 0024): the state of one
// person, the line with their company and role, the summary and the tags. The company and role read as one line and are
// edited there; a second one stays a tag, so nothing is said twice and nothing is left out. A tag opens where it came from.
import { A } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, createUniqueId, For, on, Show } from "solid-js";
import { agoText, api, ApiError, changes, problemText } from "../api.ts";
import { COMPANY, lineOf, ROLE, SUMMARY_MAX, writtenTag, type Contact, type ContactGroup, type ContactTag, type KnownTag, type Proposal } from "../../domain/rolodex.ts";
import { Icon } from "../icons.tsx";
import { TagText } from "./docs-library.tsx";
import type { Save } from "./rolodex-notes.tsx";
import { Allowed, SourceMark, sourceName, TagBox } from "./rolodex-parts.tsx";

export type Colleague = Pick<Contact, "id" | "address" | "name" | "summary" | "tags">;
interface CompanyDoc { path: string; title: string; updated_at: string; author: string | null; tags: string[] }
interface Person {
  contact: Contact; groups: ContactGroup[]; can_edit: boolean; can_delete: boolean;
  mail: { id: string; title: string; channel_path: string }[]; team: Colleague[]; documents: CompanyDoc[];
  /** What waits for a yes, for who may say it. */
  proposals: Proposal[];
}
interface History { tag: string; label: string; history: { id: string; agent: boolean; source: string; by: string | null; proposed_by: string | null; at: string; evidence: string | null; thread: string | null; title: string | null; undone_by: string | null; undone_at: string | null }[] }
type Editing = "name" | "line" | "summary" | "tag" | null;

/** One person, by ID or address, and every change to them. Call it where they are shown: it reads them, and again when something changes. */
export function createPerson(ref: string) {
  const [res, { refetch, mutate }] = createResource(() => api<Person>("email.contacts.get", { id: ref }));
  // The last good value, as `kept` gives it, but also while a read is under way: the answer to a change (mutate) shows at
  // once. It is always this person's, since `ref` never changes.
  let last: Person | undefined;
  const data = () => {
    if (res.error === undefined && (res.state === "ready" || res.state === "refreshing")) last = res.latest;
    return last;
  };
  createEffect(on(changes, (c) => { if (c.n && (c.content || c.config || c.all || data()?.mail.some((t) => c.threads.includes(t.id)))) void refetch(); }, { defer: true }));
  const missing = () => failed(404);
  const failed = (status: number) => res.error instanceof ApiError && res.error.status === status;
  const c = () => data()?.contact;

  const [editing, setEditing] = createSignal<Editing>(null);
  const [open, setOpen] = createSignal<string | null>(null);
  /** The tag last taken off here, to put back: an agent's (`id`) is undone and redone. */
  const [removed, setRemoved] = createSignal<{ tag: string; id?: string; by?: string | null } | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [said, setSaid] = createSignal("");

  /** One change: shown at once from the answer, or its refusal in words. While one is saved, another is refused too. */
  const write = async (call: () => Promise<Contact | null>, message: string): Promise<string | void> => {
    if (busy()) return "The last change is still being saved. Try again in a moment.";
    setBusy(true);
    setErr("");
    setSaid("");
    try {
      const contact = await call();
      if (contact) mutate((d) => (d ? { ...d, contact } : d));
      // A read under way may be from before the change: a new one takes its place.
      if (!contact || res.loading) void refetch();
      setSaid(message);
    } catch (e) {
      const text = problemText(e);
      setErr(text);
      return text;
    } finally {
      setBusy(false);
    }
  };
  const edit = (fields: Record<string, string>, message: string) => write(() => api<Contact>("email.contacts.edit", { id: c()!.id }, fields), message);
  /** Open or close an editor, never while a change is saved: what was typed is kept until it is. */
  const edits = (what: Editing) => { if (busy()) return; setErr(""); setEditing(what); };
  const save = async (fields: Record<string, string>, message: string) => { if (!(await edit(fields, message))) setEditing(null); };
  const putOn = (typed: string) => write(() => api<{ contact: Contact }>("email.contacts.tag", { id: c()!.id }, { tag: typed }).then((r) => r.contact), `Added ${writtenTag(typed, data()?.groups ?? []) ?? typed}.`);
  /** From the tag box, which says itself why a tag was refused. */
  const addTag = async (typed: string) => {
    const wrong = await putOn(typed);
    setErr("");
    if (!wrong) setRemoved(null);
    return wrong;
  };
  /** From the notes, which say themselves what went wrong. */
  const saveNote: Save = async (call) => { const wrong = await write(call, ""); setErr(""); return wrong; };
  /** After an undo or a redo: the person as they are now, null when they are not known here any more. From this read's own answer: a live update's read may have taken its place, and the page still has them as they were. */
  const read = async () => (await refetch())?.contact ?? (missing() ? null : c() ?? null);
  const untag = async (t: ContactTag) => {
    if (await write(() => (t.agent ? api("email.contacts.undo", { id: t.id }, {}).then(read) : api<{ contact: Contact }>("email.contacts.untag", { id: c()!.id, tag: t.tag }).then((r) => r.contact)), "")) return;
    setOpen(null);
    setRemoved({ tag: t.tag, ...(t.agent ? { id: t.id, by: t.by } : {}) });
  };
  const putBack = async () => {
    const { tag, id } = removed()!;
    if (!(await (id ? write(() => api("email.contacts.redo", { id }).then(read), `${tag} is back.`) : putOn(tag)))) setRemoved(null);
  };

  const line = createMemo(() => (c() ? lineOf(c()!) : { role: null, company: null }));
  /** The tags the line does not already say. */
  const tags = () => (c()?.tags ?? []).filter((t) => t !== line().role && t !== line().company);
  return {
    res, data, c, refetch, read, missing, refused: () => failed(403), can_edit: () => !!data()?.can_edit, groups: () => data()?.groups ?? [],
    editing, setEditing, edits, open, setOpen, removed, busy, setBusy, err, setErr, said, setSaid, write, save, addTag, saveNote, untag, putBack, line, tags,
  };
}
export type PersonState = ReturnType<typeof createPerson>;

/** "IT lead at Hazel Lane School", and Edit beside it. `who` has loaded; so in the two below. */
export function RoleLine(props: { who: PersonState }) {
  const { c, editing, edits, line, open, setOpen } = props.who;
  /** Beside a value an agent wrote: the robot, which opens where it came from, as a tag's name does. */
  const Mark = (p: { t: ContactTag }) => <Show when={p.t.agent}> <button type="button" class="rx-line-mark" aria-expanded={open() === p.t.tag} aria-label={`${p.t.tag}, added by @${p.t.by}: where it came from`} title={`Added by @${p.t.by}`} onClick={() => setOpen(open() === p.t.tag ? null : p.t.tag)}><Icon name="bot" /></button></Show>;
  const opened = () => [line().role, line().company].find((t) => t?.agent && t.tag === open());
  return (
    <Show when={editing() === "line"} fallback={<>
      <p class="rx-role">
        <Show when={line().role}>{(r) => <>{r().label}<Mark t={r()} /></>}</Show>{line().role && line().company ? " at " : ""}
        <Show when={line().company}>{(x) => <><A href={`/rolodex?tag=${encodeURIComponent(x().tag)}`} title="Their people">{x().label}</A><Mark t={x()} /></>}</Show>
        <Show when={props.who.can_edit()}> <button type="button" class="link" classList={{ small: !!(line().role || line().company) }} onClick={() => edits("line")}>{line().role || line().company ? <>Edit<span class="sr-only"> company and role</span></> : c()!.tags.some((t) => t.tag.startsWith(`${COMPANY}:`)) ? "Edit company or role" : "Add company or role"}</button></Show>
      </p>
      <Show when={opened()}>{(t) => <Source id={c()!.id} tag={t()} can_edit={props.who.can_edit()} busy={props.who.busy()} onRemove={() => void props.who.untag(t())} />}</Show>
    </>}>
      <CompanyRole c={c()!} busy={props.who.busy()} onSave={(f) => (Object.keys(f).length ? void props.who.save(f, "Saved.") : props.who.setEditing(null))} onCancel={() => edits(null)} />
    </Show>
  );
}

/** The one-line summary, written where it stands. */
export function Summary(props: { who: PersonState }) {
  const { c, editing, edits, can_edit } = props.who;
  return (
    <Show when={editing() === "summary"} fallback={
      <Show when={c()!.summary || can_edit()}>
        <p class="rx-summary"><Show when={c()!.summary} fallback={<button type="button" class="link" onClick={() => edits("summary")}>Add a one-line summary</button>}>{(s) => <><span>{s().text}</span><Show when={can_edit()}> <button type="button" class="link small" onClick={() => edits("summary")}>Edit<span class="sr-only"> the summary</span></button></Show></>}</Show></p>
      </Show>
    }>
      <SummaryForm value={c()!.summary?.text ?? ""} busy={props.who.busy()} onSave={(summary) => void props.who.save({ summary }, summary ? "Summary saved." : "Summary cleared.")} onCancel={() => edits(null)} />
    </Show>
  );
}

/** The tags the line does not say: a tag's name opens where it came from, its cross takes it off, and Add tag opens the box. */
export function Tags(props: { who: PersonState }) {
  const { c, editing, edits, open, setOpen, busy, can_edit, tags, untag } = props.who;
  return (
    <div class="rx-tags">
      <div class="rx-chips" role="group" aria-label="Tags">
        <For each={tags()}>{(t) => (
          <span class="chip rx-tag" classList={{ on: open() === t.tag, "rx-agent": t.agent }}>
            <button type="button" class="rx-tag-name" aria-expanded={open() === t.tag} aria-label={`${t.tag}: where it came from`} onClick={() => setOpen(open() === t.tag ? null : t.tag)}><Show when={t.agent}><Icon name="bot" /></Show><TagText tag={t.tag} /><Show when={t.agent}><span class="rx-tag-source">{sourceName(t.source)}</span></Show></button>
            <Show when={can_edit()}><button type="button" class="chip-x" disabled={busy()} aria-label={t.agent ? `Undo ${t.tag}, added by @${t.by}` : `Remove ${t.tag}`} onClick={() => void untag(t)}><Icon name="close" /></button></Show>
          </span>
        )}</For>
        <Show when={can_edit() && editing() !== "tag"}><button type="button" class="chip add-tag rx-add" onClick={() => { setOpen(null); edits("tag"); }}><Icon name="plus" />Add tag</button></Show>
      </div>
      <Show when={editing() === "tag"}><TagBox has={c()!.tags.map((t) => t.tag)} groups={props.who.groups()} onPick={props.who.addTag} onClose={() => props.who.setEditing(null)} /></Show>
      <Show when={tags().find((t) => t.tag === open())}>{(t) => <Source id={c()!.id} tag={t()} can_edit={can_edit()} busy={busy()} onRemove={() => void untag(t())} />}</Show>
      <Show when={props.who.removed()}>{(t) => <p class="rx-undone small" role="status">{t().id ? `Undid @${t().by}'s tag ` : "Removed "}<code>{t().tag}</code>. {t().id ? `Nothing else changed, and @${t().by} won't add it again from the same evidence. ` : ""}<button type="button" class="link" disabled={busy()} onClick={() => void props.who.putBack()}>{t().id ? "Redo" : "Put it back"}</button></p>}</Show>
    </div>
  );
}
/** Where a tag came from: who put it on, when, from what, each time it was. */
function Source(props: { id: string; tag: ContactTag; can_edit: boolean; busy: boolean; onRemove: () => void }) {
  const [res] = createResource(() => ({ id: props.id, tag: props.tag.tag, at: props.tag.at }), ({ id, tag }) => api<History>("email.contacts.why", { id, tag }));
  return (
    <div class="rx-evidence small" role="group" aria-label={`Where ${props.tag.tag} came from`}>
      <Show when={!res.error} fallback={<p class="error" role="alert">{problemText(res.error)}</p>}>
        <For each={res()?.history} fallback={<p class="muted">Loading…</p>}>{(h) => (
          <p>
            <Show when={h.source !== "manual"}><SourceMark source={h.source} /></Show>{h.by ? `Added by @${h.by} · ${agoText(h.at)}` : "Kept from the old contact book, which did not record who wrote it."}{h.proposed_by ? ` · proposed by @${h.proposed_by}` : ""}
            <Show when={h.evidence}> · {h.evidence}</Show><Show when={h.thread}> <A href={`/t/${h.thread}`}>{h.title}</A></Show>
            <Show when={h.undone_at}><span class="muted"> · taken off by @{h.undone_by} {agoText(h.undone_at)}</span></Show>
          </p>
        )}</For>
      </Show>
      <Show when={props.tag.agent}><Allowed by={props.tag.by} /></Show>
      <div class="rx-evidence-acts"><Show when={props.can_edit}><button type="button" class="btn small" disabled={props.busy} onClick={() => props.onRemove()}>{props.tag.agent ? "Undo" : "Remove tag"}</button></Show><A href={`/rolodex?tag=${encodeURIComponent(props.tag.tag)}`}>Everyone with this tag</A></div>
    </div>
  );
}

interface Field { key: string; label: string; value: string; max: number; options?: string[] }
/** Short fields side by side; only what changed is saved. */
export function LineForm(props: { label: string; fields: Field[]; busy: boolean; onSave: (changed: Record<string, string>) => void; onCancel: () => void }) {
  // The fields as the form opened: a refetch behind it must not redraw an input someone types in, nor count as their change.
  const fields = props.fields.map((f) => ({ key: f.key, label: f.label, value: f.value, max: f.max, get options() { return f.options; } }));
  const list = createUniqueId();
  const [v, setV] = createSignal<Record<string, string>>(Object.fromEntries(fields.map((f) => [f.key, f.value])));
  return (
    <form class="rx-line-form" aria-label={props.label} onSubmit={(e) => { e.preventDefault(); props.onSave(Object.fromEntries(fields.filter((f) => v()[f.key]!.trim() !== f.value).map((f) => [f.key, v()[f.key]!.trim()]))); }}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); props.onCancel(); } }}>
      <div class="rx-add-grid">
        <For each={fields}>{(f, i) => (
          <label>{f.label}<input type="text" autocomplete="off" maxLength={f.max} list={f.options?.length ? `${list}-${f.key}` : undefined} readOnly={props.busy} value={v()[f.key]} ref={(el) => { if (!i()) queueMicrotask(() => el.focus()); }} onInput={(e) => setV({ ...v(), [f.key]: e.currentTarget.value })} />
            <Show when={f.options?.length}><datalist id={`${list}-${f.key}`}><For each={f.options}>{(o) => <option value={o} />}</For></datalist></Show></label>
        )}</For>
      </div>
      <div class="rx-form-foot"><button class="btn primary small" disabled={props.busy}>Save</button><button type="button" class="btn small" disabled={props.busy} onClick={() => props.onCancel()}>Cancel</button></div>
    </form>
  );
}

/** The company and role of the person's line, with the ones people and documents already have as suggestions. */
function CompanyRole(props: { c: Contact; busy: boolean; onSave: (changed: Record<string, string>) => void; onCancel: () => void }) {
  const [known] = createResource(() => api<{ tags: KnownTag[] }>("email.contacts.tags").then((r) => r.tags, () => []));
  const of = (group: string) => (known() ?? []).filter((t) => t.tag.startsWith(`${group}:`)).map((t) => t.label);
  const first = (group: string) => props.c.tags.find((t) => t.tag.startsWith(`${group}:`))?.label ?? "";
  return <LineForm label="Company and role" busy={props.busy} onSave={props.onSave} onCancel={props.onCancel} fields={[
    { key: COMPANY, label: "Company", value: first(COMPANY), max: 120, get options() { return of(COMPANY); } }, { key: ROLE, label: "Role", value: first(ROLE), max: 120, get options() { return of(ROLE); } },
  ]} />;
}

function SummaryForm(props: { value: string; busy: boolean; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = createSignal(props.value);
  const left = () => SUMMARY_MAX - text().length;
  return (
    <form class="rx-summary-form" onSubmit={(e) => { e.preventDefault(); if (left() >= 0) props.onSave(text().trim()); }}>
      <label>Summary, one line<textarea rows={1} readOnly={props.busy} aria-invalid={left() < 0} value={text()} ref={(el) => queueMicrotask(() => { el.focus(); el.setSelectionRange(el.value.length, el.value.length); })}
        onInput={(e) => { const v = e.currentTarget.value.replace(/\s*\n\s*/g, " "); setText(v); if (e.currentTarget.value !== v) e.currentTarget.value = v; }}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); e.currentTarget.form!.requestSubmit(); } else if (e.key === "Escape") { e.preventDefault(); props.onCancel(); } }} /></label>
      <div class="rx-form-foot"><button class="btn primary small" disabled={props.busy || left() < 0}>Save</button><button type="button" class="btn small" disabled={props.busy} onClick={() => props.onCancel()}>Cancel</button>
        <span class={`small rx-count ${left() < 0 ? "error" : "muted"}`} role="status">{left() < 0 ? `${-left()} over ${SUMMARY_MAX}` : left() <= 60 ? `${left()} left` : ""}</span></div>
    </form>
  );
}
