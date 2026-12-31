// What agents and teammates propose for people (ADR 0024; mue contacts propose|accept|dismiss|undo|redo): the cards of
// Needs me's Rolodex section, one per person, where each tag and note is ticked, changed or left out before anything is
// written; the line on the person's page that says something waits; and the form that suggests an update.
import { A } from "@solidjs/router";
import { batch, createEffect, createMemo, createSignal, For, on, Show, type JSX } from "solid-js";
import { createStore, produce } from "solid-js/store";
import { agoText, api, ApiError, problemText } from "../api.ts";
import { nameOf, NOTE_MAX, typedValue, writtenTag, type Contact, type ContactGroup, type Decided, type Proposal, type ProposalCard } from "../../domain/rolodex.ts";
import { Icon } from "../icons.tsx";
import { protectDraft } from "../unsaved.ts";
import { TagText } from "./docs-library.tsx";
import { TagBox } from "./rolodex-parts.tsx";

const list = (parts: readonly JSX.Element[]): JSX.Element => parts.map((p, i) => <>{i ? (i === parts.length - 1 ? " and " : ", ") : ""}{p}</>);
const words = (parts: readonly string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);
const by = (proposals: readonly Proposal[]) => words([...new Set(proposals.map((p) => `@${p.by}`))]);
/** "proposed by" what an agent read; "suggested by" when only people did. */
const verb = (proposals: readonly Proposal[]) => (proposals.some((p) => p.agent) ? "proposed" : "suggested");
const groupOfTag = (tag: string) => tag.slice(0, tag.indexOf(":") + 1);

interface Pick { off?: boolean; text?: string; open?: boolean }
/** `redid`: when the undo that was taken back was made. */
interface Done { r: Decided; from: string; ids: string[]; redid?: string[] }

/**
 * The cards as this page has them: what was ticked, changed and decided here is kept beside what the server lists, so a
 * live update never undoes someone's work on a card. What was decided stays, with Undo, until the page is left.
 */
