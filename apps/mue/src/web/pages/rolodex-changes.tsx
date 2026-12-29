// What agents wrote about people, and what people accepted from them (mue contacts changes, ADR 0024): What's new, a page of
// Rolodex by day, and the same change as a line of a person's timeline. Each says why, and one button takes back that one
// change, or puts it back.
import { A } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, Show, type JSX } from "solid-js";
import { agoText, api, ApiError, changes, problemText } from "../api.ts";
import { nameOf, type BookChange, type Contact } from "../../domain/rolodex.ts";
import { Icon } from "../icons.tsx";
import { markdown } from "../markdown.ts";
import { kept } from "../resource.ts";
import { me } from "../store.ts";
import { Avatar } from "./common.tsx";
import { TagText } from "./docs-library.tsx";
import { BackLink } from "./rolodex.tsx";
import { people, SourceMark } from "./rolodex-parts.tsx";

type NewChange = BookChange & { contact: Pick<Contact, "id" | "address" | "name"> };
interface News { since: string; changes: NewChange[]; waiting: number }

export const mine = (handle: string | null) => handle !== null && handle === me()?.member.handle;
/** "added a, b and c": the parts of a sentence, joined. */
export const Joined = (props: { parts: (() => JSX.Element)[] }) => <For each={props.parts}>{(part, i) => <>{i() === 0 ? "" : i() === props.parts.length - 1 ? " and " : ", "}{part()}</>}</For>;

/** "@tally added concern:sso and a note to June Okafor". `for`: the person, unless the page is theirs. */
export function ChangeText(props: { e: BookChange; for?: JSX.Element }) {
  const notes = () => props.e.notes.filter((n) => props.e.undone || !n.undone).length;
  // Who took off one part, while others are still there: ChangeWhy says who undid all of it.
  const off = (x: { undone: { by: string | null } | null }) => <Show when={!props.e.undone && x.undone}>{(u) => <span class="small muted"> (undone{u().by ? ` by ${mine(u().by) ? "you" : `@${u().by}`}` : ""})</span>}</Show>;
  const things = () => [
    ...props.e.tags.map((t) => () => <><span class="chip facet-tag rx-inline" classList={{ "rx-agent": props.e.agent, "is-off": !!t.undone }}><TagText tag={t.tag} /></span>{off(t)}</>),
    ...(notes() ? [() => <>{notes() === 1 ? "a note" : `${notes()} notes`}</>] : []),
    ...(props.e.undone ? [] : props.e.notes.filter((n) => n.undone).map((n) => () => <>a note{off(n)}</>)),
  ];
  return (
    <p class="rx-new-what">
      <span class="strong">{mine(props.e.by) ? "You" : `@${props.e.by}`}</span> {props.e.agent ? "added" : "accepted"} <Joined parts={things()} />
      <Show when={props.for}> {props.e.agent ? "to" : "for"} {props.for}</Show><Show when={!props.e.agent}>, proposed by {props.e.proposed_by.map((p) => `@${p}`).join(" and ")}</Show>
    </p>
  );
}

/** Why, with its thread, for who may read it; or, once nothing of it is left, that. */
export function ChangeWhy(props: { e: BookChange }) {
  return (
    <Show when={props.e.undone} fallback={
      <For each={props.e.from.length ? props.e.from : [null]}>{(f) => (
        <p class="small muted rx-why"><SourceMark source={props.e.agent ? "thread" : "email"} /><Show when={f}>{(x) => <span>{x().evidence ? `${x().evidence} ` : "Read in "}<A href={`/t/${x().id}`}>{x().title}</A></span>}</Show></p>
      )}</For>
    }>{(u) => <p class="small muted" role="status">Undone{u().by ? ` by ${mine(u().by) ? "you" : `@${u().by}`}` : ""}. {props.e.agent ? `Nothing else changed, and @${props.e.by} won't add it again from the same evidence.` : props.e.can === "redo" ? "It waits in Needs me again." : ""}</p>}</Show>
  );
}

/** Undo or Redo, whichever can be done now. The page reads the change again, so the button stays where it was pressed,
 *  and keeps the focus: `disabled` would drop it. */
