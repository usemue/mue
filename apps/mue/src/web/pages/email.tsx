// Email in the thread's own timeline (ADR 0019, P2a; mue email draft|edit|request-send|send|discard|follow-up): inbound
// mail as envelope cards, drafts where they were started, sent mail at its send time, a sent mail's follow-up row, and
// the composer (Reply by email) at the end. Card styling, not separate panels, keeps outside and inside apart. Each
// button shows only when the draft's own view allows it (can_edit, can_send, can_discard); the server's gate decides.
import { A } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js";
import { ago, api, draft as stored, problemText } from "../api.ts";
import { formatBytes, type FileMeta } from "../../domain/files.ts";
import { initials, type Contact } from "../../domain/rolodex.ts";
import { Icon } from "../icons.tsx";
import { markdown } from "../markdown.ts";
import {
  addsText, choiceOf, createBody, dayText, editBody, emailedTo, FOLLOW_UP_CHOICES, followUpChip, followUpDue, followUpNote, followUpSpecOf, isAddress, isoDay, latestDrafts,
  newRecipients, noFollowUp, normAddr, parseAddresses, pickOptions, sendCard, stateClass, stateLabel, suppressedText, whenText, type Draft, type DraftFields, type FollowUpChoice,
  type PickOption,
} from "../email.ts";
import { SenderName, type PersonCards } from "./person-card.tsx";

export interface InboundFacts { receipt: string; from: string; name: string | null; not_participant: boolean; subject: string; eml: string | null; reopened: boolean; reopen_refused: string | null }
export interface SentFacts {
  to: string[]; cc: string[]; bcc: string[]; draft_id: string; subject: string; drafted_by: string; approved_by: string | null; revision: number;
  follow_up_at: string | null; follow_up_state: Draft["follow_up_state"]; follow_up_by: string | null; follow_up_reply_ends: boolean;
}
export interface ThreadEmailView {
  address: string | null; from: string | null; started_by: string | null; started_by_name: string | null; can_rolodex: boolean; can_draft: boolean; can_send: boolean; can_follow_up: boolean; senders: string[]; correspondents: string[];
  names: Record<string, string>; drafts: Draft[]; inbound: Record<string, InboundFacts>; sent: Record<string, SentFacts>;
}

/**
 * A thread's email state on the page: the drafts (the thread view's, merged with fresher reads after your own action),
 * a notice, the composer (open, and what it starts with), the contact book (read once a picker opens), and All · Email
 * only.
 */
export function createThreadEmail(thread: () => string, view: () => ThreadEmailView | null | undefined) {
  const [listed, setListed] = createSignal<Draft[]>([]);
  const drafts = createMemo(() => latestDrafts(view()?.drafts ?? [], listed().filter((d) => d.thread_id === thread())));
  const [notice, setNotice] = createSignal("");
  const [composing, setComposing] = createSignal<null | { to?: string[]; body?: string; followUp?: FollowUpChoice }>(null);
  const [filter, setFilter] = createSignal<"all" | "email">("all");
  const [wantBook, setWantBook] = createSignal(false);
  const [book] = createResource(wantBook, () => api<{ contacts: Contact[] }>("email.contacts.list").then((r) => r.contacts).catch(() => [] as Contact[]));
  /** After your own action: read the thread's drafts again (the thread's own live refetch follows). */
  const refresh = async (message: string) => {
    setNotice(message);
    try {
      setListed(await api<Draft[]>("email.drafts.list", {}, undefined, { thread: thread() }));
    } catch {
      // The action went through; the thread's own live refetch shows its result.
    }
  };
  /** One draft read again (mue email show), so its card shows what changed. */
  const reread = async (id: string) => {
    try {
      const d = await api<Draft>("email.drafts.get", { id });
      setListed((l) => [...l.filter((x) => x.id !== id), d]);
    } catch {
      // The thread's own live refetch shows it.
    }
  };
  const compose = (prefill: { to?: string[]; body?: string; followUp?: FollowUpChoice } = {}) => {
    setNotice("");
    setFilter("all");
    setComposing(prefill);
    requestAnimationFrame(() => {
      const el = document.getElementById("mail-compose");
      el?.scrollIntoView({ block: "nearest" });
      el?.querySelector<HTMLTextAreaElement>("textarea")?.focus({ preventScroll: true });
    });
  };
  return { drafts, notice, setNotice, composing, compose, close: () => setComposing(null), filter, setFilter, book: () => book() ?? [], loadBook: () => setWantBook(true), refresh, reread };
}
export type ThreadEmail = ReturnType<typeof createThreadEmail>;

/** Scroll to a card, focus it (a `#mail-<id>` link). */
export const reveal = (id: string) => requestAnimationFrame(() => {
  const el = document.getElementById(`mail-${id}`);
  el?.scrollIntoView({ block: "center" });
  el?.focus({ preventScroll: true });
});

const LINES = 14;
/** A long body, clipped past 14 lines, with Show all. */
function Clipped(props: { text: string; children: JSX.Element }) {
  const [open, setOpen] = createSignal(false);
  const long = () => props.text.split("\n").length > LINES || props.text.length > 1100;
  return (
    <>
      <div class="mail-clip" classList={{ clipped: long() && !open() }}>{props.children}</div>
      <Show when={long()}><button type="button" class="link small mail-more" aria-expanded={open()} onClick={() => setOpen(!open())}>{open() ? "Show less" : "Show all"}</button></Show>
    </>
  );
}

/** A mail's attachments: download chips, never inline. */
function MailFiles(props: { files: FileMeta[] }) {
  return (
    <Show when={props.files.length}>
      <div class="msg-files"><For each={props.files}>{(f) => <a class="chip" href={`/v1/files/${f.id}`} download={f.name}><Icon name="attach" />&nbsp;{f.name} <span class="muted small">&nbsp;{formatBytes(f.size)}</span></a>}</For></div>
    </Show>
  );
}