export function createProposals(cards: () => readonly ProposalCard[] | undefined, groups: () => readonly ContactGroup[], refetch: () => unknown, say: (notice: string) => void) {
  const [picks, setPicks] = createStore<Record<string, Pick>>({});
  const [done, setDone] = createStore<Record<string, Done | undefined>>({});
  // Where each person's card stands: once shown it keeps its place, and new ones come after.
  const [order, setOrder] = createSignal<string[]>([]);
  createEffect(on(() => (cards() ?? []).map((c) => c.contact.id).join(" "), (ids) => {
    const fresh = ids.split(" ").filter((id) => id && !order().includes(id));
    if (fresh.length) setOrder([...order(), ...fresh]);
  }));
  // A decision someone took back is over: its proposals wait again. After a Redo the list may still be the one from before
  // it (a live update's read can replace the one Redo asked for), and the undo in it is the one that was taken back.
  createEffect(() => {
    for (const c of cards() ?? []) {
      const d = done[c.contact.id];
      if (d && c.proposals.some((p) => p.undone?.change === d.r.change && !d.redid?.includes(String(p.undone.at)))) setDone(c.contact.id, undefined);
    }
  });
  /** What still waits for one person: not what was decided here a moment ago. */
  const card = (id: string): ProposalCard | undefined => {
    const c = cards()?.find((x) => x.contact.id === id), gone = done[id]?.ids;
    if (!c || !gone) return c;
    const proposals = c.proposals.filter((p) => !gone.includes(p.id));
    return proposals.some((p) => !p.on) ? { ...c, proposals } : undefined;
  };
  const live = createMemo(() => order().filter((id) => !!card(id)));
  const pick = (id: string, next: Pick) => setPicks(produce((s) => { s[id] = { ...s[id], ...next }; }));
  /** A proposal's tag or note as changed here, when it was: an emptied field is the proposal again. */
  const changed = (p: Proposal): string | undefined => {
    const typed = picks[p.id]?.text?.trim(), text = typed && p.tag ? typedValue(groupOfTag(p.tag).slice(0, -1), typed, groups()) : typed;
    if (!text || text === (p.tag ? p.label : p.note)) return undefined;
    if (!p.tag) return text;
    const tag = `${groupOfTag(p.tag)}${text}`;
    return writtenTag(tag, groups()) ? tag : undefined;
  };
  /** The tag as it would be written. */
  const tagNow = (p: Proposal): string => { const c = changed(p); return (c && writtenTag(c, groups())) || p.tag!; };
  /** The proposals of a card that would write what this one does: a tag read in two threads is one tag, with one tick. */
  const same = (p: Proposal, all: readonly Proposal[]) => (p.tag ? all.filter((x) => x.tag && !x.on && tagNow(x) === tagNow(p)) : [p]);
  /** Ticked until it is unticked; one that comes later goes by the tick its tag has. */
  const ticked = (p: Proposal, all: readonly Proposal[]) => {
    if (p.on) return false;
    const offs = same(p, all).map((x) => picks[x.id]?.off);
    return offs.includes(false) || !offs.includes(true);
  };
  const tick = (p: Proposal, all: readonly Proposal[], on: boolean) => batch(() => { for (const x of same(p, all)) pick(x.id, { off: !on }); });
  protectDraft(() => live().some((id) => card(id)!.proposals.some((p) => changed(p) !== undefined)), (to, from) => to.pathname !== from.pathname);

  /** What went wrong, unless the card is out of date: then the page reads the cards again and says why. */
  const failed = async (e: unknown): Promise<string> => {
    if (!(e instanceof ApiError) || (e.status !== 404 && e.status !== 409)) return problemText(e);
    await refetch();
    say(problemText(e));
    return "";
  };
  const decide = async (id: string, accept: boolean): Promise<string> => {
    const { contact, proposals } = card(id)!, ids = proposals.map((p) => p.id), take = proposals.filter((p) => ticked(p, proposals) || p.on);
    // Read now: the list is changed in place when a live update comes while this is saved.
    const from = `${verb(proposals)} by ${by(proposals)}`;
    try {
      const r = accept
        ? await api<Decided>("email.contacts.accept", { id: contact.id }, { accept: take.map((p) => ({ id: p.id, ...(changed(p) !== undefined && !p.on ? { value: changed(p) } : {}) })), leave: ids.filter((x) => !take.some((p) => p.id === x)) })
        : await api<Decided>("email.contacts.dismiss", { id: contact.id }, { ids });
      batch(() => { say(""); for (const x of ids) if (picks[x]?.open) pick(x, { open: false }); setDone(id, { r, from, ids }); });
      await refetch();
      return "";
    } catch (e) {
      return failed(e);
    }
  };
  const undo = async (id: string): Promise<string> => {
    try {
      await api("email.contacts.undo", { id: done[id]!.r.change }, {});
      say("");
      await refetch();
      return "";
    } catch (e) {
      const wrong = await failed(e);
      if (!wrong) setDone(id, undefined);
      return wrong;
    }
  };
  /** The undone decision again. */
  const redo = async (id: string, change: string): Promise<string> => {
    const back = card(id)!.proposals.filter((p) => p.undone?.change === change), ids = back.map((p) => p.id), redid = back.map((p) => String(p.undone!.at)), from = `${verb(back)} by ${by(back)}`;
    try {
      const r = await api<Decided>("email.contacts.redo", { id: change });
      batch(() => { say(""); setDone(id, { r, from, ids, redid }); });
      await refetch();
      return "";
    } catch (e) {
      return failed(e);
    }
  };
  return { order, live, card, done: (id: string) => done[id], shown: () => order().some((id) => !!card(id) || !!done[id]), picks, pick, changed, tagNow, ticked, tick, decide, undo, redo };
}
type Proposals = ReturnType<typeof createProposals>;

