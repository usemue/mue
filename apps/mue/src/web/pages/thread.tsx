import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show, type JSX, type ResourceFetcherInfo } from "solid-js";
import { ago, api, changes, draft, problemText, reconciled } from "../api.ts";
import { quickDone, retryBody } from "../select-mode.ts";
import { markdown } from "../markdown.ts";
import { Icon } from "../icons.tsx";
import { drafts, protectDraft, protectDrafts, storeScope } from "../unsaved.ts";
import { messageKey, type MessageDraft } from "../edit-drafts.ts";
import { firstUnread, visibleMessages } from "../message-window.ts";
import { kept } from "../resource.ts";
import { me, setConversation } from "../store.ts";
import { failReason } from "../../domain/fail-reason.ts";
import { modelOf, type OptionChanges, parseRunKey, RUN_LAYER, type RunOption, type RunOptions, withOptions } from "../../domain/run-key.ts";
import { OptionFields, optionRows, RerouteChanges, rerouteWhen, type RerouteView } from "./reroute.tsx";
import { loadThread, WHOLE } from "../thread-load.ts";
import { endedNow, stillShowing } from "../thread-state.ts";
import { ActionMenu, Avatar, avatarStyle, Backstop, Empty, exitIcon, LoadError, StateChip, ThreadRow } from "./common.tsx";
import { AskCard } from "./inbox.tsx";
import { AttachBar, attachments, MessageFiles } from "../files.tsx";
import { canReadAloud, Dictate, readAloud } from "../voice.tsx";
import { withDictation } from "../speech.ts";
import { emailOnly, weave, whenText, type TimelineItem } from "../email.ts";
import { Composer, createThreadEmail, DraftCard, EmailHead, FollowUpRow, InboundCard, ReopenRow, reveal, SentCard, type ThreadEmailView } from "./email.tsx";
import { PreviewCard } from "./previews.tsx";
import { createPersonCards, PersonCardLayer, SenderLine, SenderName } from "./person-card.tsx";
import { createHuddle, DigestTag, HuddleLayout, MessageSwarmTools, PostBar, SwarmPanel } from "./swarm.tsx";

interface FieldSpec { type: string; required?: boolean; values?: string[] }
interface Successor { id?: string; channel: string; body?: string; count?: string; start?: string; from_task?: string; ask?: { pattern: string } }
interface Exit {
  name: string;
  kind: "settle" | "wait" | "fail";
  description?: string;
  summary?: { required?: boolean };
  fields?: Record<string, FieldSpec>;
  reason?: { required?: boolean };
  ask?: { pattern: string };
  until?: { resume?: boolean; duration?: string };
  learning?: "optional" | "required";
  task?: "done" | "dropped";
  create?: Successor[];
}

const options = (s: string) => s.split(",").map((o) => o.trim()).filter(Boolean);

/** The settle form: pick a transition, then fill what that exit asks for. Lives in the dock's sheet. */
function SettleForm(props: { threadId: string; exits: Exit[]; onStart: () => unknown; onDone: (res: unknown, start: unknown) => unknown; onClose: () => void; expose: (close: () => boolean) => void }) {
  const labelFor = (e: Exit) => {
    if (e.name === "task_done" && e.kind === "settle" && e.task === "done") return "Complete task";
    if (e.name === "task_dropped" && e.kind === "settle" && e.task === "dropped") return "Remove task";
    if (e.name === "question" && e.kind === "wait" && e.ask?.pattern === "question") return "Ask a question";
    if (e.kind === "settle") {
      if (e.name === "decided") return "Record decision";
      if (e.name === "done") return "Complete work";
      if (e.name === "dropped") return "Close this step";
    }
    return e.name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  };
  const effectFor = (e: Exit) => {
    if (e.kind === "fail") return "Marks this step as failed";
    if (e.kind === "wait") return e.ask ? "Waits for an answer" : "Pauses this step";
    if (e.task === "done") return "Advances project work, if linked";
    if (e.task === "dropped") return "Removes project work, if linked";
    if (e.name === "decided") return "Records the agreed decision";
    if (e.create?.length) return "Can start follow-up work";
    if (e.name === "dropped") return "Closes without a decision";
    return "Finishes this step";
  };
  let error: HTMLDivElement | undefined;
  let details: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  const [pick, setPick] = createSignal<string>("");
  const exit = createMemo(() => props.exits.find((e) => e.name === pick()));
  const [summary, setSummary] = createSignal("");
  const [reason, setReason] = createSignal("");
  const [learning, setLearning] = createSignal("");
  const [fields, setFields] = createSignal<Record<string, string>>({});
  const [bodies, setBodies] = createSignal<Record<string, string>>({});
  const [asks, setAsks] = createSignal<Record<string, { body: string; options: string }>>({});
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const dirty = () => !!pick() && !!(summary() || reason() || learning() || Object.values(fields()).some(Boolean) || Object.values(bodies()).some(Boolean) || Object.values(asks()).some((a) => a.body || a.options));
  protectDraft(dirty, (to, from) => to.pathname !== from.pathname);
  const mayDiscard = () => !dirty() || confirm("Discard your unsaved work update?");
  const cancel = () => {
    if (busy() || !mayDiscard()) return;
    setPick("");
    requestAnimationFrame(() => { trigger?.focus({ preventScroll: true }); trigger?.scrollIntoView({ block: "nearest" }); });
  };
  // Closing the sheet keeps a half-written update unless the person agrees to drop it.
  const close = () => {
    if (busy() || !mayDiscard()) return false;
    props.onClose();
    return true;
  };
  props.expose(close);
  onCleanup(() => props.expose(() => true));
  // Switching exits starts clean: fields of another exit would be refused.
  createEffect(on(pick, () => {
    setSummary("");
    setReason("");
    setLearning("");
    setFields({});
    setBodies({});
    setAsks({});
    setErr("");
  }, { defer: true }));
  const sid = (s: Successor, i: number) => s.id ?? `s${i}`;
  const askFor = (k: string) => asks()[k] ?? { body: "", options: "" };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy()) return;
    const x = exit();
    if (!x) return;
    setBusy(true);
    setErr("");
    const b: Record<string, string | string[]> = {};
    const successorAsks: Record<string, { body: string; options: string[] }> = {};
    for (const [i, s] of (x.create ?? []).entries()) {
      const k = sid(s, i);
      if (s.from_task) continue;
      const v = bodies()[k] ?? "";
      b[k] = s.count === "0..n" ? v.split(/\n-{3,}\n/).map((p) => p.trim()).filter(Boolean) : v;
      if (s.start === "waiting") successorAsks[k] = { body: askFor(k).body, options: options(askFor(k).options) };
    }
    try {
      const start = props.onStart();
      const res = await api("threads.exit", { id: props.threadId }, {
        exit: x.name,
        summary: summary() || null,
        fields: Object.fromEntries(Object.entries(fields()).filter(([, v]) => v !== "")),
        bodies: b,
        asks: successorAsks,
        reason: reason() || null,
        learning: learning().trim() ? { body: learning() } : null,
        ask: x.ask ? { body: askFor("_").body, options: options(askFor("_").options) } : null,
      });
      setPick("");
      await props.onDone(res, start);
    } catch (x2) {
      setErr(problemText(x2));
      requestAnimationFrame(() => error?.focus());
    } finally {
      setBusy(false);
    }
  };

  const AskInputs = (p: { k: string; label: string; pattern: string | undefined }) => (
    <>
      <label>{p.label} (required)<textarea required rows={2} value={askFor(p.k).body} onInput={(e) => setAsks({ ...asks(), [p.k]: { ...askFor(p.k), body: e.currentTarget.value } })} /></label>
      <label>Options <span class="muted small">{p.pattern === "question" ? "optional, up to 5" : "2–5"}, comma-separated</span><input value={askFor(p.k).options} onInput={(e) => setAsks({ ...asks(), [p.k]: { ...askFor(p.k), options: e.currentTarget.value } })} /></label>
    </>
  );

  return (
    <form id="thread-next-step" class="settle" aria-busy={busy()} onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape" && !busy()) { e.preventDefault(); if (pick()) cancel(); else close(); } }}>
      <fieldset class="workflow-fields" disabled={busy()}>
      <legend class="settle-title">Finish this step</legend>
      <button type="button" class="btn ghost icon-btn settle-close" aria-label="Close finish step" onClick={close}><Icon name="close" /></button>
      <p class="muted small settle-hint">Pick an exit, then confirm the details.</p>
      <div class="workflow-options">
        <For each={props.exits}>{(e) => {
          const drops = e.name === "dropped" || e.task === "dropped";
          return <button type="button" class={`btn exit-tile ${pick() === e.name ? "primary" : ""} k-${e.kind} ${drops ? "drops" : ""}`} aria-pressed={pick() === e.name} onClick={(event) => { if (pick() === e.name) return cancel(); if (!mayDiscard()) return; trigger = event.currentTarget; setPick(e.name); queueMicrotask(() => (details?.querySelector<HTMLElement>("[required]") ?? details?.querySelector<HTMLElement>("textarea, input, select"))?.focus()); }} title={e.description}><Icon name={exitIcon(e.kind, !!e.create?.length && e.create.every((s) => s.channel === "."), drops)} /><span class="exit-tile-text"><span class="strong">{labelFor(e)}</span><span class="small">{effectFor(e)}</span></span></button>;
        }}</For>
      </div>
      <Show when={exit()}>{(x) => (
        <div ref={details}>
          <Show when={x().description}><div class="muted small">{x().description}</div></Show>
          <Show when={x().kind !== "fail"}>
            <label>Summary{x().summary?.required ? " (required)" : ""}<textarea required={x().summary?.required} rows={3} value={summary()} onInput={(e) => setSummary(e.currentTarget.value)} /></label>
          </Show>
          <Show when={x().kind === "fail"}>
            <label>Reason{x().reason?.required !== false ? " (required)" : ""}<input required={x().reason?.required !== false} value={reason()} onInput={(e) => setReason(e.currentTarget.value)} /></label>
          </Show>
          <For each={Object.entries(x().fields ?? {})}>{([name, f]) => (
            <label>{name}{f.required ? " (required)" : ""} <span class="muted small">{f.type}</span>
              <Show when={f.type === "enum"} fallback={
                <Show when={f.type === "markdown"} fallback={<input required={f.required} value={fields()[name] ?? ""} onInput={(e) => setFields({ ...fields(), [name]: e.currentTarget.value })} />}>
                  <textarea required={f.required} rows={4} value={fields()[name] ?? ""} onInput={(e) => setFields({ ...fields(), [name]: e.currentTarget.value })} />
                </Show>
              }>
                <select required={f.required} value={fields()[name] ?? ""} onChange={(e) => setFields({ ...fields(), [name]: e.currentTarget.value })}>
                  <option value="">—</option>
                  <For each={f.values ?? []}>{(v) => <option value={v}>{v}</option>}</For>
                </select>
              </Show>
            </label>
          )}</For>
          <For each={x().create ?? []}>{(s, i) => (
            <Show when={!s.from_task} fallback={<div class="muted small">For project work, starts the next available task in {s.channel === "." ? "this channel" : s.channel}. If no task is available, no new conversation is created.</div>}>
              <label>→ {s.channel} ({sid(s, i())}){s.body === "required" && s.count !== "0..n" ? " (required)" : ""}
                <Show when={s.count === "0..n"}><span class="muted small"> one per part, separated by a line of ---</span></Show>
                <textarea required={s.body === "required" && s.count !== "0..n"} rows={3} value={bodies()[sid(s, i())] ?? ""} onInput={(e) => setBodies({ ...bodies(), [sid(s, i())]: e.currentTarget.value })} />
              </label>
              <Show when={s.start === "waiting"}><AskInputs k={sid(s, i())} label={`Question for ${sid(s, i())}`} pattern={s.ask?.pattern} /></Show>
            </Show>
          )}</For>
          <Show when={x().ask}><AskInputs k="_" label="Question" pattern={x().ask?.pattern} /></Show>
          <Show when={x().learning}>
            <label>Learning{x().learning === "required" ? " (required)" : ""} <span class="muted small">first line is the title</span><textarea required={x().learning === "required"} rows={3} value={learning()} onInput={(e) => setLearning(e.currentTarget.value)} /></label>
          </Show>
          <Show when={x().until}><div class="muted small">Waits {x().until!.resume ? "for an explicit resume" : ""}{x().until!.duration ? ` up to ${x().until!.duration}` : ""}.</div></Show>
          <div class="actions"><button class="btn primary" disabled={busy()}>{busy() ? "Updating…" : `Confirm: ${labelFor(x())}`}</button><button type="button" class="btn ghost" onClick={cancel}>Cancel update</button></div>
        </div>
      )}</Show>
      </fieldset>
      <Show when={err()}><div ref={error} class="error" role="alert" tabIndex={-1}>{err()}</div></Show>
    </form>
  );
}