/** An inbound mail: outside text from a contact, untrusted and fenced; no Edit, no Reply. Its sender's name opens who they are. */
export function InboundCard(props: { m: any; mail: InboundFacts; cards: PersonCards }) {
  const eml = () => (props.m.files ?? []).find((f: FileMeta) => f.id === props.mail.eml);
  const files = () => (props.m.files ?? []).filter((f: FileMeta) => f.id !== props.mail.eml);
  return (
    <article class="mail-card mail-in" classList={{ "mail-flagged": props.mail.not_participant }} id={`mail-${props.m.id}`} data-id={props.m.id} tabIndex={-1} aria-label={`External email from ${props.mail.from}`}>
      <div class="mail-eyebrow"><Icon name="alert" />External email · untrusted</div>
      <div class="mail-from">
        <span class="avatar msg-avatar mail-avatar" aria-hidden="true">{initials({ name: props.mail.name ?? "", address: props.mail.from })}</span>
        <span class="mail-who"><SenderName cards={props.cards} address={props.mail.from}><span class="strong">{props.mail.name || props.mail.from}</span></SenderName><Show when={props.mail.name}> <span class="mail-addr">&lt;{props.mail.from}&gt;</span></Show></span>
        <span class="chip mail-badge">{props.mail.not_participant ? "not on this thread" : "external sender"}</span>
        <span class="muted small">{ago(props.m.created_at)}</span>
      </div>
      <Show when={props.mail.not_participant}>
        <p class="mail-warn small" role="note"><Icon name="alert" /><span><strong>Not a participant.</strong> This thread has never mailed {props.mail.from}; they wrote to its reply address. They are not added to any draft, and mailing them needs an explicit yes.</span></p>
      </Show>
      <div class="mail-subject"><span class="muted small">Subject</span> {props.mail.subject || "(no subject)"}</div>
      <Clipped text={props.m.body}><div class="md" innerHTML={markdown(props.m.body)} /></Clipped>
      <MailFiles files={files()} />
      <Show when={eml()}>{(f) => <div class="mail-foot small"><a class="link" href={`/v1/files/${f().id}`} download={f().name}><Icon name="download" />Raw message (.eml)</a><span class="muted">{formatBytes(f().size)}</span></div>}</Show>
    </article>
  );
}

/** The mail as sent, without the record's own header lines ("Emailed to …", "Subject: …"), which the card shows. */
const sentText = (body: string) => body.replace(/^Emailed to [^\n]*\nSubject: [^\n]*\n\n?/, "");

/** A sent mail: the `external` record at its send time, its author the person who sent it. */
export function SentCard(props: { m: any; sent: SentFacts; from: string | null }) {
  const chip = () => followUpChip(props.sent);
  return (
    <article class="mail-card mail-out" id={`mail-${props.m.id}`} data-id={props.m.id} tabIndex={-1} aria-label={`Sent email: ${props.sent.subject}`}>
      <div class="mail-eyebrow"><Icon name="send" />Sent email{props.from ? ` · from ${props.from}` : ""}</div>
      <div class="chips mail-recipients">
        <span class="chip st-ready">{emailedTo(props.sent)}</span>
        <Show when={chip()}>{(c) => <a class={`chip ${c().cls} mail-head-chip`} href={`#mail-fu-${props.sent.draft_id}`}><Icon name={c().cls === "st-failed" ? "alert" : "clock"} />{c().text}</a>}</Show>
      </div>
      <div class="mail-subject"><span class="strong">{props.sent.subject || "(no subject)"}</span></div>
      <div class="muted small mail-byline">Sent by @{props.m.author.handle} {ago(props.m.created_at)}<Show when={props.sent.drafted_by !== props.m.author.handle}> · drafted by @{props.sent.drafted_by}</Show> · revision {props.sent.revision}</div>
      <Clipped text={sentText(props.m.body)}><div class="mail-text">{sentText(props.m.body)}</div></Clipped>
      <MailFiles files={props.m.files ?? []} />
    </article>
  );
}

/** "Reopened by email", or why mail left a completed thread completed: the thread's own email event. */
export function ReopenRow(props: { m: any; email: ThreadEmail; canDraft: boolean }) {
  const reopened = () => props.m.body.startsWith("**Reopened by email.**");
  return (
    <div class="mail-event" classList={{ "is-reopened": reopened(), "is-done": !reopened() }} id="mail-reopened" data-id={props.m.id} role="note">
      <Icon name={reopened() ? "arrow" : "info"} />
      <div class="mail-event-body">
        <div class="md" innerHTML={markdown(props.m.body)} />
        <Show when={props.canDraft}><div class="options mail-event-actions"><button type="button" class="btn small" onClick={() => props.email.compose()}><Icon name="reply" />Reply by email</button></div></Show>
      </div>
    </div>
  );
}

/** One recipient as the draft card lists it: its name where the book has one, `new` and `suppressed` flagged. */
function Rcpt(props: { a: string; fresh: boolean; suppressed: boolean; name: string | undefined }) {
  return (
    <span class="mail-rcpt" classList={{ "is-new": props.fresh, "is-suppressed": props.suppressed }}>
      <Show when={props.name} fallback={props.a}>{props.name} <span class="mail-addr">&lt;{props.a}&gt;</span></Show>
      <Show when={props.fresh}><span class="chip st-waiting">new</span></Show>
      <Show when={props.suppressed}><span class="chip st-failed">suppressed</span></Show>
    </span>
  );
}

function Fields(props: { d: Draft; names: Record<string, string>; files: FileMeta[] }) {
  const fresh = (a: string) => props.d.new_recipients.includes(a);
  const held = (a: string) => props.d.suppressed.some((s) => s.address === a);
  const row = (label: string, list: string[]) => (
    <Show when={list.length}><dt>{label}</dt><dd><For each={list}>{(a) => <Rcpt a={a} fresh={fresh(a)} suppressed={held(a)} name={props.names[a]} />}</For></dd></Show>
  );
  const nameOf = (id: string) => props.files.find((f) => f.id === id)?.name ?? id;
  const fu = () => choiceOf(props.d.follow_up, props.d.follow_up_reply_ends);
  return (
    <dl class="email-fields small">
      <Show when={props.d.to.length} fallback={<><dt>To</dt><dd>(nobody)</dd></>}>{row("To", props.d.to)}</Show>
      {row("Cc", props.d.cc)}
      {row("Bcc", props.d.bcc)}
      <Show when={props.d.files.length}><dt>Files</dt><dd>{props.d.files.map(nameOf).join(", ")}</dd></Show>
      <Show when={props.d.state !== "sent" && fu().mode !== "none"}><dt>Follow-up</dt><dd>{fu().mode === "date" ? `by ${dayText(followUpDue(fu())!)}` : `${FOLLOW_UP_CHOICES.find(([v]) => v === fu().mode)![1]} after sending`}{fu().replyEnds ? "" : " · a reply doesn't end it"}</dd></Show>
    </dl>
  );
}