/** Needs me's Rolodex section. */
export function RolodexSection(props: { of: Proposals }) {
  return (
    <Show when={props.of.shown()}>
      <h2 id="attention-rolodex" class="section-heading attention-section" tabIndex={-1}>Rolodex</h2>
      <p class="muted small">What an agent read about people in outside mail, or a teammate suggests, one card per person. Nothing is written until you accept it, and only what is ticked is.</p>
      <For each={props.of.order()}>{(id) => <Person id={id} of={props.of} />}</For>
    </Show>
  );
}

function Person(props: { id: string; of: Proposals }) {
  const [busy, setBusy] = createSignal("");
  const [err, setErr] = createSignal("");
  let box!: HTMLDivElement;
  const run = async (what: string, call: () => Promise<string>, then: string) => {
    if (busy()) return;
    setBusy(what);
    setErr("");
    setErr(await call());
    setBusy("");
    // What was pressed is gone: go on where the card now is, or with no card, from the section.
    if (document.activeElement === document.body || !document.activeElement?.isConnected) requestAnimationFrame(() => (box.querySelector<HTMLElement>(then) ?? document.getElementById("attention-rolodex") ?? document.querySelector<HTMLElement>(".inbox-page h1"))?.focus({ preventScroll: true }));
  };
  return (
    <div ref={box}>
      <Show when={props.of.done(props.id)}>{(d) => <DoneCard d={d()} busy={busy()} err={props.of.card(props.id) ? "" : err()} onUndo={() => void run("undo", () => props.of.undo(props.id), ".ask-card:not(.is-done)")} />}</Show>
      <Show when={props.of.card(props.id)}>{(c) => <WaitingCard c={c()} of={props.of} busy={busy()} err={err()}
        onDecide={(accept) => void run(accept ? "accept" : "dismiss", () => props.of.decide(props.id, accept), ".is-done button")} onRedo={(change) => void run("redo", () => props.of.redo(props.id, change), ".is-done button")} />}</Show>
    </div>
  );
}