/** Which messages show their author and time: compact runs repeat them after ten messages or five minutes. */
export function headsOf(msgs: any[], unread: string | null): boolean[] {
  let start = 0;
  return msgs.map((m: any, i: number) => {
    const prev = msgs[i - 1];
    const first = msgs[start];
    const head = !prev || prev.author.handle !== m.author.handle || m.kind !== "post" || prev.kind !== "post"
      || m.id === unread || i - start >= 10 || Math.abs(Date.parse(m.created_at) - Date.parse(first.created_at)) > 300_000;
    if (head) start = i;
    return head;
  });
}

/**
 * One message. Its edit is a draft in the store (`msg:<thread>:<message>`), not component state: a refetch, the row
 * leaving the message window or a boundary reset remounts the row and the edit comes back. The page's guard decides
 * when a navigation leaves it; the row registers nothing. `onOpen` runs when you open an edit (the project page pins
 * its view then); `note` labels a row pinned outside the window.
 */
export function Message(props: { m: any; thread: string; head: boolean; onSaved: () => void; onOpen?: () => void; note?: string | undefined; /** Yours: a chat view sets it apart. */ own?: boolean; /** Offers Read aloud (where the browser can). */ speak?: boolean; /** Above the body (a swarm digest's tag). */ tag?: JSX.Element; /** Extra message actions. */ tools?: JSX.Element }) {
  const outcome = createMemo(() => props.m.kind === "exit" ? props.m.body.match(/^\*\*Exit `([^`\n]+)`\*\* \((settled|waiting|failed)\)(?:\n|$)/) : null);
  const [revealed, setRevealed] = createSignal(false);
  const key = () => messageKey(props.thread, props.m.id);
  const edit = () => drafts.get<MessageDraft>(key());
  const editing = () => !!edit();
  const saving = () => !!edit()?.saving;
  const text = () => edit()?.value.text ?? "";
  const dirty = () => !!edit() && edit()!.value.text !== edit()!.value.original;
  let editButton: HTMLButtonElement | undefined;
  // Only your own Edit click focuses the editor; a restored one leaves focus, caret and scroll alone.
  let focusOnMount = false;
  const close = () => queueMicrotask(() => editButton?.focus());
  const open = () => {
    focusOnMount = true;
    drafts.open<MessageDraft>(key(), { kind: "msg", original: props.m.body, text: props.m.body, row: props.m });
    props.onOpen?.();
  };
  const cancel = () => {
    if (saving() || (dirty() && !confirm("Discard your unsaved message changes?"))) return;
    drafts.discard(key());
    close();
  };
  const save = async () => {
    const body = text();
    const id = edit()?.value.row.id ?? props.m.id;
    const ticket = drafts.beginSave(key());
    if (!ticket) return;
    try {
      await api("messages.edit", { id }, { body });
      if (!drafts.finishSave(ticket)) return;
      close();
      props.onSaved();
    } catch (e) {
      drafts.finishSave(ticket, problemText(e));
    }
  };
  return (
    <div class={`msg k-${props.m.kind} ${props.m.trust === "untrusted" ? "untrusted" : ""} ${props.head || props.note ? "" : "cont"}${props.own ? " own" : ""}`} data-id={props.m.id} onFocus={(e) => { if (e.target === e.currentTarget) setRevealed(true); }} onKeyDown={(e) => { if (e.key === "Escape" && editing() && !saving()) { e.preventDefault(); cancel(); } }}>
      <Show when={props.note}><p class="muted small msg-pinned-note">{props.note}</p></Show>
      <Show when={props.head || props.note || editing() || revealed()}>
        <div class="msg-head">
          <span class={`avatar msg-avatar avatar-${props.m.author.kind}`} style={props.m.author.kind === "member" || props.m.author.kind === "human" ? avatarStyle(props.m.author.handle) : undefined} aria-hidden="true">{props.m.author.kind === "agent" ? <Icon name="bot" /> : props.m.author.handle.slice(0, 2).toUpperCase()}</span>
          <span class={`strong author-${props.m.author.kind}`}>@{props.m.author.handle}</span>
          <Show when={props.m.author.kind === "agent"}><span class="role-tag">Agent</span></Show>
          <Show when={props.m.via}><span class="muted small">via {props.m.via}</span></Show>
          <span class="muted small">{ago(props.m.created_at)}</span>
          <Show when={props.m.trust === "untrusted"}><span class="chip st-failed">untrusted</span></Show>
        </div>
      </Show>
      <Show when={editing()} fallback={
        <div class="msg-body">
          {props.tag}
          <Show when={outcome()}>{(o) => <div class="chips"><StateChip state={o()[2]} /><Show when={o()[1] !== "done" || o()[2] !== "settled"}><span class="strong">Outcome: {o()[1].replace(/_/g, " ")}</span></Show></div>}</Show>
          <div class="md" innerHTML={markdown(outcome() ? props.m.body.slice(outcome()![0].length) : props.m.body)} />
          <MessageFiles files={props.m.files} />
          <span class="msg-tools">
            <Show when={props.m.edited_at}><span class="muted small">edited</span></Show>
            <Show when={props.speak && canReadAloud()}><button class="link small" aria-label={`Read aloud the message from @${props.m.author.handle}`} title="Read aloud" onClick={() => readAloud(props.m.body)}><Icon name="volume" /></button></Show>
            {props.tools}
            <Show when={props.m.can_edit}><button ref={editButton} class="link small" aria-label={`Edit your message from ${new Date(props.m.created_at).toLocaleString()}`} onClick={open}>Edit</button></Show>
          </span>
        </div>
      }>
        <textarea ref={(el) => { if (focusOnMount) { focusOnMount = false; queueMicrotask(() => el.focus()); } }} aria-label="Edit message" readOnly={saving()} rows={4} value={text()} onInput={(e) => drafts.update<MessageDraft>(key(), { text: e.currentTarget.value })} />
        <div class="actions"><button class="btn primary" disabled={saving() || !dirty() || !text().trim()} onClick={save}>{saving() ? "Saving…" : "Save"}</button><button class="btn ghost" disabled={saving()} onClick={cancel}>Cancel</button></div>
        <Show when={edit()?.error}><div class="error" role="alert">{edit()!.error}</div></Show>
      </Show>
    </div>
  );
}

/**
 * Why a ready thread is (not) being picked up, and what holds a staged run back (`mue why`). Keyed on
 * the thread's pinned revision too: a re-pin (from here, the menu or elsewhere) refreshes an open panel.
 */
function WhyPanel(props: { id: string; rev: number; onRepin?: (() => Promise<unknown>) | undefined }) {
  const [open, setOpen] = createSignal(false);
  // A string key: a page reload on the same revision does not refetch it.
  const whyKey = () => (open() ? `${props.id}@${props.rev}` : null);
  const [whyRes] = createResource(whyKey, () => api("threads.why", { id: props.id }));
  const why = kept(whyRes, whyKey);
  return (
    <div class="small why">
      <button class="link small why-toggle" onClick={() => setOpen(!open())}>{open() ? "Hide why" : "Why isn't this running?"}</button>
      <Show when={open() && whyRes.error}><span class="error">{problemText(whyRes.error)}</span></Show>
      <Show when={open() && why()}>{(w) => (
        <div class="card note">
          <Show when={w().run}>{(r) => (
            <>
              <div class="strong">Staged to run {r().mode} for @{r().for}</div>
              <For each={r().blockers} fallback={<div class="ok" role="status">✓ @{r().for} takes it on its next offer</div>}>{(b: string) => <div>✗ {b}</div>}</For>
            </>
          )}</Show>
          <Show when={w().layer}>{(l) => <RunChoice layer={l()} />}</Show>
          <Show when={w().environment}>{(e) => <div>Environment <code>{e().name}</code>, {e().hash ? <>pinned definition <code>{e().hash.slice(0, 12)}</code></> : "not defined in the pinned configuration"}<For each={e().on}>{(x: { agent: string; state: string }) => <div>@{x.agent}: {x.state}</div>}</For></div>}</Show>
          <Show when={w().reroute}>{(r) => <RerouteNote reroute={r()} />}</Show>
          <For each={w().candidates}>{(c: string) => <div class="ok" role="status">✓ {c}</div>}</For>
          <For each={w().reasons}>{(r: string) => <div>✗ {r}</div>}</For>
          <Show when={w().humans.length}><div class="muted">People who can claim it: {w().humans.map((h: string) => `@${h}`).join(" ")}</div></Show>
          <Show when={w().repin && props.onRepin}>
            <div><button class="link small" onClick={() => void props.onRepin!()}>Re-pin to active configuration</button></div>
          </Show>
        </div>
      )}</Show>
    </div>
  );
}

const RUN_MODES = [
  { mode: "now", label: "Run now", hint: "Starts at once, even when the agent is busy" },
  { mode: "next", label: "Run next", hint: "Ahead of the agent's queue, when a slot frees" },
  { mode: "last", label: "Run last", hint: "After everything else in the agent's queue" },
] as const;

/** Run a thread with an agent (`mue run`): you, your reports, or any agent as a channel admin. */
function RunPanel(props: { targets: string[]; busy: boolean; onRun: (agent: string, mode: string) => void; onClose: () => void }) {
  const mine = () => me()?.member.handle;
  const [agent, setAgent] = createSignal(props.targets.includes(mine() ?? "") ? mine()! : props.targets[0]!);
  return (
    <div class="card run-panel" role="group" aria-label="Run this thread">
      <label>Agent<select disabled={props.busy} value={agent()} onChange={(e) => setAgent(e.currentTarget.value)}>
        <For each={props.targets}>{(h) => <option value={h}>@{h}</option>}</For>
      </select></label>
      <div class="options">
        <For each={RUN_MODES}>{(m) => <button class={`btn small ${m.mode === "next" ? "primary" : ""}`} disabled={props.busy} title={m.hint} onClick={() => props.onRun(agent(), m.mode)}>{m.label}</button>}</For>
        <button class="btn ghost small" onClick={props.onClose}>Close</button>
      </div>
      <p class="muted small">Next keeps the agent's queue moving; now starts even when it is busy.</p>
    </div>
  );
}

/** The run in effect and the layer that chose it (ADR 0023), as `threadDetail.run_layer` and `why` answer it. */
interface RunLayerView { key: string; options: RunOptions; layer: string; workspace: string; channel_run: string; channel_options: RunOptions; by: string | null; ended?: boolean; skipped: { key: string; options?: RunOptions; why: string } | null }

function RunChoice(props: { layer: RunLayerView }) {
  const l = () => props.layer;
  return (
    <>
      <div>Runs <code>{l().key}</code>{withOptions(l().options)} in {l().workspace}, chosen by {RUN_LAYER[l().layer]}{l().by ? `, set by @${l().by}` : ""}{l().key !== l().channel_run ? <>; the channel runs <code>{l().channel_run}</code>{withOptions(l().channel_options)}</> : ""}</div>
      <Show when={l().skipped}>{(s) => <div>The lineage's override <code>{s().key}</code>{withOptions(s().options ?? {})} does not apply: {s().why}</div>}</Show>
    </>
  );
}

/** The channel's reroute this thread runs under (ADR 0023): who set it, and what it changed. */
function RerouteNote(props: { reroute: RerouteView }) {
  return <div>#{props.reroute.channel.path} rerouted {rerouteWhen(props.reroute)}: {props.reroute.reason}<RerouteChanges changes={props.reroute.changes} prompt={props.reroute.prompt ?? props.reroute.prompt_add} /></div>;
}

/** Put another whole run on this thread, or on its lineage's later steps too, or change its run's options alone (`mue override`, ADR 0023). */
function OverridePanel(props: { layer: RunLayerView; offers: string[]; options: Record<string, RunOption[]>; claimed: boolean; busy: boolean; onSet: (run: string, options: OptionChanges, lineage: boolean) => void; onClear: (lineage: boolean) => void; onClose: () => void }) {
  const [run, setRun] = createSignal("");
  const [options, setOptions] = createSignal<OptionChanges>({});
  const [lineage, setLineage] = createSignal(false);
  // Options alone change the run this thread has; its later steps may run other models, so for those a run is named.
  const steps = () => props.claimed || lineage();
  const base = (): RunOptions => (!run() ? props.layer.options : modelOf(run()) === modelOf(props.layer.channel_run) ? props.layer.channel_options : {});
  const rows = createMemo(() => (steps() && !run() ? [] : optionRows(props.options[modelOf(run() || props.layer.key)] ?? [], base())));
  const changed = () => Object.fromEntries(Object.entries(options()).filter(([id]) => rows().some((o) => o.id === id)));
  return (
    <div class="card run-panel" role="group" aria-label="Override this thread's run">
      <label>Run<select disabled={props.busy || !props.offers.length} value={run()} onChange={(e) => { setRun(e.currentTarget.value); setOptions({}); }}>
        <option value="">{!props.offers.length ? "No agent offers one" : rows().length ? `As it is: ${props.layer.key}` : "Choose a run…"}</option>
        <For each={props.offers}>{(k) => <option value={k}>{k}</option>}</For>
      </select></label>
      <OptionFields rows={rows()} base={base()} keeps={run() ? "The channel's" : "As it is"} disabled={props.busy} changes={options()} onChange={setOptions} />
      <label class="check"><input type="checkbox" disabled={props.busy || props.claimed} checked={steps()} onChange={(e) => setLineage(e.currentTarget.checked)} />Its lineage's later steps too</label>
      <div class="options">
        <button class="btn small primary" disabled={props.busy || (!run() && !Object.keys(changed()).length)} onClick={() => props.onSet(run(), changed(), steps())}>Override</button>
        <Show when={props.layer.layer === "thread" && !props.claimed}><button class="btn small" disabled={props.busy} onClick={() => props.onClear(false)}>Clear this thread's</button></Show>
        <Show when={(props.layer.layer === "lineage" && !props.layer.ended) || props.layer.skipped}><button class="btn small" disabled={props.busy} onClick={() => props.onClear(true)}>Clear the lineage's</button></Show>
        <button class="btn ghost small" onClick={props.onClose}>Close</button>
      </div>
      <p class="muted small">{props.claimed ? "This thread is being worked, so it keeps its run; the steps after it change." : "Each later step is judged again in its own channel."} {steps() && !run() ? "Name a run to set options for the later steps, which may run other models. " : ""}The workspace, permissions and budget stay the channel's.</p>
    </div>
  );
}

/** Record a learning from this thread (`mue learn --thread`): a document under learnings/ that names the thread. */
function LearnPanel(props: { thread: string; onClose: () => void }) {
  const [title, setTitle] = createSignal("");
  const [body, setBody] = createSignal("");
  const [tags, setTags] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const [saved, setSaved] = createSignal<string | null>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (saving() || !title().trim() || !body().trim()) return;
    setSaving(true);
    setError("");
    try {
      const r = await api<{ path: string }>("learn", {}, { title: title().trim(), body: body(), tags: tags().split(",").map((t) => t.trim()).filter(Boolean), thread_id: props.thread });
      setSaved(r.path);
    } catch (err) {
      setError(problemText(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form class="card learn-panel" aria-label="Record a learning" onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape" && !saving()) { e.preventDefault(); props.onClose(); } }}>
      <Show when={!saved()} fallback={<p class="ok" role="status">Learning recorded: <A href={`/docs?path=${encodeURIComponent(saved()!)}`}>{saved()}</A></p>}>
        <label>Title<input required readOnly={saving()} value={title()} onInput={(e) => setTitle(e.currentTarget.value)} ref={(el) => queueMicrotask(() => el.focus())} /></label>
        <label>What was learned<textarea required readOnly={saving()} rows={4} value={body()} onInput={(e) => setBody(e.currentTarget.value)} /></label>
        <label>Tags <span class="muted small">comma-separated, optional</span><input readOnly={saving()} value={tags()} onInput={(e) => setTags(e.currentTarget.value)} /></label>
        <Show when={error()}><div class="error" role="alert">{error()}</div></Show>
      </Show>
      <div class="options">
        <Show when={!saved()}><button class="btn primary small" disabled={saving() || !title().trim() || !body().trim()}>{saving() ? "Recording…" : "Record learning"}</button></Show>
        <button type="button" class="btn ghost small" disabled={saving()} onClick={props.onClose}>Close</button>
      </div>
      <Show when={!saved()}><p class="muted small">Saved as a document under learnings/, linked to this thread. From the CLI: <code>mue learn --thread {props.thread} --title "…" --body @file</code></p></Show>
    </form>
  );
}

export function ThreadPage() {
  const params = useParams();
  const [sp] = useSearchParams();
  const id = () => params["id"] ?? "";
  const before = () => typeof sp["before"] === "string" ? sp["before"] : undefined;
  onCleanup(() => speechSynthesis?.cancel());
  const [res, { refetch }] = createResource(() => [id(), before()] as const, ([id, before], { value, refetching }: ResourceFetcherInfo<any>) => loadThread(id, value, { before, whole: refetching === WHOLE }));
  // The reconciled store lives in the page body, outside the view's backstop: a reset keeps the same row objects. It
  // holds this thread and window only: another one's data never shows (or takes actions) under this URL.
  const data = reconciled(res, () => `${id()} ${before() ?? ""}`);
  // Message edits are drafts in the store; a page or `?before=` change leaves them (and discards them once it commits).
  protectDrafts(storeScope((key) => key.startsWith(`msg:${id()}:`), () => (to, from) => to.pathname !== from.pathname || to.searchParams.get("before") !== from.searchParams.get("before")));
  // An open edit whose message left the latest window stays on screen, as the same row.
  const messageRows = createMemo(() => {
    const d = data();
    if (!d) return { rows: [] as any[], pinned: 0 };
    return visibleMessages({ thread: d.thread.id, messages: d.messages }, drafts.list(`msg:${d.thread.id}:`).map((e) => ({ thread: d.thread.id, row: (e.value as MessageDraft<any>).row })));
  });
  createEffect(() => { const thread = data()?.thread; setConversation(thread ? { channel: thread.channel_path, title: thread.title } : null); });
  onCleanup(() => setConversation(null));
  createEffect(on(changes, (c) => c.n && (c.all || c.threads.includes(params["id"] ?? "") || (c.ops && c.channels.includes(data()?.channel.id))) && refetch(c.all ? WHOLE : true), { defer: true }));
  const huddle = createHuddle(id);
  // A huddle with a live swarm is worked by its seats, not taken: no Move to ready, why, or Take work.
  const canClaim = () => !!data()?.can.claim && !huddle.live();
  const reply = createMemo(() => draft(`reply:${id()}`));
  // Email in the timeline (ADR 0019, P2a): mail, drafts and follow-up rows woven among the posts in time order.
  const email = createThreadEmail(id, () => data()?.email as ThreadEmailView | null | undefined);
  // A sender's name opens who they are, from Rolodex (ADR 0024).
  const cards = createPersonCards(id, data);
  createEffect(on(id, () => { email.close(); email.setFilter("all"); email.setNotice(""); }, { defer: true }));
  const timeline = createMemo(() => {
    const d = data();
    const rows = messageRows().rows;
    if (!d?.email) return { items: rows.map((m: any): TimelineItem<any> => ({ kind: "message", m })), hidden: 0 };
    const items = weave(rows, email.drafts(), !!d.older || !!before());
    return email.filter() === "email" ? emailOnly(items, d.email.inbound) : { items, hidden: 0 };
  });
  const itemKey = (x: TimelineItem<any>) => (x.kind === "message" ? `m:${x.m.id}` : `${x.kind === "draft" ? "d" : "f"}:${x.d.id}`);
  const timelineKeys = createMemo(() => timeline().items.map(itemKey));
  const timelineBy = createMemo(() => new Map(timeline().items.map((x) => [itemKey(x), x])));
  const mails = () => {
    const v = data()?.email;
    return v ? Object.keys(v.inbound).length + Object.keys(v.sent).length + email.drafts().filter((x) => x.state !== "sent" && x.state !== "discarded").length : 0;
  };
  /** The composer's subject: the reply's to the last mail a correspondent sent, else the last sent, else the title. */
  const replySubject = () => {
    const d = data();
    const v = d?.email;
    const last = [...(d?.messages ?? [])].reverse().map((m: any) => (v?.inbound[m.id] && !v.inbound[m.id].not_participant ? v.inbound[m.id].subject : v?.sent[m.id]?.subject)).find((x: string | undefined) => x);
    const subject = (last ?? d?.thread.title ?? "") as string;
    return (/^re:/i.test(subject) ? subject : `Re: ${subject}`).slice(0, 300);
  };
  // A `#mail-<id>` link (Needs me's Open draft, a chip) scrolls to that card once it is on the page.
  let revealed = "";
  createEffect(() => {
    const hash = location.hash;
    if (!data() || !hash.startsWith("#mail-") || revealed === `${id()}${hash}`) return;
    revealed = `${id()}${hash}`;
    reveal(hash.slice("#mail-".length));
  });
  const [resume, setResume] = createSignal(false);
  // Files for the next reply (ADR 0011): a thread's own, dropped when another thread opens.
  const att = attachments(() => ({ thread: id() }));
  createEffect(on(() => params["id"], () => att.clear(), { defer: true }));
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [answerNotice, setAnswerNotice] = createSignal("");
  let heading: HTMLHeadingElement | undefined;
  let loadRetry: HTMLButtonElement | undefined;
  // Project tags (ADR 0009): the projects you can read and could add, fetched once you may tag.
  const tagKey = () => (data()?.can?.tag ? id() : null);
  const [tagOptionsRes, { refetch: refetchTagOptions }] = createResource(tagKey, () => api("projects.list"));
  const tagOptions = kept(tagOptionsRes, tagKey);
  const retry = () => Promise.allSettled([refetch(), ...(tagOptionsRes.error ? [refetchTagOptions()] : [])]);
  const [tagPick, setTagPick] = createSignal("");
  const untagged = () => (tagOptions() ?? []).filter((p: any) => !data()?.projects.some((x: any) => x.slug === p.slug));
  let replyInput: HTMLTextAreaElement | undefined;
  let conversation: HTMLDivElement | undefined;
  let historyNavigation: HTMLElement | undefined;
  let historyOrigin: Element | null = null;
  const [focusHistory, setFocusHistory] = createSignal(false);
  createEffect(on(() => [id(), before()] as const, ([thread, cursor], previous) => {
    const paging = !!previous && previous[0] === thread && previous[1] !== cursor;
    historyOrigin = paging ? document.activeElement : null;
    setFocusHistory(paging);
  }));
  createEffect(() => {
    if (!focusHistory() || res.loading) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      if (document.activeElement === historyOrigin || document.activeElement === document.body || document.activeElement === heading) {
        if (res.error || before() || !focusNewest()) {
          const target = !res.error && historyNavigation?.isConnected ? historyNavigation.querySelector<HTMLElement>("a, button") ?? heading : heading?.isConnected ? heading : loadRetry;
          target?.focus({ preventScroll: true });
          target?.scrollIntoView({ block: "center" });
        }
      }
      setFocusHistory(false);
    });
    onCleanup(() => { active = false; });
  });
  const historyDates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const historyRange = createMemo(() => {
    const dates = data()?.messages.map((m: any) => Date.parse(m.created_at)) ?? [];
    return dates.length ? historyDates.formatRange(new Date(Math.min(...dates)), new Date(Math.max(...dates))) : "";
  });
  const historyPosition = createMemo(() => {
    const range = data()?.message_range;
    return range ? `Messages ${range.start.toLocaleString()}–${range.end.toLocaleString()} of ${range.total.toLocaleString()}` : "";
  });
  const canFinish = () => !!data()?.can.settle && !!data()?.exits.length;
  // A `done` exit that needs nothing settles in one click (an email thread reopens by itself when mail comes back).
  const canDone = () => canFinish() && !!quickDone(data()!.exits);
  const answerable = () => !!data()?.questions.some((q: any) => q.can_answer && q.pattern !== "wait");
  // The exits open as a sheet inside the dock; the Finish step button is its one trigger.
  const [finishOpen, setFinishOpen] = createSignal(false);
  let finishButton: HTMLButtonElement | undefined;
  let closeSettle: () => boolean = () => true;
  createEffect(on(id, () => setFinishOpen(false), { defer: true }));
  const toggleFinish = () => {
    if (finishOpen()) {
      if (closeSettle()) finishButton?.focus();
      return;
    }
    setFinishOpen(true);
    queueMicrotask(() => document.getElementById("thread-next-step")?.querySelector<HTMLElement>(".workflow-options .btn")?.focus());
  };
  const focusMessage = (index?: number) => {
    const messages = conversation?.querySelectorAll<HTMLElement>(".msg");
    const target = messages?.item(index ?? messages.length - 1);
    if (!target) return false;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
    return true;
  };
  const focusNewest = () => focusMessage();
  const HistoryNavigation = (props: { bottom?: boolean }) => (
    <Show when={before() || data()?.older}>
      <nav ref={(el) => { if (!props.bottom) historyNavigation = el; }} class="actions" aria-label={props.bottom ? "Message history at end" : "Message history"}>
        <Show when={props.bottom}><span class="muted small history-context">{before() ? "Earlier" : "Latest"} {data()?.messages.length} messages</span></Show>
        <Show when={props.bottom && historyPosition()}><span class="muted small">{historyPosition()}</span></Show>
        <Show when={data()?.older}><a class="btn ghost small" href={`/t/${id()}?before=${encodeURIComponent(data()!.older)}`}>Older messages</a></Show>
        <Show when={before()}><a class="btn ghost small" href={`/t/${id()}`}>Latest messages</a></Show>
        <Show when={!before() && !props.bottom}><button class="btn ghost small" disabled={res.loading} onClick={focusNewest}>Jump to newest message</button></Show>
        <Show when={props.bottom && historyRange()}><span class="muted small">Messages dated: {historyRange()}</span></Show>
      </nav>
    </Show>
  );

  const [runOpen, setRunOpen] = createSignal(false);
  const [overrideOpen, setOverrideOpen] = createSignal(false);
  const [learnOpen, setLearnOpen] = createSignal(false);
  createEffect(on(id, () => { setLearnOpen(false); setOverrideOpen(false); }, { defer: true }));
  const nav = useNavigate();
  // Where the thread stood just before your action, read from the store before the request is sent.
  type Before = { thread: string; state: string; channel: string };
  const stateNow = (): Before => ({ thread: id(), state: data()!.thread.state, channel: data()!.thread.channel_path });
  let disposed = false;
  onCleanup(() => { disposed = true; });
  // After your own action: when it is one that ends threads (`ends`) and its response ended this one, go back to
  // its channel (true); otherwise reload. Any other action stays put whatever state it reports, so an end someone
  // else made, before or after your request, never moves you. A response that lands after you left the thread (or
  // its page was disposed) does nothing (true): no navigation over yours, no reload.
  const current = (from: Before) => stillShowing(from.thread, id(), disposed);
  const reload = async (from: Before, res: unknown, ends = false) => {
    if (!current(from)) return true;
    if (!endedNow(from.state, res, ends)) {
      await refetch();
      return false;
    }
    nav(`/c/${from.channel}`);
    return true;
  };
  const act = async (fn: () => Promise<unknown>, message?: string | (() => string), opts?: { ends?: boolean }) => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    if (message) setAnswerNotice("");
    try {
      const from = stateNow();
      if (await reload(from, await fn(), opts?.ends)) return;
      if (message) {
        setAnswerNotice(typeof message === "string" ? message : message());
        requestAnimationFrame(() => { if (document.activeElement === document.body) heading?.focus(); });
      }
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  // Hand the lineage to another owner (threads.owner, ADR 0020): at once, or once they approve in Needs me.
  const handOff = async (to: string) => {
    let r: { owner: string | null; pending: string | null } | null = null;
    await act(async () => (r = await api("threads.owner", { id: id() }, { to }) as { owner: string | null; pending: string | null }));
    const done = r as { owner: string | null; pending: string | null } | null;
    if (done?.pending) setAnswerNotice(`Asked @${to} to take it over; it stays ${done.owner ? `@${done.owner}'s` : "unowned"} until they approve.`);
    else if (done) setAnswerNotice(`Handed off: later steps run on @${done.owner}'s agents.`);
  };
  const send = (e: Event) => {
    e.preventDefault();
    const [text, setText] = reply();
    if ((!text().trim() && !att.files().length) || att.uploading()) return;
    void act(async () => {
      const res = await api("threads.reply", { id: id() }, { body: text(), resume: resume(), ...(att.files().length ? { files: att.ids() } : {}) });
      setText("");
      setResume(false);
      att.clear();
      return res;
    });
  };
  const waitQ = createMemo(() => data()?.questions.find((q: any) => !q.answered_at && q.pattern === "wait"));
  /** Files a mail may attach: the thread's own, never an inbound mail's (those stay downloads). */
  const composeFiles = () => (data()?.messages ?? []).filter((m: any) => !data()?.email?.inbound[m.id]).flatMap((m: any) => m.files ?? []);
  // The "New" divider sits at the first message after the read cursor as it was on arrival.
  const [arrivalCursor, setArrivalCursor] = createSignal<string | null | undefined>(undefined);
  createEffect(on(() => params["id"], () => setArrivalCursor(undefined)));
  createEffect(() => {
    const d = data();
    if (d && arrivalCursor() === undefined) setArrivalCursor(d.read_cursor ?? null);
  });
  const myHandle = () => me()?.member.handle;
  const newFrom = createMemo(() => firstUnread(data()?.messages ?? [], arrivalCursor(), myHandle()));
  let arrivalThread = "";
  createEffect(() => {
    const d = data();
    if (res.loading || !d || d.thread.id !== id() || arrivalThread === d.thread.id) return;
    arrivalThread = d.thread.id;
    if (before() || !d.older || location.hash) return;
    const thread = d.thread.id;
    queueMicrotask(() => {
      if (id() !== thread || !conversation?.isConnected || window.scrollY !== 0 || (document.activeElement !== document.body && document.activeElement !== heading)) return;
      const unread = d.messages.findIndex((m: any) => m.id === newFrom());
      focusMessage(unread >= 0 ? unread : undefined);
    });
  });
  const messageHeads = createMemo(() => headsOf(messageRows().rows, newFrom()));
  // Blocked threads that wait on this one with a hard dependency: only `settled` releases them, so a cancel strands them.
  const hardDependents = () => (data()?.dependents ?? []).filter((x: any) => x.mode === "hard" && x.state === "blocked").length;
  const hardWait = (n: number) => `${n === 1 ? "1 thread waits" : `${n} threads wait`} on this one with a hard dependency, which only a settled end meets.`;

  return (
    <div class="page thread">
      <Show when={data()}><LoadError errors={[res.error, tagOptionsRes.error]} retry={retry} /></Show>
      <Backstop retry={retry}>
      <Show when={data()} fallback={
        <Show when={res.error} fallback={<Empty text="Loading…" />}>
          <div class="empty muted" role="alert"><div>{problemText(res.error)}</div><button ref={loadRetry} class="btn ghost small" onClick={() => void retry()}>Retry</button></div>
        </Show>
      }>
        {(d) => (
          <>
            <header class="page-head thread-head">
              <div class="thread-title-row">
                <h1 ref={heading} tabIndex={-1}>{d().thread.title}</h1>
              <div class="actions" role="group" aria-label="Conversation actions">
                  <Show when={d().run_targets?.length}><button class="btn small" aria-expanded={runOpen()} onClick={() => setRunOpen(!runOpen())}><Icon name="play" />Run…</button></Show>
                  <ActionMenu label="Thread options">
                      <button class="link" onClick={() => act(() => api(d().following ? "threads.unfollow" : "threads.follow", { id: id() }))}>{d().following ? "Unfollow thread" : "Follow thread"}</button>
                      <Show when={canReadAloud()}><button class="link" onClick={() => readAloud([d().thread.title, ...d().messages.map((m: any) => `${m.author.handle}: ${m.body}`)].join(". "))}><Icon name="volume" />Read thread aloud</button></Show>
                      <Show when={d().can.release}><button class="link" disabled={busy()} onClick={() => act(() => api("threads.release", { id: id() }), "Work released and ready to be picked up.")}>Release work</button></Show>
                      <Show when={d().can.rename}><button class="link" onClick={() => { const t = prompt("New title", d().thread.title); if (t) void act(() => api("threads.rename", { id: id() }, { title: t })); }}>Rename thread</button></Show>
                      <Show when={d().can.priority}><button class="link" onClick={() => { const p = prompt("Priority (0–65535, lower first; empty clears)", String(d().thread.priority ?? "")); if (p !== null) void act(() => api("threads.priority", { id: id() }, { priority: p === "" ? null : Number(p) })); }}>Set priority</button></Show>
                      <Show when={d().can.override}><button class="link" aria-expanded={overrideOpen()} onClick={() => setOverrideOpen(true)}>Override run…</button></Show>
                      <Show when={d().can.hand_off}><button class="link" onClick={() => { const to = prompt("Hand this work to (handle): its later steps run on their agents")?.trim().replace(/^@/, ""); if (to) void handOff(to); }}>Hand off…</button></Show>
                      <Show when={d().can.ready && !huddle.live()}><button class="link" onClick={() => act(() => api("threads.ready", { id: id() }))}>Move to ready</button></Show>
                      <Show when={d().can.reopen}><button class="link" onClick={() => act(() => api("threads.reopen", { id: id() }))}>Reopen</button></Show>
                      <Show when={d().can.retry}><button class="link" onClick={() => act(() => api("threads.retry", { id: id() }, retryBody(d().can.retry_repin)))}>{d().can.retry_repin ? "Retry (re-pin)" : "Retry"}</button></Show>
                      <Show when={d().can.repin}><button class="link" onClick={() => act(() => api("threads.repin", { id: id() }), "Re-pinned to the active configuration.")}>Re-pin to active configuration</button></Show>
                      <Show when={d().can.rework}><button class="link" onClick={() => act(() => api("threads.rework", { id: id() }, {}))}>Rework</button></Show>
                      <Show when={d().can.fail}><button class="link danger" onClick={() => { const r = prompt("Why does it fail?"); if (r) void act(() => api("threads.fail", { id: id() }, { reason: r }), undefined, { ends: true }); }}>Mark failed</button></Show>
                      <Show when={huddle.swarm() === null && d().can.reply}><button class="link" aria-expanded={huddle.startOpen()} onClick={() => huddle.setStartOpen(true)}>Start a swarm…</button></Show>
                      <Show when={d().can.learn}><button class="link" aria-expanded={learnOpen()} onClick={() => setLearnOpen(true)}>Record a learning…</button></Show>
                      <Show when={d().can.ref}><button class="link" onClick={() => { const r = prompt("Set a ref (key=value, e.g. github.pr=https://…)"); const i = r?.indexOf("=") ?? -1; if (r && i > 0) void act(() => api("threads.ref", { id: id() }, { key: r.slice(0, i).trim(), value: r.slice(i + 1).trim() }), "Ref set."); }}>Set ref…</button></Show>
                      <Show when={d().can.cancel}>
                        <Show when={hardDependents()}>{(n) => <p class="menu-note muted small">{hardWait(n())} A plain cancel leaves {n() === 1 ? "it" : "them"} blocked: waive the dependency, or cancel with successors.</p>}</Show>
                        <button class="link danger" onClick={() => confirm(hardDependents() ? `Cancel this thread? ${hardWait(hardDependents())} Cancelling leaves ${hardDependents() === 1 ? "it" : "them"} blocked.` : "Cancel this thread?") && act(() => api("threads.cancel", { id: id() }, {}), undefined, { ends: true })}>Cancel</button>
                        <button class="link danger" onClick={() => confirm("Cancel this thread and everything after it?") && act(() => api("threads.cancel", { id: id() }, { cascade: true }), undefined, { ends: true })}>Cancel with successors</button>
                      </Show>
                  </ActionMenu>
              </div>
              </div>
              <div class="thread-meta">
                <StateChip state={d().thread.state} />
                <Show when={d().thread.run}>{(r) => <span class="thread-meta-person"><Icon name="play" /><span class="muted">runs {r().mode} for @{r().for.handle}</span><Show when={d().can.unstage}><button class="link small" disabled={busy()} onClick={() => act(() => api("threads.unstage", { id: id() }), "Run taken off the queue.")}>Unstage</button></Show></span>}</Show>
                <Show when={(d().thread.state === "ready" || d().thread.run) && !huddle.live()}><WhyPanel id={id()} rev={d().config.number} onRepin={d().can.repin ? () => act(() => api("threads.repin", { id: id() }), "Re-pinned to the active configuration.") : undefined} /></Show>
                <Show when={d().run_layer && d().run_layer.layer !== "channel" ? d().run_layer as RunLayerView : null}>{(l) => <span class="chip" title={`Chosen by ${RUN_LAYER[l().layer]}${l().by ? `, set by @${l().by}` : ""}; the channel runs ${l().channel_run}${withOptions(l().channel_options)}`}>Runs {l().key}{withOptions(l().options)} · {RUN_LAYER[l().layer]}</span>}</Show>
                <A href={`/c/${d().thread.channel_path}`} class="thread-meta-channel"><Icon name="hash" />{d().thread.channel_path}</A>
                <Show when={d().email?.started_by} fallback={<span class="thread-meta-person"><Avatar m={d().thread.author} small /><span class="muted">by @{d().thread.author.handle}</span></span>}>
                  {(from) => <span class="thread-meta-person"><Avatar m={{ handle: from(), kind: "contact", name: d().email.started_by_name }} small /><span class="muted">by <SenderName cards={cards} address={from()}>{from()}</SenderName> · email</span></span>}
                </Show>
                <Show when={d().email}>{(v) => <EmailHead email={email} view={v()} mails={mails()} state={d().thread.state} />}</Show>
                <Show when={d().claim}><span class="thread-meta-person"><Avatar m={d().claim.member} small /><span class="muted">held by @{d().claim.member.handle}{d().claim.status === "stale" ? " · stalled" : ""}</span></span></Show>
                <Show when={d().thread.trust === "untrusted"}><span class="chip st-failed">untrusted</span></Show>
                <Show when={d().channel.runs_on === "owner"}><span class="chip" title="This channel runs each thread on its lineage owner's own agents">{d().owner?.id ? `Runs on @${d().owner.handle}'s agents` : "Runs on pooled agents"}</span></Show>
                <span class="thread-meta-end">
                  <details class="channel-details thread-details"><summary aria-label="Thread details">Details</summary><div>Started by @{d().thread.author.handle} · Owner @{d().owner.handle}<Show when={d().claim}><br />Held by @{d().claim.member.handle} · {ago(d().claim.created_at)}<Show when={d().claim.kind === "human"}> · Person</Show><Show when={d().claim.environment}>{(e) => <><br />Environment {e().name}: {e().state}</>}</Show></Show><br />Priority {d().thread.eff_prio} · Configuration r{d().config.number}<Show when={d().run_layer}>{(l) => <RunChoice layer={l()} />}</Show><Show when={d().reroute}>{(r) => <RerouteNote reroute={r()} />}</Show><Show when={!d().run_layer && !d().reroute}><br /></Show>Thread ID: {d().thread.id}<Show when={d().thread.exit}><br />Outcome: {d().thread.exit.replace(/_/g, " ")}</Show><Show when={d().claim?.t3_thread_id}><br />Agent session: {d().claim.t3_thread_id}</Show><Show when={d().claims?.find((c: any) => c.runtime_ref)?.runtime_ref}>{(r) => <><br /><a href={r().url} target="_blank" rel="noopener noreferrer">Open its cloud session</a></>}</Show><details class="exits-help"><summary>Command line</summary><pre>{d().exits_help}</pre></details></div></details>
                </span>
                <Show when={cards.may() && d().email?.started_by}>{(from) => <SenderLine cards={cards} address={from()} />}</Show>
              </div>
            </header>
            <Show when={runOpen() && d().run_targets?.length}><RunPanel targets={d().run_targets} busy={busy()} onClose={() => setRunOpen(false)} onRun={(agent, mode) => act(async () => { await api("threads.run", { id: id() }, { for: agent, mode }); setRunOpen(false); }, `Runs ${mode} for @${agent}.`)} /></Show>
            <Show when={overrideOpen() && d().can.override && d().run_layer}><OverridePanel layer={d().run_layer} offers={d().run_offers} options={d().run_options} claimed={d().thread.state === "claimed"} busy={busy()} onClose={() => setOverrideOpen(false)}
              onSet={(run, options, lineage) => { let stored = ""; void act(async () => { const r = await api<{ lineage_options?: RunOptions }>("threads.override", { id: id() }, { ...(run ? { run: parseRunKey(run) } : {}), ...(Object.keys(options).length ? { options } : {}), lineage }); if (r.lineage_options) stored = withOptions(r.lineage_options, true); setOverrideOpen(false); }, () => lineage ? `Later steps run ${run}${stored} where it is allowed and offered.` : run ? `Runs ${run}.` : "Its options are changed."); }}
              onClear={(lineage) => act(async () => { await api("threads.override", { id: id() }, { run: null, lineage }); setOverrideOpen(false); }, "Override cleared.")} /></Show>
            <Show when={learnOpen() && d().can.learn}><LearnPanel thread={id()} onClose={() => setLearnOpen(false)} /></Show>
            <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
            <SwarmPanel h={huddle} />

            <Show when={d().thread.state === "failed"}>
              {/* Why it failed and the way back (ADR 0010), not only in the options menu. */}
              <div class="card failed-card" role="region" aria-label="Why this thread failed">
                <p class="fail-why flush-top"><span class="strong">{failReason(d().thread).label}</span> <code>{failReason(d().thread).code}</code></p>
                <Show when={failReason(d().thread).detail}><p class="fail-detail small">{failReason(d().thread).detail}</p></Show>
                <div class="fail-actions">
                  <Show when={d().can.retry} fallback={<span class="muted small">{d().retry_why_not}.</span>}>
                    <button class="btn primary" disabled={busy()} onClick={() => act(() => api("threads.retry", { id: id() }, retryBody(d().can.retry_repin)), "Retried: the thread is ready again.")}>Retry</button>
                    <span class="muted small">{d().can.retry_repin ? "Goes back to ready on the current configuration." : "Goes back to ready."}</span>
                  </Show>
                </div>
              </div>
            </Show>
            <div class="muted small" role="status" aria-live="polite" aria-atomic="true">{answerNotice()}</div>
            {/* What an ask below may be about (ADR 0022): its open previews that you may see. */}
            <For each={d().previews}>{(p: any) => <PreviewCard p={p} act={act} />}</For>
            {/* Every reader sees an open ask, as threads.get and `mue thread` give it to them; only who may answer it gets the controls. */}
            <For each={d().questions.filter((q: any) => !q.answered_at && q.pattern !== "wait")}>{(q: any) => <AskCard q={{ ...q, title: "", thread_id: null }} readOnly={q.can_answer ? undefined : { mine: !!q.to_handle && q.to_handle === myHandle() }} onDone={async () => { setAnswerNotice(""); await refetch(); setAnswerNotice("Response sent."); }} />}</For>
            <Show when={waitQ()}>{(q) => {
              // A follow-up's wait (P2a) says whom it waits for; it is Mue's own wait, with its own note.
              const fu = () => email.drafts().find((x) => x.id === q().action?.email_follow_up);
              return (
                <div class="card note">
                  <Show when={fu()} fallback={<>Waiting{q().action?.resume ? " for an explicit resume (reply with Resume ticked)" : ""}{q().deadline ? `; at ${new Date(q().deadline).toLocaleString()} ${q().default_exit ? `takes ${q().default_exit}` : "returns to ready"}` : ""}.</>}>
                    {(x) => <>Waiting for a reply by email from {x().to.join(", ")}; at {whenText(q().deadline)} returns to ready (follow-up set by @{x().follow_up_by}). <a href={`#mail-fu-${x().id}`}>Follow-up</a></>}
                  </Show>
                </div>
              );
            }}</Show>

            <div class="meta-grid">
              <Show when={d().depends_on.length}><div><div class="muted small">After</div><For each={d().depends_on}>{(x: any) => (
                <div class="dep-row">
                  <A href={`/t/${x.id}`} class="dep"><StateChip state={x.state} /> {x.title} <span class="muted small">{x.mode}</span></A>
                  {/* A hard dependency waits for settled only; waiving it lets any end of that thread release this one. */}
                  <Show when={x.mode === "hard" && d().can.waive}><button class="link small" disabled={busy()} aria-label={`Make the dependency on ${x.title} soft (waive)`} onClick={() => confirm(`Make the dependency on “${x.title}” soft? This thread then waits only for it to end, however it ends.`) && act(() => api("threads.waive", { id: id() }, { depends_on: x.id }), `The dependency on ${x.title} is soft now.`)}>Make soft (waive)</button></Show>
                </div>
              )}</For></div></Show>
              <Show when={d().experiments?.length}><div><div class="muted small">Experiment</div><For each={d().experiments}>{(x: any) => <div class="small"><A href={`/experiment/${x.channel}`}>{x.channel}</A>: arm {x.arm} <span class="muted">({x.outcome}{x.via === "hash" ? "" : `, ${x.via}`})</span></div>}</For></div></Show>
              <Show when={d().dependents.length}><div><div class="muted small">Blocks</div><For each={d().dependents}>{(x: any) => <A href={`/t/${x.id}`} class="dep"><StateChip state={x.state} /> {x.title}</A>}</For></div></Show>
              <Show when={d().projects.length || (d().can.tag && untagged().length)}><div class="thread-projects"><div class="muted small">Projects</div>
                <For each={d().projects}>{(p: any) => (
                  <div class="small"><A href={`/projects?p=${encodeURIComponent(p.slug)}`}>{p.title}</A> <span class="muted">{p.slug}{p.concluded ? " · concluded" : p.paused ? " · retired" : ""}</span>
                    <Show when={d().can.tag}> <button class="link" disabled={busy()} aria-label={`Remove project ${p.title}`} onClick={() => act(() => api("threads.untag", { id: id(), project: p.slug }), `Removed ${p.title}.`)}>Remove</button></Show>
                  </div>
                )}</For>
                <Show when={d().can.tag && untagged().length}>
                  <form class="small" onSubmit={(e) => { e.preventDefault(); const slug = tagPick(); if (slug) void act(async () => { await api("threads.tag", { id: id(), project: slug }); setTagPick(""); }, "Project added."); }}>
                    <select aria-label="Add a project" value={tagPick()} disabled={busy()} onChange={(e) => setTagPick(e.currentTarget.value)}><option value="">Add a project…</option><For each={untagged()}>{(p: any) => <option value={p.slug}>{p.title} · {p.slug}</option>}</For></select>
                    {" "}<button class="link" disabled={busy() || !tagPick()}>Add</button>
                  </form>
                </Show>
              </div></Show>
              <Show when={d().refs.length}><div><div class="muted small">Refs</div><For each={d().refs}>{(r: any) => <div class="small">{r.key} = {r.value.startsWith("http") ? <a href={r.value} target="_blank" rel="noreferrer">{r.value}</a> : r.value} <A class="muted" href={`/search?q=${encodeURIComponent(`${r.key}=${r.value}`)}`} aria-label={`Threads with the ref ${r.key}=${r.value}`}>threads with this ref</A></div>}</For></div></Show>
            </div>

            <HuddleLayout h={huddle}>
            <div class="conversation" ref={conversation}>
              <HistoryNavigation />
              {/* No word of loading: with messages on the page it is a live update being read, and a line that comes and goes moves them. */}
              <div class="muted small" role="status" aria-live="polite">{before() || d().older ? `Showing ${d().messages.length} ${before() ? "earlier" : "latest"} messages.` : ""}</div>
              <Show when={(before() || d().older) && historyPosition()}><div class="muted small">{historyPosition()}</div></Show>
              <Show when={(before() || d().older) && historyRange()}><div class="muted small">Messages dated: {historyRange()}</div></Show>
              <Show when={timeline().hidden}><p class="muted small mail-filter-note" role="status">Showing email only: {timeline().hidden} member and agent post{timeline().hidden === 1 ? "" : "s"} hidden. <button type="button" class="link small" onClick={() => email.setFilter("all")}>Show all</button></p></Show>
              {/* Mail, drafts and follow-up rows (ADR 0019, P2a) in time order among the posts, keyed so a card keeps its state. */}
              <For each={timelineKeys()}>{(k) => {
                const x = () => timelineBy().get(k);
                const v = () => d().email as ThreadEmailView | null;
                if (k.startsWith("d:")) return <Show when={x()?.kind === "draft" && v()}>{(view) => <DraftCard d={(x() as { d: any }).d} email={email} view={view()} files={composeFiles()} />}</Show>;
                if (k.startsWith("f:")) return <Show when={x()?.kind === "follow_up"}><FollowUpRow d={(x() as { d: any }).d} email={email} canAct={!!v()?.can_follow_up} /></Show>;
                const m = () => (x() as { m: any } | undefined)?.m;
                const i = () => messageRows().rows.indexOf(m());
                return (
                  <Show when={m()}>{(msg) => (
                    <>
                      <Show when={newFrom() === msg().id}><div class="new-divider">New</div></Show>
                      <Show when={v()?.inbound[msg().id]} fallback={
                        <Show when={msg().kind === "external" && v()?.sent[msg().id]} fallback={
                          <Show when={msg().kind === "event" && msg().via === "email" && /^\*\*(Reopened by email|Mail on a completed thread)\.\*\*/.test(msg().body)} fallback={
                            <Message m={msg()} thread={d().thread.id} head={messageHeads()[i()] ?? true} note={i() === 0 && messageRows().pinned ? "Editing an earlier message" : undefined} onSaved={() => void refetch()} tag={<DigestTag h={huddle} id={msg().id} />} tools={<MessageSwarmTools h={huddle} m={msg()} />} />
                          }><ReopenRow m={msg()} email={email} canDraft={!!v()?.can_draft} /></Show>
                        }>{(sent) => <SentCard m={msg()} sent={sent()} from={v()!.from} />}</Show>
                      }>{(mail) => <InboundCard m={msg()} mail={mail()} cards={cards} />}</Show>
                    </>
                  )}</Show>
                );
              }}</For>
              <Show when={email.composing() && d().email?.can_draft}><Composer thread={d().thread.id} email={email} view={d().email as ThreadEmailView} files={composeFiles()} subject={replySubject()} /></Show>
              <HistoryNavigation bottom />
            </div>
            </HuddleLayout>
            {/* Outside the conversation (its rows are its last children), and always mounted so its first notice is heard. */}
            <div class="muted small" role="status" aria-live="polite">{email.notice()}</div>

            <Show when={d().claims.some((c: any) => c.run_summary)}>
              <details class="runs">
                <summary class="muted small">Runs ({d().claims.filter((c: any) => c.run_summary).length})</summary>
                <For each={d().claims.filter((c: any) => c.run_summary)}>{(c: any) => (
                  <div class="card">
                    <div class="card-head"><span class="strong">@{c.member.handle}</span><span class="muted small">{c.end_reason ?? c.status} · {ago(c.ended_at ?? c.created_at)}<Show when={c.transcript_level}> · transcript: {c.transcript_level}</Show><Show when={c.reroute}> · under @{c.reroute.by}'s reroute: {c.reroute.reason}</Show><Show when={c.environment}> · environment {c.environment.name}: {c.environment.state}</Show></span>
                      <Show when={c.has_transcript}><a class="small" href={`/runs/${c.id}/transcript`} target="_blank">transcript</a></Show>
                    </div>
                    <div class="md" innerHTML={markdown(c.run_summary)} />
                  </div>
                )}</For>
              </details>
            </Show>

            <Show when={d().children.length}>
              <h2 class="section-heading">Next</h2>
              <div class="list"><For each={d().children}>{(t: any) => <ThreadRow t={t} showChannel />}</For></div>
            </Show>

            {/* The dock is the one place to act on a thread, on every screen: take the work, finish the step (a sheet with the exits), reply. */}
            <Show when={d().can.reply || canFinish() || canClaim()}>
              <div class="card thread-dock" classList={{ "dock-sheet": finishOpen() && canFinish() }}>
                <Show when={finishOpen() && canFinish()}>
                  <SettleForm threadId={id()} exits={d().exits} expose={(close) => { closeSettle = close; }} onClose={() => { setFinishOpen(false); queueMicrotask(() => finishButton?.focus()); }} onStart={stateNow} onDone={async (res, from) => {
                    if (!current(from as Before)) return;
                    setAnswerNotice("");
                    setFinishOpen(false);
                    if (await reload(from as Before, res, true)) return;
                    setAnswerNotice("Workflow updated.");
                    requestAnimationFrame(() => {
                      if (document.activeElement === document.body) heading?.focus();
                    });
                  }} />
                </Show>
                <form class="dock-row" onSubmit={send} aria-label="Reply and finish">
                  <Show when={canClaim() || canFinish()}>
                    <div class="dock-step" role="group" aria-label="Workflow actions">
                      <Show when={canClaim()}><button type="button" class="btn" disabled={busy()} onClick={() => act(() => api("threads.claim", { id: id() }), "You're working on this. Choose its next step when you're ready.")}>Take work</button></Show>
                      <Show when={canDone()}><button type="button" class="btn dock-done" disabled={busy()} title="Settle this thread as done" onClick={() => act(() => api("threads.exit", { id: id() }, { exit: "done" }), "Done.", { ends: true })}><Icon name="check" />Done</button></Show>
                      <Show when={canFinish()}><button ref={finishButton} type="button" class={`btn dock-finish ${answerable() || d().can.reply ? "" : "primary"}`} aria-expanded={finishOpen()} aria-controls="thread-next-step" onClick={toggleFinish}><Icon name="exit" />Finish step</button></Show>
                    </div>
                  </Show>
                  <Show when={d().can.reply}>
                    <label class="dock-reply"><span class="sr-only">Reply</span><textarea id="thread-reply" ref={replyInput} rows={1} placeholder={d().thread.state === "claimed" && d().claim?.member.kind === "agent" ? "Reply; it reaches the working agent." : "Write a reply…"} value={reply()[0]()} onInput={(e) => reply()[1](e.currentTarget.value)}
                      onPaste={att.onPaste} onDrop={att.onDrop} onDragOver={att.onDragOver}
                      onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(e); }} /></label>
                    <AttachBar att={att} disabled={busy()} />
                    <Show when={d().thread.state === "waiting" && waitQ()?.action?.resume}>
                      <label class="check"><input type="checkbox" checked={resume()} onChange={(e) => setResume(e.currentTarget.checked)} /> Resume</label>
                    </Show>
                    <Show when={!d().channel.sensitive}><Dictate onText={(t) => reply()[1](withDictation(reply()[0](), t))} /></Show>
                    <button class="btn primary" disabled={busy() || att.uploading() > 0 || (!reply()[0]().trim() && !att.files().length)} aria-keyshortcuts="Control+Enter" title="Send (Ctrl+Enter)"><Icon name="send" />Send</button>
                    {/* A reply above stays a reply: only the composer writes email (ADR 0019, P2a). */}
                    <Show when={d().email?.can_draft}><button type="button" class="btn dock-mail" title="Write an email on this thread: To, Cc, Bcc from your contacts, a follow-up, then Send. Your reply above stays a reply." onClick={() => email.compose()}><Icon name="reply" />Reply by email</button></Show>
                  </Show>
                </form>
                <PostBar h={huddle} onPosted={() => void refetch()} />
              </div>
            </Show>
          </>
        )}
      </Show>
      {/* Outside the messages, so an older window of them loading leaves an open card as it is. */}
      <PersonCardLayer cards={cards} />
      </Backstop>
    </div>
  );
}