export function ChangeButton(props: { e: BookChange; name: string; busy: boolean; onAct: (e: BookChange) => void }) {
  const what = () => (props.e.can === "redo" ? "Redo" : "Undo");
  return <Show when={props.e.can}><button type="button" class="btn small" aria-disabled={props.busy} aria-label={`${what()} ${props.e.agent ? `@${props.e.by}'s change to` : `what was accepted for`} ${props.name}`} onClick={() => { if (!props.busy) props.onAct(props.e); }}>{what()}</button></Show>;
}
/** Does what a change's button says. Answers with what went wrong, if anything. */
export const act = (e: BookChange): Promise<string> => (e.can === "redo" ? api("email.contacts.redo", { id: e.id }) : api("email.contacts.undo", { id: e.id }, {})).then(() => "", problemText);

const DAYS = 14;
const midnight = (d: Date, back = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - back);
const longDay = (d: Date) => d.toLocaleDateString("en-CA", { weekday: "long", day: "numeric", month: "long" });
const dayOf = (at: string) => { const d = new Date(at), now = new Date(); return d >= midnight(now) ? "Today" : d >= midnight(now, 1) ? "Yesterday" : longDay(d); };

/** How many changes the menu calls new: since the start of yesterday, still there, and not accepted by who is looking. */
export function createNewCount() {
  const [res, { refetch }] = createResource(() => api<News>("email.contacts.changes", {}, undefined, { since: midnight(new Date(), 1).toISOString() }));
  const news = kept(res);
  createEffect(on(changes, (c) => { if (c.n && (c.content || c.config || c.all)) void refetch(); }, { defer: true }));
  return () => news()?.changes.filter((x) => !x.undone && (x.agent || !mine(x.by))).length ?? 0;
}

const SOURCES = { all: "All", email: "Email", thread: "Thread" } as const;
type Source = keyof typeof SOURCES;

/** `/rolodex?view=new`. */
export function WhatsNew() {
  const [res, { refetch }] = createResource(() => api<News>("email.contacts.changes", {}, undefined, { since: `${DAYS}d` }));
  const news = kept(res);
  createEffect(on(changes, (c) => { if (c.n && (c.content || c.config || c.all)) void refetch(); }, { defer: true }));
  const refused = () => res.error instanceof ApiError && res.error.status === 403;
  const [source, setSource] = createSignal<Source>("all");
  const [busy, setBusy] = createSignal("");
  const [err, setErr] = createSignal<{ id: string; text: string } | null>(null);
  const of = (s: Source) => (news()?.changes ?? []).filter((x) => s === "all" || x.agent === (s === "thread"));
  // By ID, so a row stays (and the focus on its button) when it is read again.
  const days = createMemo(() => { const out = new Map<string, string[]>(); for (const x of of(source())) { const d = dayOf(String(x.at)); out.set(d, [...(out.get(d) ?? []), x.id]); } return out; });
  const byId = createMemo(() => new Map((news()?.changes ?? []).map((x) => [x.id, x])));
  const since = () => longDay(new Date(news()!.since));
  const press = async (e: BookChange) => {
    setBusy(e.id);
    setErr(null);
    const wrong = await act(e);
    await refetch();
    setBusy("");
    if (wrong) setErr({ id: e.id, text: wrong });
  };
  return (
    <div class="page docs-page rolodex-page">
      <BackLink href="/rolodex">Rolodex</BackLink>
      <header class="page-head compact-head"><h1>What's new</h1></header>
      <Show when={!refused()} fallback={<div class="empty muted"><h2 class="section-heading">Rolodex is not open to you</h2><p>It is for members who may reply on a channel with an email address, and for administrators.</p></div>}>
        <p class="muted rx-about">What agents wrote about people in the last {DAYS} days. Undo takes back that one change.</p>
        <Show when={res.error}><div class="error" role="alert">What's new could not be {news() ? "refreshed" : "loaded"}: {problemText(res.error)}. <button class="link" onClick={() => void refetch()}>Try again</button></div></Show>
        <Show when={res.loading && !news()}><p class="muted library-note" role="status">Loading what's new…</p></Show>
        <Show when={news()}>
          <div class="rx-whatsnew">
            <Show when={news()!.waiting}>{(n) => <p class="rx-banner rx-proposed small"><Icon name="inbox" /><span>{people(n())} {n() === 1 ? "has" : "have"} changes an agent proposed from outside mail. <A href="/#attention-rolodex">Decide in Needs me</A></span></p>}</Show>
            <Show when={of("all").length}>
              <div class="segmented rx-kinds" role="group" aria-label="Where it came from">
                <For each={Object.keys(SOURCES) as Source[]}>{(s) => <button type="button" aria-pressed={source() === s} onClick={() => setSource(s)}>{SOURCES[s]} <span class="rx-n">{of(s).length}</span></button>}</For>
              </div>
            </Show>
            <Show when={of(source()).length} fallback={
              <div class="library-empty"><p>{of("all").length ? `Nothing from ${SOURCES[source()]} changed since ${since()}.` : `Nothing changed since ${since()}.`}</p>
                <p class="muted small">When an agent adds a tag or a note to someone, it is listed here with its reason, and you can undo it.<Show when={of("all").length}> <button type="button" class="link" onClick={() => setSource("all")}>Show every source</button></Show></p></div>
            }>
              <For each={[...days().keys()]}>{(day, i) => (
                <section class="rx-day" aria-labelledby={`rx-day-${i()}`}>
                  <h2 class="eyebrow-text" id={`rx-day-${i()}`}>{day}</h2>
                  <ol class="rx-news"><For each={days().get(day)}>{(id) => {
                    const e = createMemo<NewChange>((last) => byId().get(id) ?? last!);
                    return (
                      <li class="rx-new" classList={{ "is-undone": !!e().undone }}>
                        <Avatar m={{ handle: (e().agent ? e().by : e().proposed_by[0]) ?? "", kind: "agent" }} small />
                        <div class="rx-new-body">
                          <ChangeText e={e()} for={<A class="rx-name" href={`/rolodex/${e().contact.id}`}>{nameOf(e().contact)}</A>} />
                          <Show when={!e().undone}><For each={e().notes.filter((n) => !n.undone && n.body !== null)}>{(n) => <div class="md rx-quote" innerHTML={markdown(n.body!)} />}</For></Show>
                          <ChangeWhy e={e()} />
                          <Show when={err()?.id === id}><p class="error" role="alert">{err()!.text}</p></Show>
                        </div>
                        <div class="rx-new-side"><When at={e().at} /><ChangeButton e={e()} name={nameOf(e().contact)} busy={!!busy()} onAct={(x) => void press(x)} /></div>
                      </li>
                    );
                  }}</For></ol>
                </section>
              )}</For>
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}

export const When = (props: { at: string | Date }) => <time class="rx-ev-time small muted" dateTime={String(props.at)} title={new Date(props.at).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" })}>{agoText(String(props.at))}</time>;
