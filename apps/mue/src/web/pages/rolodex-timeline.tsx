// What happened with a person, latest first (mue contacts timeline, ADR 0024): the threads they mailed on, one line each
// and never what a mail says, and what was written about them.
import { A } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, Show, type JSX } from "solid-js";
import { api, changes, problemText } from "../api.ts";
import { TIMELINE, type AgentEvent, type BookChange, type ChangeEvent, type MailEvent, type TimelineEvent } from "../../domain/rolodex.ts";
import { Icon } from "../icons.tsx";
import { kept } from "../resource.ts";
import { StateChip } from "./common.tsx";
import { TagText } from "./docs-library.tsx";
import { act, ChangeButton, ChangeText, ChangeWhy, Joined, mine, When } from "./rolodex-changes.tsx";

const LABEL = { all: "All", email: "Email", changes: "Changes" } as const;
type Kind = keyof typeof LABEL;
const PAGE = 40;

/** `onChange`: an agent's change was undone or redone here, so the rest of the page reads the person again. */
export function Timeline(props: { id: string; name: string; onChange: () => unknown }) {
  const [res, { refetch }] = createResource(() => props.id, (id) => api<{ events: TimelineEvent[] }>("email.contacts.timeline", { id }).then((r) => r.events));
  const all = kept(res, () => props.id);
  createEffect(on(changes, (c) => { if (c.n && (c.content || c.config || c.all || all()?.some((e) => e.kind === "email" && c.threads.includes(e.thread.id)))) void refetch(); }, { defer: true }));
  const [show, setShow] = createSignal<Kind>("all");
  const [limit, setLimit] = createSignal(PAGE);
  const of = (k: Kind) => (all() ?? []).filter((e) => k === "all" || k === (e.kind === "agent" ? "changes" : e.kind));
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const press = async (e: BookChange) => {
    setBusy(true);
    setErr(await act(e));
    await Promise.all([refetch(), props.onChange()]);
    setBusy(false);
  };
  /** An agent's change by its ID, so its row and the focus on its button stay when it is read again; the others as they are. */
  const rows = () => of(show()).slice(0, limit()).map((e) => (e.kind === "agent" ? e.id : e));
  return (
    <section class="rx-section" aria-labelledby="person-timeline">
      <div class="rx-section-head"><h2 class="section-heading" id="person-timeline">Timeline</h2></div>
      <Show when={res.error}><div class="error" role="alert">The timeline could not be {all() ? "refreshed" : "loaded"}: {problemText(res.error)}. <button class="link" onClick={() => void refetch()}>Try again</button></div></Show>
      <Show when={all()} fallback={<Show when={!res.error}><p class="muted small rx-none" role="status">Loading…</p></Show>}>
        <Show when={all()!.length} fallback={<p class="muted small rx-none">Nothing yet. Their mail, and what the team writes about them, shows here.</p>}>
          <div class="segmented rx-kinds" role="group" aria-label="Show in the timeline">
            <For each={["all", ...TIMELINE] as const}>{(k) => <button type="button" aria-pressed={show() === k} onClick={() => { setShow(k); setLimit(PAGE); }}>{LABEL[k]}<Show when={k !== "all"}> <span class="rx-n">{of(k).length}</span></Show></button>}</For>
          </div>
          <Show when={of(show()).length} fallback={<p class="muted small rx-none">Nothing under {LABEL[show()]} yet.</p>}>
            <ol class="rx-time"><For each={rows()}>{(e) => {
              if (typeof e !== "string") return e.kind === "email" ? <Mail e={e} name={props.name} /> : <Change e={e} />;
              const x = createMemo<AgentEvent>((last) => (all()?.find((y) => y.kind === "agent" && y.id === e) as AgentEvent | undefined) ?? last!);
              return <Agent e={x()} name={props.name} busy={busy()} onAct={(y) => void press(y)} />;
            }}</For></ol>
            <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
            <Show when={of(show()).length > limit()}><button type="button" class="link small" onClick={() => setLimit(limit() + PAGE)}>Show more ({of(show()).length - limit()} left)</button></Show>
          </Show>
        </Show>
      </Show>
    </section>
  );
}

const Row = (props: { icon: "send" | "person" | "bot"; at: string | Date; undone?: boolean; side?: JSX.Element; children: JSX.Element }) => (
  <li class="rx-ev" classList={{ "is-undone": !!props.undone, "is-agent": props.icon === "bot" }}>
    <span class="rx-ev-mark" aria-hidden="true"><Icon name={props.icon} /></span>
    <div class="rx-ev-body">{props.children}</div>
    <div class="rx-ev-side">{props.side}<When at={props.at} /></div>
  </li>
);

function Mail(props: { e: MailEvent; name: string }) {
  const from = () => (props.e.from === null ? props.name : mine(props.e.from) ? "you" : `@${props.e.from}`);
  return (
    <Row icon="send" at={props.e.at}>
      <p><A class="rx-ev-title" href={`/t/${props.e.thread.id}${props.e.message ? `#mail-${props.e.message}` : ""}`}>{props.e.thread.title}</A> <span class="muted">{props.e.mails === 1 ? `mail from ${from()}` : `${props.e.mails} mails, last from ${from()}`}</span></p>
      <p class="small muted rx-ev-meta">
        <StateChip state={props.e.thread.state} />
        <Show when={props.e.follow_up}>{(f) => <span class="chip rx-follow" classList={{ "st-failed": f() === "due" }}><Icon name="clock" />{f() === "due" ? "Follow-up due" : "Follow-up waiting"}</span>}</Show>
        <span>#{props.e.thread.channel_path}</span>
        <Show when={props.e.flagged}><span>not on this thread</span></Show>
      </p>
    </Row>
  );
}

/** What an agent wrote, or someone accepted from one: why, and what takes it back. */
const Agent = (props: { e: AgentEvent; name: string; busy: boolean; onAct: (e: BookChange) => void }) => (
  <Row icon={props.e.agent ? "bot" : "person"} at={props.e.at} undone={!!props.e.undone} side={<ChangeButton e={props.e} name={props.name} busy={props.busy} onAct={props.onAct} />}><ChangeText e={props.e} /><ChangeWhy e={props.e} /></Row>
);

const chips = (tags: readonly string[]) => tags.map((t) => () => <span class="chip facet-tag rx-inline"><TagText tag={t} /></span>);

function Change(props: { e: ChangeEvent }) {
  const did = () => [
    ...(props.e.person ? [() => <>added them by hand</>] : []),
    ...(props.e.added.length ? [() => <>added <Joined parts={chips(props.e.added)} /></>] : []),
    ...(props.e.removed.length ? [() => <>took off <Joined parts={chips(props.e.removed)} /></>] : []),
    ...(props.e.summary ? [() => <>{props.e.summary} the summary</>] : []),
  ];
  return (
    <Row icon="person" at={props.e.at}>
      <p><Show when={props.e.by} fallback={<>Kept from the old contact book: <Joined parts={[...chips(props.e.added), ...(props.e.summary ? [() => <>the summary</>] : [])]} /></>}>
        {(by) => <><span class="strong">{mine(by()) ? "You" : `@${by()}`}</span> <Joined parts={did()} /></>}
      </Show></p>
    </Row>
  );
}