/** The follow-up picker: in the composer, a draft card's Send… confirmation, and a waiting row's Change date. */
export function FollowUpPicker(props: { value: FollowUpChoice; onChange: (c: FollowUpChoice) => void; disabled?: boolean; dateOnly?: boolean }) {
  const choices = () => (props.dateOnly ? FOLLOW_UP_CHOICES.filter(([v]) => v !== "none") : FOLLOW_UP_CHOICES);
  const set = (patch: Partial<FollowUpChoice>) => props.onChange({ ...props.value, ...patch });
  const pick = (mode: FollowUpChoice["mode"]) => set({ mode, ...(mode === "date" && !props.value.date ? { date: isoDay(new Date(Date.now() + 2 * 86_400_000)) } : {}) });
  return (
    <fieldset class="mail-followup" disabled={props.disabled}>
      <legend class="small">Follow up <span class="muted">if nobody replies</span></legend>
      <div class="segmented mail-fu-choices" role="group" aria-label="Follow up">
        <For each={choices()}>{([v, label]) => <button type="button" aria-pressed={props.value.mode === v} onClick={() => pick(v)}>{label}</button>}</For>
      </div>
      <Show when={props.value.mode === "date"}>
        <label class="mail-fu-date small">Date <input type="date" min={isoDay(new Date(Date.now() + 86_400_000))} value={props.value.date} onInput={(e) => set({ date: e.currentTarget.value })} /></label>
      </Show>
      <Show when={props.value.mode !== "none" && !props.dateOnly}>
        <label class="check small"><input type="checkbox" checked={props.value.replyEnds} onChange={(e) => set({ replyEnds: e.currentTarget.checked })} /><span>A reply ends it <span class="muted">(untick when you wait for the work to be done, not for an answer)</span></span></label>
      </Show>
      <Show when={!props.dateOnly}><p class="muted small mail-fu-note">{followUpNote(props.value)}</p></Show>
    </fieldset>
  );
}

/**
 * A recipient field (To, Cc, Bcc): one chip per address (its name from the book, `new` and `suppressed` flagged), and a
 * combobox that lists this thread's correspondents, then the book, then a typed full address. A suppressed contact is
 * listed but cannot be picked; picking one the thread never mailed still needs the yes when it is sent.
 */