function WaitingCard(props: { c: ProposalCard; of: Proposals; busy: string; err: string; onDecide: (accept: boolean) => void; onRedo: (change: string) => void }) {
  const all = () => props.c.proposals;
  const open = () => all().filter((p) => !p.on), taken = () => open().filter((p) => props.of.ticked(p, all())).length;
  /** By where they came from: a thread, or a teammate with none. */
  const sources = createMemo(() => [...new Set(all().map((p) => `${p.thread?.id ?? ""} ${p.agent ? "" : p.by}`))]);
  const from = (key: string) => all().filter((p) => `${p.thread?.id ?? ""} ${p.agent ? "" : p.by}` === key);
  const thread = () => all().find((p) => p.thread)?.thread;
  /** One undone decision, and what it was about: a card may hold two. */
  const undone = () => {
    const u = all().find((p) => p.undone)?.undone, of = all().filter((p) => u && p.undone?.change === u.change);
    return u && { ...u, accepted: of.some((p) => p.undone!.accepted), several: of.length > 1 };
  };
  return (
    <div class="card ask-card mail-request rx-proposal" role="region" tabIndex={-1} aria-label={`Contact update: ${nameOf(props.c.contact)}`} aria-busy={!!props.busy}>
      <div class="ask-meta muted small"><span class="ask-kind"><Icon name="person" />Contact update</span><span>{verb(all())} by {by(all())}{sources().length > 1 ? ` · ${sources().length} proposals` : ""}</span><span class="chip">not written</span></div>
      <A class="ask-title mail-request-title" href={`/rolodex/${props.c.contact.id}`}>{nameOf(props.c.contact)}</A> <Show when={props.c.contact.name}><span class="muted small rx-proposal-address">{props.c.contact.address}</span></Show>
      <Show when={props.c.contact.person} fallback={<p class="muted small">Not in People yet. Accepting adds them.</p>}><Show when={props.c.contact.summary}>{(s) => <p class="small">{s().text}</p>}</Show></Show>
      <Show when={undone()}>{(u) => <p class="small rx-again">{u().by ? `@${u().by}` : "Someone"} undid {u().accepted ? "accepting" : "leaving out"} {u().several ? "these" : "this"} {agoText(String(u().at))}. <button type="button" class="link" disabled={!!props.busy} onClick={() => props.onRedo(u().change)}>Redo</button></p>}</Show>
      <For each={sources()}>{(key) => {
        const first = createMemo<Proposal>((last) => from(key)[0] ?? last!);
        return (
          <div class="rx-from" role="group" aria-label={first().thread ? `From ${first().thread!.title}` : `From @${first().by}`}>
            <p class="muted small">
              {first().agent ? "Read from " : `Suggested by @${first().by}${first().thread ? " about " : ""}`}
              <Show when={first().thread}>{(t) => <><A href={`/t/${t().id}`}>{t().title}</A> · #{t().channel_path}</>}</Show>
              {" · "}{agoText(String(first().at))}{first().thread?.flagged ? " · they are not on this thread" : ""}
            </p>
            <For each={from(key).map((p) => p.id)}>{(id) => {
              const p = createMemo<Proposal>((last) => all().find((x) => x.id === id) ?? last!);
              return <Row p={p()} all={all()} of={props.of} busy={!!props.busy} />;
            }}</For>
          </div>
        );
      }}</For>
      <div class="options mail-request-actions">
        <button class="btn primary" disabled={!!props.busy || !taken()} onClick={() => props.onDecide(true)}><Icon name="check" />{props.busy === "accept" ? "Accepting…" : taken() === open().length ? "Accept" : `Accept ${taken()} of ${open().length}`}</button>
        <button class="btn" disabled={!!props.busy} onClick={() => props.onDecide(false)}>{props.busy === "dismiss" ? "Dismissing…" : "Dismiss"}</button>
        <Show when={thread()}>{(t) => <A class="btn ghost" href={`/t/${t().id}`}>Open thread<Icon name="arrow" /></A>}</Show>
      </div>
      <Show when={props.err}><div class="error" role="alert">{props.err}</div></Show>
    </div>
  );
}

/** One proposed tag or note: its tick, and Change to write it otherwise. Changing it ticks it. */
function Row(props: { p: Proposal; all: readonly Proposal[]; of: Proposals; busy: boolean }) {
  const pick = () => props.of.picks[props.p.id] ?? {};
  const changed = () => props.of.changed(props.p);
  const text = () => pick().text ?? (props.p.tag ? props.p.label! : props.p.note!);
  const what = () => props.p.tag ?? "the note";
  const shown = () => props.of.tagNow(props.p);
  const ticked = () => props.of.ticked(props.p, props.all);
  let again: HTMLButtonElement | undefined;
  const close = () => { props.of.pick(props.p.id, { open: false }); queueMicrotask(() => again?.focus()); };
  const input = (e: { currentTarget: { value: string } }) => props.of.pick(props.p.id, { text: e.currentTarget.value, off: false });
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Escape" || (e.key === "Enter" && !e.isComposing && (props.p.tag || e.metaKey || e.ctrlKey))) { e.preventDefault(); close(); }
  };
  const Change = () => (
    <Show when={!props.p.on}><button type="button" class="link small" ref={(el) => { again = el; }} disabled={props.busy} onClick={() => (pick().open ? close() : props.of.pick(props.p.id, { open: true }))}>{pick().open ? "Done" : "Change"}<span class="sr-only"> {what()}</span></button>
      <Show when={changed() !== undefined && !pick().open}><span class="muted small">changed by you</span></Show></Show>
  );
  return (
    <div class="rx-pick" classList={{ "is-off": !props.p.on && !ticked() }}>
      <input type="checkbox" checked={!!props.p.on || ticked()} disabled={!!props.p.on || props.busy} aria-label={props.p.tag ? `Add ${shown()}` : "Add the note"} onChange={(e) => props.of.tick(props.p, props.all, e.currentTarget.checked)} />
      <div class="rx-pick-body">
        <Show when={props.p.tag} fallback={<>
          <Show when={props.p.agent && changed() === undefined} fallback={<span class="small strong">{changed() === undefined ? "Suggested note" : "Your note"}</span>}><span class="mail-untrusted"><Icon name="alert" />Proposed note · untrusted</span></Show>
          <Change />
          <Show when={pick().open} fallback={<pre classList={{ untrusted: props.p.agent && changed() === undefined }}>{changed() ?? props.p.note}</pre>}>
            <textarea rows={2} aria-label="Note, saved as yours" maxLength={NOTE_MAX} readOnly={props.busy} value={text()} ref={(el) => queueMicrotask(() => el.focus())} onInput={input} onKeyDown={keys} />
          </Show>
        </>}>{(tag) => <>
          <Show when={pick().open} fallback={<span class="chip facet-tag" classList={{ "rx-agent": !props.p.on }}><TagText tag={shown()} /></span>}>
            <span class="rx-pick-tag"><span class="muted small">{groupOfTag(tag())}</span><input type="text" autocomplete="off" aria-label={`${groupOfTag(tag())} value`} maxLength={120} readOnly={props.busy} value={text()} ref={(el) => queueMicrotask(() => { el.focus(); el.select(); })} onInput={input} onKeyDown={keys} /></span>
          </Show>
          <Change />
          <Show when={props.p.on}>{(o) => <span class="muted small">Already added{o().by ? ` by @${o().by}` : ""} {agoText(String(o().at))}</span>}</Show>
        </>}</Show>
      </div>
    </div>
  );
}

