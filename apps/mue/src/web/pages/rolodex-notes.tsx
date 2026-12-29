// The team's notes about a person (ADR 0024): the box that writes one, and each note with who wrote it, who can read it,
// and where it came from. What is typed is kept until it is saved, with the thread it will be linked to, so a note meant
// for one channel is never saved for everyone. The person's page lists them all; the card in an email thread (`here`) the
// last three, and what is written there is linked to that thread.
import { A } from "@solidjs/router";
import { createMemo, createResource, createSignal, createUniqueId, For, Show } from "solid-js";
import { agoText, api, draft, problemText } from "../api.ts";
import { nameOf, NOTE_MAX, noteLine, type Contact, type ContactNote } from "../../domain/rolodex.ts";
import { Icon } from "../icons.tsx";
import { markdown } from "../markdown.ts";
import { protectDraft } from "../unsaved.ts";
import { Avatar } from "./common.tsx";
import { Allowed, SourceMark } from "./rolodex-parts.tsx";

interface Changed { contact: Contact | null; note: ContactNote }
interface Origin extends ContactNote { undone_by: string | null; undone_at: string | null }
/** Makes one change and shows the person it answers with (null: no longer known here), or says what went wrong. */
export type Save = (call: () => Promise<Contact | null>) => Promise<string | void>;

const focus = (el: HTMLElement) => queueMicrotask(() => el.focus());

/**
 * The box that writes a note: its text and linked thread are one stored value, so neither is ever kept without the other.
 * A thread's card has a box of its own for each person, always linked to that thread (`here`).
 */
function noteBox(id: string, here = "") {
  const [stored, store] = draft(`rolodex-note:${id}`);
  const [saving, setSaving] = createSignal(false);
  const [wrong, setWrong] = createSignal("");
  const value = (): { text: string; thread: string } => (stored() ? JSON.parse(stored()) : { text: "", thread: here });
  const write = (v: { text: string; thread: string }) => store(v.text || v.thread !== here ? JSON.stringify(v) : "");
  return { value, write, saving, setSaving, wrong, setWrong };
}
/** Boxes whose note is being saved: someone who leaves and comes back before the answer gets the same one. */
const unanswered = new Map<string, ReturnType<typeof noteBox>>();

const FEW = 3;