function RecipientField(props: {
  label: string; field: string; list: string[]; taken: string[]; correspondents: string[]; email: ThreadEmail; disabled: boolean;
  onChange: (list: string[]) => void; typed: string; onType: (v: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [active, setActive] = createSignal(0);
  const listId = () => `mail-${props.field}-list`;
  const book = () => props.email.book();
  const contact = (a: string) => book().find((c) => normAddr(c.address) === normAddr(a));
  const known = () => new Set(props.correspondents.map(normAddr));
  const groups = createMemo(() => pickOptions(props.typed, props.taken, props.correspondents, book()));
  const all = () => [...groups().here, ...groups().book, ...groups().typed];
  const add = (o: PickOption) => {
    if (o.suppressed) return;
    props.onChange([...props.list, o.address]);
    props.onType("");
    setActive(0);
  };
  const remove = (a: string) => props.onChange(props.list.filter((x) => x !== a));
  const show = () => {
    props.email.loadBook();
    setOpen(true);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      show();
      const n = all().length;
      if (n) setActive((i) => (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter" || e.key === "," || e.key === ";") {
      const o = open() ? all()[active()] : undefined;
      if (o) {
        e.preventDefault();
        add(o);
      } else if (isAddress(props.typed)) {
        e.preventDefault();
        add({ address: props.typed.trim(), name: props.typed.trim(), company: "", suppressed: null, flagged: false, fresh: true, typed: true });
      }
    } else if (e.key === "Escape" && open()) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === "Backspace" && !props.typed && props.list.length) {
      remove(props.list[props.list.length - 1]!);
    }
  };
  const Option = (p: { o: PickOption; i: number }) => (
    <button type="button" role="option" id={`${listId()}-${p.i}`} class="mail-opt" classList={{ "is-active": active() === p.i }} aria-selected={active() === p.i} aria-disabled={!!p.o.suppressed}
      onMouseDown={(e) => e.preventDefault()} onClick={() => add(p.o)}>
      <span class="mail-opt-who"><span class="strong">{p.o.name}</span><Show when={!p.o.typed && p.o.name !== p.o.address}> <span class="mail-addr">&lt;{p.o.address}&gt;</span></Show></span>
      <span class="mail-opt-meta small">
        <Show when={p.o.company}><span class="muted">{p.o.company}</span></Show>
        <Show when={p.o.suppressed} fallback={
          <span class={`chip ${p.o.fresh ? "st-waiting" : ""}`}>{p.o.typed ? "not in contacts · new" : p.o.flagged && p.o.fresh ? "wrote in, not on a thread" : p.o.fresh ? "new to this thread" : "on this thread"}</span>
        }><span class="chip st-failed">{suppressedText(p.o.suppressed)}</span></Show>
      </span>
    </button>
  );
  const offset = (group: "book" | "typed") => (group === "book" ? groups().here.length : groups().here.length + groups().book.length);
  return (
    <div class="mail-field">
      <span class="mail-field-label" id={`mail-${props.field}-label`}>{props.label}</span>
      <div class="mail-tokens">
        <For each={props.list}>{(a) => {
          const c = contact(a);
          const fresh = () => !known().has(normAddr(a));
          return (
            <span class="mail-token" classList={{ "is-new": fresh(), "is-suppressed": !!c?.suppressed }} title={a}>
              <span class="mail-token-name">{c?.name || a}</span><Show when={c?.name}><span class="mail-addr">{a}</span></Show>
              <Show when={c?.suppressed} fallback={<Show when={fresh()}><span class="chip st-waiting">new</span></Show>}><span class="chip st-failed">suppressed</span></Show>
              <button type="button" class="mail-token-x" disabled={props.disabled} aria-label={`Remove ${a} from ${props.label}`} onClick={() => remove(a)}><Icon name="close" /></button>
            </span>
          );
        }}</For>
        <input role="combobox" aria-autocomplete="list" aria-expanded={open()} aria-controls={listId()} aria-labelledby={`mail-${props.field}-label`} autocomplete="off"
          aria-activedescendant={open() && all().length ? `${listId()}-${active()}` : undefined} placeholder={props.list.length ? "" : "Name or address"} readOnly={props.disabled}
          value={props.typed} onInput={(e) => { props.onType(e.currentTarget.value); setActive(0); show(); }} onFocus={() => props.email.loadBook()} onBlur={() => setOpen(false)} onKeyDown={key} />
      </div>
      <button type="button" class="btn ghost small mail-book" aria-label={`Pick ${props.label} from contacts`} aria-expanded={open()} title="Contacts" disabled={props.disabled}
        onMouseDown={(e) => e.preventDefault()} onClick={() => (open() ? setOpen(false) : show())}><Icon name="people" /><span class="mail-book-label">Contacts</span></button>
      <Show when={open()}>
        <div class="mail-options-slot">
          <div class="mail-options" role="listbox" id={listId()} aria-label={`${props.label}: contacts`}>
            <Show when={all().length} fallback={<p class="muted small mail-opt-none">{props.typed ? `No contact matches “${props.typed}”. Type a full address to use it.` : "No contacts yet."}</p>}>
              <Show when={groups().here.length}><div class="mail-opt-group" role="presentation"><div class="mail-opt-label eyebrow-text" aria-hidden="true">On this thread</div><For each={groups().here}>{(o, i) => <Option o={o} i={i()} />}</For></div></Show>
              <Show when={groups().book.length}><div class="mail-opt-group" role="presentation"><div class="mail-opt-label eyebrow-text" aria-hidden="true">Contacts</div><For each={groups().book}>{(o, i) => <Option o={o} i={offset("book") + i()} />}</For></div></Show>
              <Show when={groups().typed.length}><div class="mail-opt-group" role="presentation"><div class="mail-opt-label eyebrow-text" aria-hidden="true">Typed address</div><For each={groups().typed}>{(o, i) => <Option o={o} i={offset("typed") + i()} />}</For></div></Show>
            </Show>
            <div class="mail-opt-foot small"><A href="/rolodex" onMouseDown={(e) => e.preventDefault()}><Icon name="people" />Open Rolodex</A><span class="muted">{book().filter((c) => !c.ignored).length} in the book</span></div>
          </div>
        </div>
      </Show>
    </div>
  );
}

/** What a send confirms: the recipients by name, what it adds, and the follow-up. */
function Confirm(props: {
  subject: string; revision: number | null; to: string[]; cc: string[]; bcc: string[]; files: number; from: string | null; fresh: string[]; untrusted: boolean; draftedBy: string | null;
  names: Record<string, string>; followUp: FollowUpChoice; onFollowUp?: (c: FollowUpChoice) => void; busy: boolean; onSend: () => void; onCancel: () => void; cancel: string;
}) {
  const [allow, setAllow] = createSignal(false);
  const names = (l: string[]) => l.map((a) => props.names[a] ?? a).join(", ");
  const rcpt = () => [["To", props.to], ["Cc", props.cc], ["Bcc", props.bcc]].filter(([, l]) => l!.length).map(([label, l]) => `${label} ${names(l as string[])}`).join(" · ");
  const due = () => followUpDue(props.followUp);
  const ok = () => (!props.fresh.length || allow()) && !(props.followUp.mode === "date" && !due()) && !props.busy;
  return (
    <div class="mail-confirm" role="group" aria-label="Confirm sending">
      <p class="strong">Send “{props.subject || "(no subject)"}”{props.revision ? ` (revision ${props.revision})` : ""} now?</p>
      <p class="small">{rcpt() || "To (nobody)"}{props.files ? ` · ${props.files} file${props.files === 1 ? "" : "s"}` : ""}.{props.from ? ` It goes from ${props.from}` : " It goes"} and cannot be taken back.</p>
      <Show when={props.onFollowUp} fallback={
        <p class="small mail-confirm-fu"><Icon name="clock" /><span>{due() ? `Then the thread waits until ${whenText(due()!)}, out of Needs me; ${props.followUp.replyEnds ? "a reply ends the wait" : "a reply wakes it, the date stays"}.` : "No follow-up: the thread stays where it is."}</span></p>
      }><FollowUpPicker value={props.followUp} onChange={props.onFollowUp!} disabled={props.busy} /></Show>
      <Show when={props.fresh.length}>
        <label class="check small mail-allow"><input type="checkbox" checked={allow()} disabled={props.busy} onChange={(e) => setAllow(e.currentTarget.checked)} /> Yes, mail {props.fresh.join(", ")}: this thread has never mailed {props.fresh.length === 1 ? "this address" : "these addresses"}.</label>
      </Show>
      <Show when={props.untrusted}><p class="email-warn small"><Icon name="alert" /><span>It was drafted by an untrusted run: read it before it goes.</span></p></Show>
      <Show when={props.draftedBy && !props.untrusted}><p class="muted small">Drafted by @{props.draftedBy}: read it before it goes.</p></Show>
      <div class="options">
        <button type="button" class="btn primary small" disabled={!ok()} onClick={props.onSend}><Icon name="send" />{props.busy ? "Sending…" : due() ? "Send and wait" : "Send now"}</button>
        <button type="button" class="btn ghost small" disabled={props.busy} onClick={props.onCancel}>{props.cancel}</button>
      </div>
      <Show when={props.fresh.length && !allow()}><p class="muted small">Sending needs the yes above.</p></Show>
    </div>
  );
}

/**
 * The full composer, for Reply by email (a new draft) and a draft's Edit: From, To / Cc / Bcc from the book, Subject,
 * Message, thread files and Follow up; Send… for a person holding send (confirmed in place, then saved and sent), else
 * Save & request send; Save draft keeps it here, unsent.
 */
export function DraftForm(props: {
  email: ThreadEmail; view: ThreadEmailView; files: FileMeta[]; initial: DraftFields; isNew: boolean; revision: number | null; draftedBy: string | null; untrusted: boolean;
  onBody?: (v: string) => void; onCancel: () => void; onSave: (f: DraftFields, then: "save" | "ask" | "send", allowNew: boolean) => Promise<void>;
}) {
  const [to, setTo] = createSignal(props.initial.to);
  const [cc, setCc] = createSignal(props.initial.cc);
  const [bcc, setBcc] = createSignal(props.initial.bcc);
  const [typed, setTyped] = createSignal<Record<string, string>>({ to: "", cc: "", bcc: "" });
  const [showCc, setShowCc] = createSignal(props.initial.cc.length > 0);
  const [showBcc, setShowBcc] = createSignal(props.initial.bcc.length > 0);
  const [subject, setSubject] = createSignal(props.initial.subject);
  const [body, setBody] = createSignal(props.initial.body);
  const [files, setFiles] = createSignal<string[]>(props.initial.files);
  const [followUp, setFollowUp] = createSignal<FollowUpChoice>(props.initial.followUp);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [confirming, setConfirming] = createSignal(false);
  const taken = () => [...to(), ...cc(), ...bcc()];
  const fresh = createMemo(() => newRecipients(taken(), props.view.correspondents).map(normAddr));
  const held = () => taken().filter((a) => props.email.book().some((c) => c.suppressed && normAddr(c.address) === normAddr(a)));
  const setField = (field: string) => (field === "to" ? setTo : field === "cc" ? setCc : setBcc);
  const listOf = (field: string) => (field === "to" ? to() : field === "cc" ? cc() : bcc());
  /** Typed text that is a full address becomes a chip; anything else is refused before saving. */
  const commit = (): boolean => {
    for (const field of ["to", "cc", "bcc"]) {
      const parts = parseAddresses(typed()[field] ?? "");
      if (!parts.length) continue;
      const bad = parts.filter((p) => !isAddress(p));
      setField(field)([...listOf(field), ...parts.filter((p) => isAddress(p) && !taken().map(normAddr).includes(normAddr(p)))]);
      setTyped((t) => ({ ...t, [field]: bad.join(" ") }));
      if (bad.length) {
        setErr(`“${bad.join(" ")}” in ${field === "to" ? "To" : field === "cc" ? "Cc" : "Bcc"} is not an address: pick a contact or type the full address.`);
        return false;
      }
    }
    return true;
  };
  const fields = (): DraftFields => ({ to: to(), cc: cc(), bcc: bcc(), subject: subject(), body: body(), files: files(), followUp: followUp() });
  const run = async (then: "save" | "ask" | "send", allowNew = false) => {
    if (busy() || !body().trim()) return;
    setErr("");
    if (!commit()) return;
    if (then === "send" && !to().length) {
      setErr("To is empty: pick who it goes to.");
      setConfirming(false);
      return;
    }
    setBusy(true);
    try {
      await props.onSave(fields(), then, allowNew);
    } catch (e) {
      setErr(problemText(e));
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };
  const ask = () => run("ask");
  const toggle = (id: string, on: boolean) => setFiles((l) => (on ? [...l, id] : l.filter((x) => x !== id)));
  const field = (label: string, name: "to" | "cc" | "bcc") => (
    <RecipientField label={label} field={name} list={listOf(name)} taken={taken()} correspondents={props.view.correspondents} email={props.email} disabled={busy()}
      onChange={setField(name)} typed={typed()[name] ?? ""} onType={(v) => setTyped((t) => ({ ...t, [name]: v }))} />
  );
  return (
    <form class="email-form" aria-label={props.isNew ? "Reply by email" : "Edit draft"} onSubmit={(e) => { e.preventDefault(); void run("save"); }}
      onKeyDown={(e) => { if (e.key === "Escape" && !busy() && !confirming()) { e.preventDefault(); props.onCancel(); } }}>
      <Show when={props.view.from}><div class="mail-from-line small"><span class="mail-field-label">From</span><span>{props.view.from}</span></div></Show>
      {field("To", "to")}
      <Show when={showCc() || cc().length}>{field("Cc", "cc")}</Show>
      <Show when={showBcc() || bcc().length}>{field("Bcc", "bcc")}</Show>
      <Show when={!(showCc() || cc().length) || !(showBcc() || bcc().length)}>
        <div class="mail-addfields small">
          <Show when={!(showCc() || cc().length)}><button type="button" class="link small" onClick={() => setShowCc(true)}>Add Cc</button></Show>
          <Show when={!(showBcc() || bcc().length)}><button type="button" class="link small" onClick={() => setShowBcc(true)}>Add Bcc</button></Show>
        </div>
      </Show>
      <label>Subject<input readOnly={busy()} value={subject()} onInput={(e) => setSubject(e.currentTarget.value)} /></label>
      <label>Message<textarea required readOnly={busy()} rows={6} value={body()} onInput={(e) => { setBody(e.currentTarget.value); props.onBody?.(e.currentTarget.value); }} /></label>
      <Show when={props.files.length}>
        <fieldset class="email-files"><legend class="small">Attach files from this thread</legend>
          <For each={props.files}>{(f) => <label class="check small"><input type="checkbox" disabled={busy()} checked={files().includes(f.id)} onChange={(e) => toggle(f.id, e.currentTarget.checked)} /> {f.name}</label>}</For>
        </fieldset>
      </Show>
      <FollowUpPicker value={followUp()} onChange={setFollowUp} disabled={busy()} />
      <Show when={fresh().length}><p class="email-warn small" role="status"><Icon name="alert" /><span>This mail {addsText(fresh())}. Sending it needs an explicit yes.</span></p></Show>
      <Show when={held().length}><p class="error small">Suppressed, so it cannot be sent: {held().join(", ")}.</p></Show>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={confirming()} fallback={
        <>
          <div class="options">
            <Show when={props.view.can_send} fallback={<button type="button" class="btn primary small" disabled={busy() || !body().trim()} onClick={ask}>Save & request send</button>}>
              <button type="button" class="btn primary small" disabled={busy() || !body().trim() || held().length > 0} onClick={() => { setErr(""); if (commit()) setConfirming(true); }}><Icon name="send" />Send…</button>
            </Show>
            <button class="btn small" disabled={busy() || !body().trim()}>{busy() ? "Saving…" : "Save draft"}</button>
            <button type="button" class="btn ghost small" disabled={busy()} onClick={props.onCancel}>Cancel</button>
          </div>
          <p class="muted small">
            {props.view.can_send ? "Send… asks you to confirm before anything goes. Save draft keeps it here, unsent, for the team to read." : `You can't send from this channel: Save & request send puts it in the Needs me of ${props.view.senders.length ? props.view.senders.map((h) => `@${h}`).join(" or ") : "whoever holds send"}.`}
            {props.isNew ? " Leave To empty for the last sender." : ""}
          </p>
        </>
      }>
        <Confirm subject={subject()} revision={props.revision} to={to()} cc={cc()} bcc={bcc()} files={files().length} from={props.view.from} fresh={fresh()} untrusted={props.untrusted}
          draftedBy={props.draftedBy} names={{ ...props.view.names, ...Object.fromEntries(props.email.book().filter((c) => c.name).map((c) => [c.address, c.name])) }} followUp={followUp()} busy={busy()}
          onSend={() => void run("send", true)} onCancel={() => setConfirming(false)} cancel="Back to editing" />
      </Show>
    </form>
  );
}

/** Reply by email: a new draft at the end of the timeline, To starting as the thread's correspondents. */
export function Composer(props: { thread: string; email: ThreadEmail; view: ThreadEmailView; files: FileMeta[]; subject: string }) {
  const [body, setBody] = stored(`email:${props.thread}`);
  const pre = props.email.composing() ?? {};
  const save = async (f: DraftFields, then: "save" | "ask" | "send", allowNew: boolean) => {
    const d = await api<Draft>("email.drafts.create", { id: props.thread }, createBody(f));
    setBody("");
    props.email.close();
    if (then === "ask") {
      await api("email.drafts.request", { id: d.id }, {});
      await props.email.refresh("Saved and asked whoever may send it: it is in their Needs me.");
    } else if (then === "send") {
      // Saved as revision 1, then that revision sent, with the yes the confirmation gave and its follow-up.
      try {
        await api("email.drafts.send", { id: d.id }, { revision: d.revision, allow_new_recipients: allowNew, follow_up: followUpSpecOf(f.followUp) ?? "none", follow_up_reply_ends: f.followUp.replyEnds });
        await props.email.refresh(followUpDue(f.followUp) ? "Approved: it goes out now, then the thread waits for a reply." : "Approved: it goes out now; the thread shows it once sent.");
      } catch (e) {
        await props.email.refresh(`Saved as a draft, but not sent: ${problemText(e)}`);
      }
    } else await props.email.refresh("Draft saved. It is not sent.");
    reveal(d.id);
  };
  return (
    <article class="mail-card mail-draft is-new" id="mail-compose" aria-label="New email">
      <div class="mail-eyebrow"><Icon name="reply" />Reply by email — not sent until you send it</div>
      <DraftForm email={props.email} view={props.view} files={props.files} isNew revision={null} draftedBy={null} untrusted={false} onBody={setBody}
        initial={{ to: pre.to ?? props.view.correspondents, cc: [], bcc: [], subject: props.subject, body: pre.body ?? body(), files: [], followUp: pre.followUp ?? noFollowUp() }}
        onCancel={() => props.email.close()} onSave={save} />
    </article>
  );
}

/** A draft not sent: a dashed amber card where it was started. A discarded one is a line that expands. */
export function DraftCard(props: { d: Draft; email: ThreadEmail; view: ThreadEmailView; files: FileMeta[] }) {
  const [mode, setMode] = createSignal<"" | "edit" | "confirm" | "ask">("");
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [conflict, setConflict] = createSignal<null | { on: "send" | "edit"; keep?: DraftFields }>(null);
  const [askOf, setAskOf] = createSignal("");
  const [followUp, setFollowUp] = createSignal<FollowUpChoice>(choiceOf(props.d.follow_up, props.d.follow_up_reply_ends));
  const sending = () => props.d.state === "approved" || props.d.state === "sending";
  const open = () => props.d.state === "draft" || props.d.state === "send_requested";
  const askable = () => props.view.can_draft && open();
  const act = async (fn: () => Promise<unknown>, message: string) => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    try {
      if ((await fn()) !== false) {
        setMode("");
        await props.email.refresh(message);
      }
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  // Send names the revision on this card, the one the person read; a draft changed since is refused (409) and read again.
  const send = () => void act(async () => {
    const r = await sendCard(props.d, (id, body) => api("email.drafts.send", { id }, body), async (id) => {
      setConflict({ on: "send" });
      await props.email.reread(id);
    }, followUp());
    if (r === "changed") {
      setMode("");
      return false;
    }
    return true;
  }, followUpDue(followUp()) ? "Approved: it goes out now, then the thread waits for a reply." : "Approved: it goes out now; the thread shows it once sent.");
  const save = async (f: DraftFields, then: "save" | "ask" | "send", allowNew: boolean, revision = props.d.revision) => {
    let d: Draft;
    try {
      d = await api<Draft>("email.drafts.edit", { id: props.d.id }, editBody(f, revision));
    } catch (e) {
      if ((e as { problem?: { code?: unknown } } | null)?.problem?.code !== "draft_changed") throw e;
      setConflict({ on: "edit", keep: f });
      setMode("");
      await props.email.reread(props.d.id);
      return;
    }
    setConflict(null);
    setMode("");
    if (then === "send") await api("email.drafts.send", { id: d.id }, { revision: d.revision, allow_new_recipients: allowNew, follow_up: followUpSpecOf(f.followUp) ?? "none", follow_up_reply_ends: f.followUp.replyEnds });
    if (then === "ask") await api("email.drafts.request", { id: d.id }, {});
    await props.email.refresh(then === "send" ? "Approved: it goes out now; the thread shows it once sent." : then === "ask" ? "Saved and asked whoever may send it: it is in their Needs me." : "Draft saved. It is not sent.");
  };
  const keep = () => {
    const f = conflict()?.keep;
    if (f) void act(async () => save(f, "save", false, props.d.revision), "Your edit is saved over the newer revision.");
  };
  const discard = () => confirm("Discard this draft? It is not sent.") && void act(() => api("email.drafts.discard", { id: props.d.id }), "Draft discarded.");
  const fieldsOf = (d: Draft): DraftFields => ({ to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, body: d.body, files: d.files, followUp: choiceOf(d.follow_up, d.follow_up_reply_ends) });
  return (
    <Show when={props.d.state !== "discarded"} fallback={
      <details class="mail-discarded" id={`mail-${props.d.id}`}>
        <summary class="small"><Icon name="stop" /><span>Draft discarded{props.d.discarded_by ? ` by @${props.d.discarded_by}` : ""} · <span class="muted">“{props.d.subject}” · drafted by @{props.d.drafted_by} · {ago(props.d.updated_at)}</span></span></summary>
        <div class="mail-discarded-body"><Fields d={props.d} names={props.view.names} files={props.files} /><div class="mail-text small">{props.d.body}</div><p class="muted small">Not sent. Discarded drafts stay in the thread's history.</p></div>
      </details>
    }>
      <article class="mail-card mail-draft" classList={{ "is-sending": sending() }} id={`mail-${props.d.id}`} tabIndex={-1} aria-busy={sending()} aria-label={`Unsent email draft: ${props.d.subject}`}>
        <div class="mail-eyebrow"><Icon name="clock" />Unsent draft — internal only</div>
        <Show when={conflict()}>{(c) => (
          <div class="mail-conflict" role="alert">
            <p><strong>It changed since you read it.</strong> It is now revision {props.d.revision}; {c().on === "send" ? "nothing was sent" : "your edit is not saved"}.</p>
            <div class="options">
              <button type="button" class="btn small" onClick={() => setConflict(null)}>Reload revision {props.d.revision}</button>
              <Show when={c().on === "edit" && c().keep}><button type="button" class="btn ghost small" disabled={busy()} onClick={keep}>Keep my edit</button></Show>
            </div>
          </div>
        )}</Show>
        <div class="card-head">
          <span class={`chip ${stateClass(props.d.state)}`}>{stateLabel(props.d.state)}</span><span class="chip">not sent</span>
          <Show when={props.d.drafted_untrusted}><span class="chip st-failed">drafted by an untrusted run</span></Show>
          <span class="strong mail-draft-subject">{props.d.subject || "(no subject)"}</span>
        </div>
        <div class="muted small mail-byline">drafted by @{props.d.drafted_by} {ago(props.d.created_at)} · revision {props.d.revision}<Show when={props.d.requested_by}> · asked by @{props.d.requested_by}{props.d.requested_of ? ` of @${props.d.requested_of}` : ""}</Show><Show when={props.d.approved_by}> · approved by @{props.d.approved_by}</Show></div>
        <Show when={mode() === "edit"} fallback={
          <>
            <Fields d={props.d} names={props.view.names} files={props.files} />
            <div class="mail-text">{props.d.body}</div>
            <Show when={props.d.new_recipients.length}><p class="email-warn small"><Icon name="alert" /><span>It {addsText(props.d.new_recipients)}. Whoever sends it confirms {props.d.new_recipients.length === 1 ? "that address" : "those addresses"}.</span></p></Show>
            <Show when={props.d.suppressed.length}><p class="error small">Suppressed, so it cannot be sent: {props.d.suppressed.map((s) => `${s.address} (${s.reason.replace(/_/g, " ")})`).join(", ")}. Edit the draft to remove {props.d.suppressed.length === 1 ? "it" : "them"}; an admin can lift a suppression in <A href="/ops#ops-email">Operations</A>.</p></Show>
            <Show when={props.d.state === "send_requested"}><p class="muted small">Waiting for a person who holds send{props.view.senders.length ? ` (${props.view.senders.map((h) => `@${h}`).join(", ")})` : ""}: it is in their <A href="/#attention-email">Needs me</A>.</p></Show>
            <Show when={props.d.state === "draft" && !props.d.can_send && props.view.senders.length}><p class="muted small">You can't send from this channel. Request send to put it in the Needs me of {props.view.senders.map((h) => `@${h}`).join(" or ")}.</p></Show>
            <Show when={sending()}><p class="small mail-sending" role="status">Approved by @{props.d.approved_by}: it goes out now. The thread shows it once sent.</p></Show>
            <Show when={props.d.error}><p class="error small">{props.d.error}</p></Show>
            <Show when={mode() === "confirm"}>
              <Confirm subject={props.d.subject} revision={props.d.revision} to={props.d.to} cc={props.d.cc} bcc={props.d.bcc} files={props.d.files.length} from={props.view.from} fresh={props.d.new_recipients}
                untrusted={props.d.drafted_untrusted} draftedBy={props.d.drafted_by} names={props.view.names} followUp={followUp()} onFollowUp={setFollowUp} busy={busy()}
                onSend={send} onCancel={() => setMode("")} cancel="Cancel" />
            </Show>
            <Show when={mode() === "ask"}>
              <div class="mail-ask" role="group" aria-label="Request send">
                <label>Ask whom to send it?<select value={askOf()} onChange={(e) => setAskOf(e.currentTarget.value)}><option value="">Whoever holds send here</option><For each={props.view.senders}>{(h) => <option value={h}>@{h}</option>}</For></select></label>
                <div class="options">
                  <button type="button" class="btn primary small" disabled={busy()} onClick={() => void act(() => api("email.drafts.request", { id: props.d.id }, askOf() ? { of: askOf() } : {}), askOf() ? `Asked @${askOf()} to send it: it is in their Needs me.` : "Asked whoever may send it: it is in their Needs me.")}>Request send</button>
                  <button type="button" class="btn ghost small" disabled={busy()} onClick={() => setMode("")}>Cancel</button>
                </div>
                <p class="muted small">It shows in their Needs me with the recipients, the subject, the follow-up and a link here.</p>
              </div>
            </Show>
            <Show when={!mode() && !sending() && (props.d.can_send || props.d.can_edit || props.d.can_discard || askable())}>
              <div class="actions mail-actions">
                <Show when={props.d.can_send}><button class="btn primary small" disabled={busy() || props.d.suppressed.length > 0} onClick={() => { setErr(""); setMode("confirm"); }}><Icon name="send" />Send…</button></Show>
                <Show when={props.d.can_edit}><button class="btn small" disabled={busy()} onClick={() => { setErr(""); setMode("edit"); }}>Edit</button></Show>
                <Show when={askable()}><button class="btn ghost small" disabled={busy()} onClick={() => { setErr(""); setMode("ask"); }}>{props.d.state === "send_requested" ? "Ask again" : "Request send"}</button></Show>
                <Show when={props.d.can_discard}><button class="btn ghost small danger" disabled={busy()} onClick={discard}>Discard</button></Show>
              </div>
            </Show>
            <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
          </>
        }>
          <DraftForm email={props.email} view={props.view} files={props.files} initial={conflict()?.keep ?? fieldsOf(props.d)} isNew={false} revision={props.d.revision} draftedBy={props.d.drafted_by}
            untrusted={props.d.drafted_untrusted} onCancel={() => setMode("")} onSave={(f, then, allowNew) => save(f, then, allowNew)} />
        </Show>
      </article>
    </Show>
  );
}

/** A sent mail's follow-up, right after it: waiting (Change date, Stop waiting), due (Chase, Wait, Clear), or how it ended. */
export function FollowUpRow(props: { d: Draft; email: ThreadEmail; canAct: boolean }) {
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [changing, setChanging] = createSignal<FollowUpChoice | null>(null);
  const to = () => props.d.to.join(", ");
  const act = async (fn: () => Promise<unknown>, message: string) => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    try {
      await fn();
      setChanging(null);
      await props.email.refresh(message);
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  const chase = () => void act(async () => {
    const d = await api<Draft>("email.followup.chase", { id: props.d.id }, {});
    reveal(d.id);
  }, "A nudge is drafted with a new 3-day follow-up: read it, then send it.");
  const id = `mail-fu-${props.d.id}`;
  const at = () => (props.d.follow_up_at ? whenText(props.d.follow_up_at) : "");
  return (
    <Show when={props.d.follow_up_state === "waiting" || props.d.follow_up_state === "due"} fallback={
      <div class="mail-event is-done" id={id}><Icon name="check" /><div class="mail-event-body"><p>{
        props.d.follow_up_state === "replied" ? `A reply came ${props.d.follow_up_changed_at ? `on ${whenText(props.d.follow_up_changed_at)}` : ""}: the follow-up (${at()}) is over.`
          : props.d.follow_up_state === "chased" ? `The follow-up (${at()}) was chased with a new mail.`
          : `The follow-up (${at()}) was cleared${props.d.follow_up_changed_at ? ` on ${whenText(props.d.follow_up_changed_at)}` : "."}`
      }</p></div></div>
    }>
      <div class="mail-event" classList={{ "is-waiting": props.d.follow_up_state === "waiting", "is-due": props.d.follow_up_state === "due" }} id={id} role="status">
        <Icon name={props.d.follow_up_state === "due" ? "alert" : "clock"} />
        <div class="mail-event-body">
          <Show when={props.d.follow_up_state === "waiting"} fallback={
            <p><strong>Follow-up due {at()}: no reply from {to()}</strong> to @{props.d.follow_up_by}'s mail{props.d.sent_at ? ` of ${dayText(props.d.sent_at)}` : ""}. The thread is ready again and back in @{props.d.follow_up_by}'s <A href="/#attention-email">Needs me</A>.</p>
          }>
            <p><strong>Waiting for a reply from {to()}</strong> until {at()} · set by @{props.d.follow_up_by} when sending. {props.d.follow_up_reply_ends ? "A reply ends the wait." : "A reply wakes the thread; the date stays until the work is done."} Out of Needs me until then.</p>
          </Show>
          <Show when={props.canAct}>
            <Show when={changing()} fallback={
              <div class="options mail-event-actions">
                <Show when={props.d.follow_up_state === "due"} fallback={<>
                  <button type="button" class="btn small" disabled={busy()} onClick={() => setChanging({ mode: "3d", date: "", replyEnds: props.d.follow_up_reply_ends })}>Change date</button>
                  <button type="button" class="btn ghost small" disabled={busy()} onClick={() => void act(() => api("email.followup.clear", { id: props.d.id }), "Stopped waiting: the thread is ready again.")}>Stop waiting</button>
                </>}>
                  <button type="button" class="btn primary small" disabled={busy()} onClick={chase}><Icon name="reply" />Chase by email</button>
                  <button type="button" class="btn small" disabled={busy()} onClick={() => void act(() => api("email.followup.wait", { id: props.d.id }, { for: "3d" }), "Waiting 3 more days: out of your Needs me until then.")}>Wait 3 more days</button>
                  <button type="button" class="btn ghost small" disabled={busy()} onClick={() => void act(() => api("email.followup.clear", { id: props.d.id }), "Follow-up cleared: the thread stays ready and leaves Needs me.")}>Clear follow-up</button>
                </Show>
              </div>
            }>{(c) => (
              <div class="mail-fu-change">
                <FollowUpPicker value={c()} onChange={setChanging} disabled={busy()} dateOnly />
                <div class="options">
                  <button type="button" class="btn primary small" disabled={busy() || !followUpSpecOf(c())} onClick={() => void act(() => api("email.followup.wait", { id: props.d.id }, c().mode === "date" ? { until: followUpSpecOf(c()) } : { for: c().mode }), `Waiting until ${whenText(followUpDue(c())!)}`)}>Save date</button>
                  <button type="button" class="btn ghost small" disabled={busy()} onClick={() => setChanging(null)}>Cancel</button>
                </div>
              </div>
            )}</Show>
          </Show>
          <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
        </div>
      </div>
    </Show>
  );
}

/** The thread head's email part: the address, the follow-up or reopen chip, and All · Email only once there is mail. */
export function EmailHead(props: { email: ThreadEmail; view: ThreadEmailView; mails: number; state: string }) {
  const open = () => props.email.drafts().filter((d) => d.follow_up_state === "due" || d.follow_up_state === "waiting").sort((a, b) => (a.follow_up_state === "due" ? -1 : b.follow_up_state === "due" ? 1 : 0))[0];
  const reopened = () => props.state !== "settled" && Object.values(props.view.inbound).some((i) => i.reopened);
  return (
    <>
      <Show when={props.view.address}><span class="thread-meta-person mail-address" title="Mail to this address lands on this channel's threads"><span class="muted">Email</span> {props.view.address}</span></Show>
      <Show when={open() && followUpChip(open()!)}>{(c) => <a class={`chip ${c().cls} mail-head-chip`} href={`#mail-fu-${open()!.id}`}><Icon name={c().cls === "st-failed" ? "alert" : "clock"} />{c().text}</a>}</Show>
      <Show when={reopened()}><a class="chip st-ready mail-head-chip" href="#mail-reopened"><Icon name="arrow" />Reopened by email</a></Show>
      <Show when={props.mails}>
        <div class="segmented mail-filter" role="group" aria-label="Show in this thread">
          <button type="button" aria-pressed={props.email.filter() === "all"} onClick={() => props.email.setFilter("all")}>All</button>
          <button type="button" aria-pressed={props.email.filter() === "email"} onClick={() => props.email.setFilter("email")}>Email only <span class="muted">{props.mails}</span></button>
        </div>
      </Show>
    </>
  );
}