function DoneCard(props: { d: Done; busy: string; err: string; onUndo: () => void }) {
  const r = () => props.d.r;
  const wrote = () => [...r().added.map((t) => <code>{t.tag}</code>), ...(r().notes ? [r().notes === 1 ? "a note" : `${r().notes} notes`] : [])];
  const Who = () => <A href={`/rolodex/${r().contact.id}`}>{nameOf(r().contact)}</A>;
  const updates = (n: number) => (n === 1 ? "1 update" : `${n} updates`);
  return (
    <div class="card ask-card mail-request rx-proposal is-done" role="region" aria-label={`Contact update decided: ${nameOf(r().contact)}`} aria-busy={!!props.busy}>
      <div class="ask-meta muted small"><span class="ask-kind"><Icon name="person" />Contact update</span><span>{r().accepted ? "accepted" : "dismissed"} by you · {props.d.from}</span><span class="chip">{wrote().length ? "written" : "nothing written"}</span></div>
      <p role="status">
        <Show when={r().accepted} fallback={<>Dismissed {r().left === 1 ? "the update" : `all ${r().left} updates`} for <Who />.</>}>
          <Show when={wrote().length} fallback={<>Nothing new for <Who />.</>}>Added {list(wrote())} to <Who />.</Show>{r().left ? ` Left out ${updates(r().left)}.` : ""}
        </Show>{" "}
        <button type="button" class="link" disabled={!!props.busy} onClick={() => props.onUndo()}>{props.busy === "undo" ? "Undoing…" : "Undo"}</button>
      </p>
      <For each={r().already}>{(t) => <p class="small muted rx-already"><Icon name="check" /><span>{t.by ? `@${t.by} had already added ` : "They already had "}<code>{t.tag}</code>, so it stays as it was.</span></p>}</For>
      <Show when={props.err}><div class="error" role="alert">{props.err}</div></Show>
    </div>
  );
}

/** On a person's page: what waits for a yes, and where to say it. */
export function ProposedBanner(props: { proposals: readonly Proposal[] }) {
  const open = () => props.proposals.filter((p) => !p.on);
  const what = () => {
    const tags = open().filter((p) => p.tag).length, notes = open().length - tags;
    return words([...(tags ? [tags === 1 ? "a tag" : `${tags} tags`] : []), ...(notes ? [notes === 1 ? "a note" : `${notes} notes`] : [])]);
  };
  const agents = () => open().every((p) => p.agent), several = () => new Set(open().map((p) => p.by)).size > 1;
  return (
    <Show when={open().length}>
      <p class="rx-banner rx-proposed small"><Icon name={open().some((p) => p.agent) ? "bot" : "person"} /><span>{by(open())} {verb(open()) === "proposed" ? "propose" : "suggest"}{several() ? "" : "s"} {what()}{agents() ? " from outside mail" : ""}. <A href="/#attention-rolodex">Decide in Needs me</A></span></p>
    </Show>
  );
}