export function Notes(props: { c: Contact; threads: readonly { id: string; title: string; channel_path: string }[]; here?: string; can_edit: boolean; can_delete: boolean; busy: boolean; save: Save; /** The person read again, after an agent's note was undone or redone. */ read: () => Promise<Contact | null> }) {
  const id = props.c.id, here = props.here, boxId = here ? `${id}:${here}` : id, heading = createUniqueId();
  const box = unanswered.get(boxId) ?? noteBox(boxId, here);
  const text = () => box.value().text, link = () => box.value().thread;
  const locked = () => props.busy || box.saving();
  const [writing, setWriting] = createSignal(false);
  const [edit, setEdit] = createSignal<{ id: string; was: string; text: string } | null>(null);
  const [open, setOpen] = createSignal<string | null>(null);
  const [removed, setRemoved] = createSignal<{ id: string; line: string; by?: string | null } | null>(null);
  const [said, setSaid] = createSignal("");
  const [err, setErr] = createSignal<{ at: string; text: string } | null>(null);
  // Focus returns to the button that opens the box only after someone closed it, not when the page opens.
  let closed = false;
  protectDraft(() => !!edit() && edit()!.text !== edit()!.was, (to, from) => to.pathname !== from.pathname);

  const run = async (at: string, call: () => Promise<{ contact: Contact | null }>): Promise<boolean> => {
    setErr(null);
    setSaid("");
    const wrong = await props.save(() => call().then((r) => r.contact));
    if (wrong) setErr({ at, text: wrong });
    return !wrong;
  };
  const close = () => { if (locked()) return; closed = true; box.setWrong(""); setWriting(false); };
  const add = async () => {
    const known = props.c.person;
    setErr(null);
    setSaid("");
    box.setWrong("");
    box.setSaving(true);
    unanswered.set(boxId, box);
    const wrong = await props.save(() => api<Changed>("email.contacts.notes.add", { id }, { body: text(), ...(link() ? { thread: link() } : {}) }).then((r) => r.contact));
    unanswered.delete(boxId);
    if (wrong) box.setWrong(wrong);
    else box.write({ text: "", thread: here ?? "" });
    box.setSaving(false);
    if (wrong) return;
    closed = true;
    setWriting(false);
    setRemoved(null);
    setSaid(`Note added.${known ? "" : ` ${nameOf(props.c)} is now under People.`}`);
  };
  const saveEdit = async () => { const e = edit()!; if (await run(e.id, () => api<Changed>("email.contacts.notes.edit", { id: e.id }, { body: e.text }))) setEdit(null); };
  const reread = async () => ({ contact: await props.read() });
  const remove = async (n: ContactNote) => {
    if (!(await run(n.id, () => (n.agent ? api("email.contacts.undo", { id: n.id }, {}).then(reread) : api<Changed>("email.contacts.notes.remove", { id: n.id }))))) return;
    setOpen(null);
    setRemoved({ id: n.id, line: noteLine(n.body, [], 48), ...(n.agent ? { by: n.by } : {}) });
  };
  const putBack = async () => { if (await run("removed", () => (removed()!.by ? api("email.contacts.redo", { id: removed()!.id }).then(reread) : api<Changed>("email.contacts.notes.restore", { id: removed()!.id })))) { setRemoved(null); setSaid("Note put back."); } };

  /** The notes on screen: in a thread's card the last three, and one being edited however old it got. */
  const listed = () => props.c.notes.filter((n, i) => !here || i < FEW || n.id === edit()?.id);
  const start = () => { setSaid(""); setWriting(true); };
  const linked = () => props.threads.find((t) => t.id === link());
  const Wrong = (p: { at: string }) => <Show when={err()?.at === p.at}><p class="error" role="alert">{err()!.text}</p></Show>;
  return (
    <section class="rx-section" aria-labelledby={heading}>
      <div class="rx-section-head"><h2 class="section-heading" id={heading}>Notes <Show when={props.c.notes.length}>{(n) => <span class="rx-n">{n()}</span>}</Show></h2>
        <Show when={here && props.can_edit && !writing()}><button type="button" class="link small" ref={(el) => { if (closed) focus(el); }} onClick={start}>{text().trim() ? "Finish your note" : "Add note"}</button></Show></div>
      <Show when={props.can_edit}>
        <Show when={writing()} fallback={<Show when={!here}><button type="button" class="rx-note-start" ref={(el) => { if (closed) focus(el); }} onClick={start}><Icon name="plus" />{text().trim() ? "Finish your note" : `Add a note about ${nameOf(props.c)}`}</button></Show>}>
          <form class="rx-note-form" onSubmit={(e) => { e.preventDefault(); if (text().trim() && !locked()) void add(); }} onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); close(); } }}>
            <label>Note about {nameOf(props.c)}<textarea rows="3" maxLength={NOTE_MAX} placeholder="What should the team know?" readOnly={locked()} value={text()} ref={focus} onInput={(e) => box.write({ text: e.currentTarget.value, thread: link() })} /></label>
            <Show when={!here && (props.threads.length || link())}>
              <label class="rx-link">Linked thread<select disabled={locked()} onChange={(e) => box.write({ text: text(), thread: e.currentTarget.value })}>
                <option value="" selected={!link()}>None</option>
                <Show when={link() && !linked()}><option value={link()} selected>A thread that is no longer listed here</option></Show>
                <For each={props.threads}>{(t) => <option value={t.id} selected={t.id === link()}>{t.title}</option>}</For>
              </select></label>
            </Show>
            <p class="small muted rx-readers">{linked() ? `Readable by everyone who can read #${linked()!.channel_path}` : link() ? "Readable by everyone who can read that thread" : "Readable by everyone who can use Rolodex"}</p>
            <Show when={box.wrong()}><p class="error" role="alert">{box.wrong()}</p></Show>
            <div class="rx-form-foot"><button class="btn primary small" disabled={locked() || !text().trim()}>Add note</button><button type="button" class="btn small" disabled={locked()} onClick={close}>Close</button></div>
          </form>
        </Show>
      </Show>
      <Show when={said()}><p class="rx-undone small" role="status">{said()}</p></Show>
      <Show when={removed()}>{(r) => <p class="rx-undone small" role="status">{r().by ? `Undid @${r().by}'s note “${r().line}”. Nothing else changed, and @${r().by} won't add it again from the same evidence.` : `Removed the note “${r().line}”.`} <button type="button" class="link" disabled={props.busy} ref={focus} onClick={() => void putBack()}>{r().by ? "Redo" : "Put it back"}</button></p>}</Show>
      <Wrong at="removed" />
      <Show when={props.c.notes.length} fallback={<Show when={here ? !writing() : !props.can_edit}><p class="muted small rx-none">{here ? "No notes yet." : "No notes here yet."}</p></Show>}>
        <ul class="rx-notes"><For each={listed().map((n) => n.id)}>{(nid) => {
          // By ID, so a refetch does not redraw a note someone is editing.
          const n = createMemo<ContactNote>((last) => props.c.notes.find((x) => x.id === nid) ?? last!);
          const mayDelete = () => props.can_edit && (n().agent || n().mine || props.can_delete);
          return (
            <li class="rx-note" classList={{ "rx-agent": n().agent }}>
              <Show when={edit()?.id === nid} fallback={<>
                <div class="rx-note-head small">
                  <Show when={n().by} fallback={<span class="strong">From the old contact book</span>}>{(by) => <><Avatar m={{ handle: by(), kind: n().agent ? "agent" : "human" }} small /><span class="strong">@{by()}</span></>}</Show>
                  <span class="muted">{agoText(String(n().at))}{n().edited_at ? " · edited" : ""}</span>
                  <button type="button" class="rx-source-b" aria-expanded={open() === nid} aria-label={`${open() === nid ? "Hide" : "Show"} where this note came from`} onClick={() => setOpen(open() === nid ? null : nid)}><Show when={n().proposed_by} fallback={<SourceMark source={n().source} />}>{(p) => <><Icon name="person" />Proposed by @{p()}</>}</Show></button>
                </div>
                {/* An old note was plain text: its line breaks are kept, and nothing in it is read as Markdown. */}
                <Show when={n().by} fallback={<p class="mail-text rx-note-body">{n().body}</p>}><div class="md rx-note-body" innerHTML={markdown(n().body)} /></Show>
                <div class="rx-note-foot small">
                  <Show when={n().thread}>{(t) => <>
                    <Show when={t().id !== here} fallback={<span class="muted">From this thread</span>}><A href={`/t/${t().id}`}>{t().title}</A></Show>
                    <span class="rx-cue muted" title={`Only people who can read #${t().channel_path} see this note`}><Icon name={t().closed ? "lock" : "hash"} /><span>{t().closed ? `Only people in #${t().channel_path}` : t().channel_path}</span></span>
                  </>}</Show>
                  <Show when={props.can_edit && n().mine}><button type="button" class="link" disabled={props.busy || !!edit()} onClick={() => { setErr(null); setEdit({ id: nid, was: n().body, text: n().body }); }}>Edit<span class="sr-only"> this note</span></button></Show>
                  <Show when={mayDelete()}><button type="button" class="link" disabled={props.busy} onClick={() => void remove(n())}>{n().agent ? "Undo" : "Delete"}<span class="sr-only"> this note</span></button></Show>
                </div>
              </>}>
                <form class="rx-note-form" onSubmit={(e) => { e.preventDefault(); if (edit()!.text.trim()) void saveEdit(); }} onKeyDown={(e) => { if (e.key === "Escape" && edit()!.text === edit()!.was) { e.preventDefault(); setEdit(null); } }}>
                  <label>Edit note<textarea rows="4" maxLength={NOTE_MAX} readOnly={props.busy} value={edit()!.text} ref={focus} onInput={(e) => setEdit({ ...edit()!, text: e.currentTarget.value })} /></label>
                  <div class="rx-form-foot"><button class="btn primary small" disabled={props.busy || !edit()!.text.trim()}>Save</button><button type="button" class="btn small" disabled={props.busy} onClick={() => { setErr(null); setEdit(null); }}>Cancel</button></div>
                </form>
              </Show>
              <Wrong at={nid} />
              <Show when={open() === nid && edit()?.id !== nid}><From n={n()} busy={props.busy} onRemove={mayDelete() ? () => void remove(n()) : undefined} /></Show>
            </li>
          );
        }}</For></ul>
        <Show when={props.c.notes.length > listed().length}><A class="small" href={`/rolodex/${id}`}>All {props.c.notes.length} notes</A></Show>
      </Show>
    </section>
  );
}

/** Where a note came from: who wrote it and when, and the thread it was written about. */
function From(props: { n: ContactNote; busy: boolean; onRemove: (() => void) | undefined }) {
  const [res] = createResource(() => ({ id: props.n.id, at: props.n.edited_at }), ({ id }) => api<Origin>("email.contacts.notes.why", { id }));
  return (
    <div class="rx-evidence small" role="group" aria-label="Where this note came from">
      <Show when={!res.error} fallback={<p class="error" role="alert">{problemText(res.error)}</p>}>
        <Show when={res()} fallback={<p class="muted">Loading…</p>}>{(n) => (
          <p>
            {n().by ? `Written by @${n().by} · ${agoText(String(n().at))}` : "Kept from the old contact book, which did not record who wrote it."}{n().proposed_by ? ` · proposed by @${n().proposed_by}` : ""}
            <Show when={n().edited_at}> · edited {agoText(String(n().edited_at))}</Show>
            <Show when={n().evidence}> · {n().evidence}</Show>
            <Show when={n().thread}>{(t) => <> · {n().agent ? "read in" : "linked to"} <A href={`/t/${t().id}`}>{t().title}</A></>}</Show>
          </p>
        )}</Show>
      </Show>
      <Show when={props.n.agent}><Allowed by={props.n.by} /></Show>
      <Show when={props.onRemove}>{(rm) => <div class="rx-evidence-acts"><button type="button" class="btn small" disabled={props.busy} onClick={() => rm()()}>{props.n.agent ? "Undo" : "Delete note"}</button></div>}</Show>
    </div>
  );
}