/** Suggest tags and a note for a person: they wait in Needs me, for whoever may read them there, until someone says yes. */
export function SuggestForm(props: { c: Contact; groups: readonly ContactGroup[]; waiting: readonly Proposal[]; threads: readonly { id: string; title: string; channel_path: string }[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = createSignal({ tags: [] as string[], note: "", thread: "" });
  const [tagging, setTagging] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const id = props.c.id, tagOf = (t: string) => writtenTag(t, props.groups) ?? t;
  const some = () => f().tags.length > 0 || !!f().note.trim();
  const linked = () => props.threads.find((t) => t.id === f().thread);
  protectDraft(some, (to, from) => to.pathname !== from.pathname);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy() || !some()) return;
    setBusy(true);
    setErr("");
    try {
      await api("email.contacts.propose", { id }, { tags: f().tags, ...(f().note.trim() ? { note: f().note } : {}), ...(f().thread ? { thread: f().thread } : {}) });
      setF({ tags: [], note: "", thread: "" });
      props.onDone();
    } catch (x) {
      setErr(problemText(x));
      setBusy(false);
    }
  };
  return (
    <form class="card rx-add-form rx-suggest-form" aria-label={`Suggest an update for ${nameOf(props.c)}`} onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape" && !busy() && !some()) { e.preventDefault(); props.onClose(); } }}>
      <h2 class="section-heading">Suggest an update</h2>
      <p class="muted small">It waits in Needs me until someone accepts it. Nothing is written before that.</p>
      <div class="rx-add-tags"><span class="small muted">Tags</span>
        <div class="rx-chips">
          <For each={f().tags}>{(t) => <span class="chip rx-tag rx-agent"><span class="rx-tag-name"><TagText tag={tagOf(t)} /></span><button type="button" class="chip-x" disabled={busy()} aria-label={`Remove ${tagOf(t)}`} onClick={() => setF({ ...f(), tags: f().tags.filter((x) => x !== t) })}><Icon name="close" /></button></span>}</For>
          <Show when={!tagging()}><button type="button" class="chip add-tag rx-add" onClick={() => setTagging(true)}><Icon name="plus" />Add tag</button></Show>
        </div>
        <Show when={tagging()}><TagBox has={[...props.c.tags.map((t) => t.tag), ...f().tags.map(tagOf)]} groups={props.groups}
          onPick={(t) => { if (props.waiting.some((p) => p.tag === tagOf(t))) return "Already proposed: it waits in Needs me."; setF({ ...f(), tags: [...f().tags, t] }); }} onClose={() => setTagging(false)} /></Show>
      </div>
      <label>Note<textarea rows={3} maxLength={NOTE_MAX} readOnly={busy()} value={f().note} onInput={(e) => setF({ ...f(), note: e.currentTarget.value })} /></label>
      <Show when={props.threads.length}>
        <label>Linked thread<select disabled={busy()} onChange={(e) => setF({ ...f(), thread: e.currentTarget.value })}>
          <option value="" selected={!f().thread}>None</option>
          <For each={props.threads}>{(t) => <option value={t.id} selected={t.id === f().thread}>{t.title}</option>}</For>
        </select></label>
      </Show>
      <p class="small muted rx-readers">{linked() ? `Shown to everyone who can read #${linked()!.channel_path}` : "Shown to everyone who can use Rolodex"}</p>
      <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
      <div class="rx-form-foot"><button class="btn primary" disabled={busy() || !some()}>{busy() ? "Suggesting…" : "Suggest"}</button><button type="button" class="btn" disabled={busy()} onClick={() => props.onClose()}>Cancel</button></div>
    </form>
  );
}
