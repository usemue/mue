// The channel page's select mode: tick threads in the current tab and apply one verb to all of them. Each thread gets
// the same call its thread page makes (four at a time); a refusal is shown on its row and never stops the rest.
import { A } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { api, ApiError, problemText } from "../api.ts";
import { Icon } from "../icons.tsx";
import { me } from "../store.ts";
import * as S from "../select-mode.ts";
import { ActionMenu, StateIcon, stateLabel, type ThreadSummary } from "./common.tsx";

export type SelThread = ThreadSummary & S.SelRow;
export interface SelChannel { priority: number; run_targets?: string[] }
export const TAB_NAMES: Record<string, string> = { open: "Open", waiting: "Waiting", failed: "Failed", done: "Done" };
const RUN_MODES = [["now", "Now", "Starts at once, ahead of the agent's queue."], ["next", "Next", "Front of the agent's queue."], ["last", "Last", "Back of the agent's queue."]] as const;

interface Outcome { id: string; ok: boolean; why?: string }
interface Batch { verb: S.VerbKey; opts: S.Opts; ids: string[]; done: Outcome[]; skipped: number }

/**
 * Select mode's state for a channel page: which rows are ticked, the chosen verb and its fields, a running batch and
 * its results. While a batch runs and until its results are dismissed the list keeps the batch's rows (`frozen`),
 * in their latest state, so the results read against them.
 */
export function createSelection(deps: { rows: () => SelThread[] | undefined; tab: () => string; refetch: () => unknown }) {
  const [on, setOn] = createSignal(false);
  const [sel, setSel] = createSignal<ReadonlySet<string>>(new Set());
  const [last, setLast] = createSignal<string | null>(null);
  const [verb, setVerb] = createSignal<S.VerbKey | null>(null);
  const [opts, setOpts] = createSignal<S.Opts>({});
  const [confirming, setConfirming] = createSignal(false);
  const [problem, setProblem] = createSignal("");
  const [job, setJob] = createSignal<Batch | null>(null);
  const [results, setResults] = createSignal<Batch | null>(null);
  const [frozen, setFrozen] = createSignal<SelThread[] | null>(null);
  const [patched, setPatched] = createSignal<ReadonlyMap<string, Partial<SelThread>>>(new Map());
  const [marks, setMarks] = createSignal<ReadonlyMap<string, string>>(new Map());
  const [note, setNote] = createSignal("");
  const [notice, setNotice] = createSignal<{ text: string; tab: string | null } | null>(null);
  /** Bumped when the mode starts, ends or changes tab: a batch still running after that shows no results. */
  let gen = 0;

  const rows = createMemo((): SelThread[] => {
    const fresh = deps.rows() ?? [];
    const f = frozen();
    if (!f) return fresh;
    const now = new Map(fresh.map((t) => [t.id, t]));
    return f.map((t) => now.get(t.id) ?? { ...t, ...patched().get(t.id) });
  });
  const picked = createMemo(() => rows().filter((t) => sel().has(t.id)));
  /** A thread as the tab's latest list has it, or undefined once it has left the tab. */
  const current = (id: string) => (deps.rows() ?? []).find((t) => t.id === id);
  const busy = () => !!job();

  const clearBatch = () => { setResults(null); setFrozen(null); setPatched(new Map()); setMarks(new Map()); };
  const select = (ids: Iterable<string>) => {
    setSel(new Set(ids));
    setNote("");
    if (results()) clearBatch();
    if (!picked().length) setVerb(null);
  };
  const enter = (ids: string[] = []) => {
    gen++;
    setNotice(null); setNote(""); clearBatch(); setVerb(null);
    setSel(new Set(ids)); setLast(ids.at(-1) ?? null); setOn(true);
  };
  const leave = () => { gen++; setOn(false); setSel(new Set<string>()); setLast(null); setVerb(null); setNote(""); clearBatch(); };
  const toggle = (id: string, shift: boolean) => {
    if (busy()) return;
    const want = !sel().has(id);
    const ids = shift ? S.range(rows().map((t) => t.id), last(), id) : [id];
    const next = new Set(sel());
    for (const x of ids) want ? next.add(x) : next.delete(x);
    setLast(id);
    select(next);
  };
  const all = () => select(picked().length === rows().length ? [] : rows().map((t) => t.id));
  const selectAll = () => select(rows().map((t) => t.id));
  const quick = (state: string) => {
    const ids = rows().filter((t) => t.state === state).map((t) => t.id);
    select(quickOn(state) ? [] : ids);
  };
  const quickOn = (state: string) => {
    const ids = rows().filter((t) => t.state === state).map((t) => t.id);
    return picked().length === ids.length && ids.every((x) => sel().has(x));
  };
  /** A tab switch clears the selection, with a note when there was one. */
  const tabChanged = () => {
    const had = on() && sel().size > 0;
    gen++;
    setSel(new Set<string>()); setLast(null); setVerb(null); clearBatch();
    setNote(had ? "Selection cleared." : "");
  };
  const choose = (v: S.VerbKey, defaults: S.Opts) => {
    if (busy() || !S.eligible(v, picked()).length) return;
    clearBatch(); setNote(""); setProblem(""); setConfirming(false);
    setOpts(defaults);
    setVerb(v);
  };
  const back = () => {
    setProblem("");
    if (confirming() && S.VERBS[verb()!].form) setConfirming(false);
    else { setConfirming(false); setVerb(null); }
  };
  const set = (o: Partial<S.Opts>) => { setOpts({ ...opts(), ...o }); setProblem(""); };

  /** Run the batch: every eligible thread, four at a time, each through the thread page's own route. */
  const run = async () => {
    const v = verb();
    if (!v || busy()) return;
    const o = opts();
    const list = S.eligible(v, picked(), o);
    if (!list.length) return;
    const g = gen;
    const live = () => g === gen;
    // Each thread finishes by its own pin's exit; the merged one only says where they all went.
    const kind = S.batchExits(list).find((e) => e.name === o.exit)?.kind;
    const pin = new Map(list.map((t) => [t.id, t.exits]));
    const repins = new Map(list.map((t) => [t.id, !!t.can["retry_repin"]]));
    setFrozen(rows());
    setPatched(new Map()); setMarks(new Map()); setResults(null); setNote(""); setNotice(null);
    let b: Batch = { verb: v, opts: o, ids: list.map((t) => t.id), done: [], skipped: picked().length - list.length };
    setJob(b);
    setVerb(null); setConfirming(false);
    const queue = [...b.ids];
    const worker = async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        let out: Outcome;
        try {
          const [route, params, body] = S.request(v, id, o, pin.get(id), repins.get(id));
          const r = await api(route, params, body);
          // Most verbs answer with the thread's new state: the row shows it until the list refreshes.
          if (typeof r?.state === "string" && live()) setPatched((m) => new Map(m).set(id, { state: r.state, claim: r.state === "claimed" ? (m.get(id)?.claim ?? null) : null }));
          out = { id, ok: true };
        } catch (e) {
          if (v === "cancel" && e instanceof ApiError && e.problem["code"] === "state_changed" && e.problem["state"] === "cancelled") {
            // Already cancelled, by another selected thread's cascade (or anyone): the end state asked for.
            if (live()) setPatched((m) => new Map(m).set(id, { state: "cancelled", claim: null }));
            out = { id, ok: true };
          } else {
            out = { id, ok: false, why: e instanceof ApiError ? String(e.problem["title"] ?? problemText(e)) : problemText(e) };
            if (live()) setMarks((m) => new Map(m).set(id, out.why!));
          }
        }
        b = { ...b, done: [...b.done, out] };
        if (live()) setJob(b);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    // The mode ended or changed tab meanwhile: these results would read against rows no longer shown.
    if (!live()) { setJob(null); return; }
    try { await deps.refetch(); } catch { /* the list shows its own error */ }
    setJob(null);
    if (!live()) return;
    const order = new Map(b.ids.map((id, i) => [id, i]));
    b = { ...b, done: [...b.done].sort((x, y) => order.get(x.id)! - order.get(y.id)!) };
    const bad = b.done.filter((x) => !x.ok);
    const here = new Set((deps.rows() ?? []).map((t) => t.id));
    if (!bad.length && !b.ids.some((id) => here.has(id))) {
      // Every one left the tab: the mode ends, the tabs come back with the ok line above them.
      const to = S.movesTo(v, kind);
      leave();
      setNotice({ text: `${cap(S.VERBS[v].past)} ${S.threadsWord(b.ids.length)}.`, tab: to && to !== deps.tab() ? to : null });
      return;
    }
    setResults(b);
    if (!bad.length) { setFrozen(null); setSel(new Set(b.ids.filter((id) => here.has(id)))); }
    else setSel(new Set<string>());
  };
  /** Select the refused threads still in the tab, and say where the others went. */
  const keepFailed = () => {
    const r = results()!;
    const bad = r.done.filter((x) => !x.ok);
    const here = new Set((deps.rows() ?? []).map((t) => t.id));
    const keep = bad.filter((x) => here.has(x.id)).map((x) => x.id);
    const kept = new Map([...marks()].filter(([id]) => keep.includes(id)));
    setFrozen(null); setResults(null); setPatched(new Map());
    setSel(new Set(keep)); setMarks(kept);
    const gone = bad.length - keep.length;
    setNote(gone ? `${gone} of the ${bad.length} ${gone === 1 ? "is" : "are"} no longer in ${TAB_NAMES[deps.tab()]}.` : "");
  };

  return { on, sel, rows, picked, current, busy, verb, opts, set, confirming, setConfirming, problem, setProblem, job, results, marks, note, notice, setNotice, enter, leave, toggle, all, selectAll, quick, quickOn, tabChanged, choose, back, run, keepFailed, dismiss: clearBatch, frozen };
}
export type Selection = ReturnType<typeof createSelection>;

const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);

/**
 * The toolbar in the tab bar's place, the step row under it and the CLI line: sticky at the top of the list. `more`: the
 * tab has rows past the loaded pages (Load more), which select-all does not reach.
 */
export function SelectSurface(props: { sel: Selection; channel: SelChannel; tab: string; setTab: (tab: string) => void; phone: boolean; tabs: readonly (readonly [string, string])[]; more: boolean }) {
  const s = props.sel;
  let root!: HTMLElement;
  let master!: HTMLInputElement;
  const n = () => s.rows().length;
  const k = () => s.picked().length;
  createEffect(() => { master.indeterminate = k() > 0 && k() < n(); });
  const tabName = () => TAB_NAMES[props.tab] ?? props.tab;
  const exits = () => S.batchExits(s.picked());
  const targets = () => props.channel.run_targets ?? [];
  const [projects] = createResource(() => s.on() && (s.verb() === "tag" || s.verb() === "untag"), () => api<{ slug: string; title: string }[]>("projects.list"));
  const defaults = (v: S.VerbKey): S.Opts => {
    const mine = me()?.member.handle;
    if (v === "run") return { for: targets().includes(mine ?? "") ? mine : targets()[0], mode: "next" };
    if (v === "untag") return { project: [...new Set(s.picked().flatMap((t) => t.projects))][0] };
    if (v === "exit") return { exit: exits()[0]?.name };
    return { cascade: false, repin: false };
  };
  // Tag's project once the list arrives: the first one some selected thread does not have yet.
  const tagProjects = () => projects() ?? [];
  const untagProjects = () => [...new Set(s.picked().flatMap((t) => t.projects))].sort();
  const focusStep = () => queueMicrotask(() => root.querySelector<HTMLElement>(".sel-step select, .sel-step input:not([type=checkbox]), .sel-step [data-go], .sel-step .btn.primary")?.focus());
  const choose = (v: S.VerbKey) => { s.choose(v, defaults(v)); focusStep(); };
  const cli = () => {
    const r = s.job() ?? s.results();
    if (r) return [S.cliCommand(r.verb, r.ids, r.opts), ...r.done.map((x) => (x.ok ? `ok      ${x.id} ${S.VERBS[r.verb].past}` : `refused ${x.id} ${x.why}`))].join("\n");
    const v = s.verb();
    return S.cliCommand(v, v ? S.eligible(v, s.picked(), s.opts()).map((t) => t.id) : s.picked().map((t) => t.id), s.opts());
  };

  return (
    <section ref={root} class="sel-surface" aria-label="Select threads">
      <div class="sel-toolbar" role="toolbar" aria-label="Selection">
        <div class="sel-scope-group">
          <label class="sel-master" title={k() === n() && n() ? "Clear selection" : `Select all ${n()} in ${tabName()}`}>
            <input ref={master} type="checkbox" data-sel-all aria-label={`Select all ${n()} in ${tabName()}`} checked={k() === n() && n() > 0} disabled={s.busy() || !n()} onChange={s.all} />
          </label>
          <span class="sel-count" role="status" aria-live="polite"><strong>{k()}</strong>&nbsp;of {props.more ? `${n()} shown` : n()} in</span>
          <ActionMenu label={`Tab: ${tabName()}. Switching clears the selection`} class="sel-scope" trigger={{ content: <>{tabName()}<Icon name="chevron" /></>, class: "sel-scope-btn", disabled: s.busy() }}>
            <div class="menu-section" role="group" aria-label="Show">
              <span class="menu-section-head">Show</span>
              <For each={props.tabs}>{([key, label]) => <button class="link" aria-current={key === props.tab ? "true" : undefined} onClick={() => props.setTab(key)}>{label}<Show when={key === props.tab}><span class="sel-n"><Icon name="check" /></span></Show></button>}</For>
            </div>
            <p class="muted small sel-scope-note">Switching tab clears the selection.</p>
          </ActionMenu>
        </div>
        <Show when={!s.busy() && !s.frozen() && S.quickStates(s.rows()).length}>
          <div class="sel-quicks" role="group" aria-label="Quick select">
            <For each={S.quickStates(s.rows())}>{([state, count]) => (
              <button type="button" class="chip sel-quick" aria-pressed={s.quickOn(state)} onClick={() => s.quick(state)}>All {S.lower(stateLabel(state))} <span class="sel-quick-n">({count})</span></button>
            )}</For>
          </div>
        </Show>
        <div class="sel-actions">
          {/* "Done" already leaves select mode: settling every selected thread as done is "Mark done", one click. */}
          <Show when={!s.busy() && !s.verb() && S.allQuickDone(s.picked())}><button type="button" class="btn small sel-mark-done" title="Settle every selected thread as done" onClick={() => { s.choose("exit", { exit: "done" }); void s.run(); }}><Icon name="check" />Mark done</button></Show>
          <Picker sel={s} onChoose={choose} />
          <Show when={!props.phone}><button type="button" class="btn ghost small sel-done" aria-keyshortcuts="Escape" disabled={s.busy()} onClick={s.leave}>Done</button></Show>
        </div>
      </div>
      <Switch fallback={<Show when={s.note()}><p class="sel-note muted small" role="status">{s.note()}</p></Show>}>
        <Match when={s.job()}>{(j) => <Progress job={j()} />}</Match>
        <Match when={s.results()}>{(r) => <Results sel={s} r={r()} tab={tabName()} />}</Match>
        <Match when={s.verb() && S.needsConfirm(s.verb()!, s.opts()) && (!S.VERBS[s.verb()!].form || s.confirming())}>
          <Confirm sel={s} tab={tabName()} onGo={() => void s.run()} />
        </Match>
        <Match when={s.verb()}>{(v) => (
          <StepForm sel={s} verb={v()} exits={exits()} onApply={() => {
            const problem = S.validate(v(), s.opts(), exits());
            s.setProblem(problem);
            if (problem) return queueMicrotask(() => root.querySelector<HTMLElement>(".sel-step input:not([type=checkbox]), .sel-step select")?.focus());
            if (S.needsConfirm(v(), s.opts())) { s.setConfirming(true); queueMicrotask(() => root.querySelector<HTMLElement>("[data-go]")?.focus()); } else void s.run();
          }}>
            <Fields sel={s} verb={v()} channel={props.channel} exits={exits()} targets={targets()} projects={v() === "untag" ? untagProjects().map((slug) => ({ slug, title: tagProjects().find((p) => p.slug === slug)?.title ?? slug })) : tagProjects()} />
          </StepForm>
        )}</Match>
      </Switch>
      <details class="sel-cli"><summary class="muted small">CLI</summary><pre class="sel-cli-out">{cli()}</pre></details>
    </section>
  );
}

/** Apply…: the action menu with a search field; what applies first with "n of N", the rest with why, then the one-thread verbs. */
function Picker(props: { sel: Selection; onChoose: (v: S.VerbKey) => void }) {
  const [q, setQ] = createSignal("");
  const [hi, setHi] = createSignal(0);
  const list = createMemo(() => S.pickerList(props.sel.picked(), q()));
  const total = () => props.sel.picked().length;
  const option = (x: { v: S.VerbKey; n: number; why: string }, i: number) => (
    <button type="button" class="link sel-verb" classList={{ hi: i === hi() }} role="option" id={`sel-opt-${x.v}`} aria-selected={i === hi()} disabled={!x.n} onClick={() => props.onChoose(x.v)}>
      <span class="sel-verb-label">{S.VERBS[x.v].label}</span><span class="sel-n">{x.n} of {total()}</span>
      <Show when={!x.n}><span class="sel-why">{cap(x.why)}</span></Show>
    </button>
  );
  return (
    <ActionMenu label="Apply a verb to the selected threads" class="sel-picker" bodyClass="sel-picker-body" trigger={{ content: <>Apply…<Icon name="chevron" /></>, class: "btn small sel-apply", disabled: !total() || props.sel.busy() }}
      onOpen={(body) => { setQ(""); setHi(0); body.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true }); }}>
      <div class="search-field">
        <Icon name="search" />
        <input type="search" placeholder="Find a verb" aria-label="Find a verb" autocomplete="off" spellcheck={false} role="combobox" aria-expanded="true" aria-controls="sel-options"
          aria-activedescendant={list().on[hi()] ? `sel-opt-${list().on[hi()]!.v}` : undefined} value={q()} onInput={(e) => { setQ(e.currentTarget.value); setHi(0); }}
          onKeyDown={(e) => {
            const on = list().on;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (on.length) setHi((hi() + (e.key === "ArrowDown" ? 1 : -1) + on.length) % on.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              const v = on[hi()]?.v;
              if (v) { e.currentTarget.closest("details")!.open = false; props.onChoose(v); }
            }
          }} />
      </div>
      <div id="sel-options" class="sel-options" role="listbox" aria-label="Verbs">
        <Show when={list().on.length || list().off.length || list().single.length} fallback={<p class="muted small sel-none">No verb matches “{q()}”.</p>}>
          <Show when={list().on.length}><div class="menu-section" role="group" aria-label="Can apply"><span class="menu-section-head">Can apply</span><For each={list().on}>{(x, i) => option(x, i())}</For></div></Show>
          <Show when={list().off.length}><div class="menu-section" role="group" aria-label="Not for this selection"><span class="menu-section-head">Not for this selection</span><For each={list().off}>{(x) => option(x, -1)}</For></div></Show>
          <Show when={list().single.length}>
            <div class="menu-section sel-single" role="group" aria-label="One thread at a time">
              <span class="menu-section-head">One thread at a time</span>
              <For each={list().single}>{([, label]) => <button type="button" class="link sel-verb" role="option" disabled><span class="sel-verb-label">{label}</span><span class="sel-why">One thread at a time: open the thread</span></button>}</For>
            </div>
          </Show>
        </Show>
      </div>
    </ActionMenu>
  );
}

/** "Run 21 of 25 — the other 4 are skipped: …" */
function StepHead(props: { sel: Selection; verb: S.VerbKey; class?: string }) {
  const n = () => S.eligible(props.verb, props.sel.picked(), props.sel.opts()).length;
  const total = () => props.sel.picked().length;
  const skip = () => S.skipLine(props.verb, props.sel.picked(), props.sel.opts());
  return (
    <div class={`sel-step-head ${props.class ?? ""}`}>
      <strong>{S.VERBS[props.verb].name} {n() === total() ? S.threadsWord(n()) : `${n()} of ${total()}`}</strong>
      <Show when={skip()}><span class="sel-skip">{skip()}</span></Show>
    </div>
  );
}

const applyLabel = (v: S.VerbKey, n: number, o: S.Opts) =>
  v === "fail" ? `Mark ${n} failed…` : v === "run" && o.mode === "now" ? `Run ${n} now…` : v === "ready" ? `Move ${n} to ready` : `${S.VERBS[v].name.replace(/ (on|to)$/, "")} ${n}`;

function StepForm(props: { sel: Selection; verb: S.VerbKey; exits: readonly S.SelExit[]; onApply: () => void; children: unknown }) {
  const n = () => S.eligible(props.verb, props.sel.picked(), props.sel.opts()).length;
  return (
    <form class="sel-step" novalidate aria-label={S.VERBS[props.verb].label.replace("…", "")} onSubmit={(e) => { e.preventDefault(); props.onApply(); }}>
      <StepHead sel={props.sel} verb={props.verb} />
      <Show when={S.VERBS[props.verb].form}><div class="sel-fields">{props.children as never}</div></Show>
      <Show when={props.sel.problem()}><p class="error small sel-problem" role="alert">{props.sel.problem()}</p></Show>
      <div class="sel-step-actions">
        <button type="button" class="btn ghost small" onClick={props.sel.back}>Back</button>
        <button class="btn small primary" disabled={!n()}>{applyLabel(props.verb, n(), props.sel.opts())}</button>
      </div>
    </form>
  );
}

function Fields(props: { sel: Selection; verb: S.VerbKey; channel: SelChannel; exits: readonly S.SelExit[]; targets: string[]; projects: { slug: string; title: string }[] }) {
  const o = () => props.sel.opts();
  const set = props.sel.set;
  const exit = () => props.exits.find((e) => e.name === o().exit);
  const ProjectField = () => (
    <label class="sel-field">Project
      <select value={o().project ?? ""} onChange={(e) => set({ project: e.currentTarget.value || undefined })}>
        <option value="">Choose…</option>
        <For each={props.projects}>{(p) => <option value={p.slug}>{p.title}</option>}</For>
      </select>
    </label>
  );
  return (
    <Switch>
      <Match when={props.verb === "run"}>
        <label class="sel-field">Agent<select value={o().for ?? ""} onChange={(e) => set({ for: e.currentTarget.value })}><For each={props.targets}>{(h) => <option value={h}>@{h}</option>}</For></select></label>
        <div class="sel-field"><span id="sel-when">When</span>
          <div class="segmented" role="group" aria-labelledby="sel-when">
            <For each={RUN_MODES}>{([mode, label]) => <button type="button" aria-pressed={o().mode === mode} aria-describedby="sel-when-help" onClick={() => set({ mode })}>{label}</button>}</For>
          </div>
        </div>
        <span class="muted small sel-help" id="sel-when-help">{RUN_MODES.find(([m]) => m === o().mode)?.[2]}</span>
      </Match>
      <Match when={props.verb === "tag" || props.verb === "untag"}><ProjectField /></Match>
      {/* Only when some selected thread's retry may re-pin (can.retry_repin); a ticked box re-pins only those. */}
      <Match when={props.verb === "retry" && props.sel.picked().some((t) => t.can["retry_repin"])}><label class="check sel-field"><input type="checkbox" checked={!!o().repin} onChange={(e) => set({ repin: e.currentTarget.checked })} /> Re-pin to active configuration (--repin)</label></Match>
      <Match when={props.verb === "priority"}>
        <label class="sel-field sel-narrow">Priority<input type="number" min="0" max="65535" inputmode="numeric" placeholder="0–65535" value={o().priority ?? ""} disabled={!!o().clear} onInput={(e) => set({ priority: e.currentTarget.value })} /></label>
        <label class="check sel-field"><input type="checkbox" checked={!!o().clear} onChange={(e) => set({ clear: e.currentTarget.checked })} /> Clear the override (back to {props.channel.priority})</label>
      </Match>
      <Match when={props.verb === "ref"}><label class="sel-field sel-wide">Ref<input placeholder="key=value, e.g. github.pr=https://…" autocomplete="off" value={o().ref ?? ""} onInput={(e) => set({ ref: e.currentTarget.value })} /></label></Match>
      <Match when={props.verb === "reply"}>
        <label class="sel-field sel-wide">Message<input placeholder="Posted on every selected thread" autocomplete="off" value={o().body ?? ""} onInput={(e) => set({ body: e.currentTarget.value })} /></label>
        <label class="check sel-field"><input type="checkbox" checked={!!o().resume} onChange={(e) => set({ resume: e.currentTarget.checked })} /> Wake the waiting ones (--resume)</label>
      </Match>
      <Match when={props.verb === "exit"}>
        <label class="sel-field">Exit<select value={o().exit ?? ""} onChange={(e) => set({ exit: e.currentTarget.value })}><For each={props.exits}>{(e) => <option value={e.name}>{cap(e.name.replace(/_/g, " "))}</option>}</For></select></label>
        <label class="sel-field sel-wide">Summary <Show when={!exit()?.summary_required}><span class="muted">(optional)</span></Show><input autocomplete="off" value={o().summary ?? ""} onInput={(e) => set({ summary: e.currentTarget.value })} /></label>
        <Show when={S.takesReason(exit())}><label class="sel-field sel-wide">Reason <Show when={!exit()?.reason_required}><span class="muted">(optional)</span></Show><input autocomplete="off" value={o().reason ?? ""} onInput={(e) => set({ reason: e.currentTarget.value })} /></label></Show>
      </Match>
      <Match when={props.verb === "fail"}><label class="sel-field sel-wide">Reason<input autocomplete="off" value={o().reason ?? ""} onInput={(e) => set({ reason: e.currentTarget.value })} /></label></Match>
    </Switch>
  );
}

/** The red-edged confirm for cancel, mark failed, rework and run now: count, successors, what happens, the titles. */
function Confirm(props: { sel: Selection; tab: string; onGo: () => void }) {
  const v = () => props.sel.verb()!;
  const o = () => props.sel.opts();
  const list = () => S.eligible(v(), props.sel.picked(), o());
  // The threads a cascade also reaches that you can see, each once however many selected rows lead to it.
  const below = () => S.cascadeCount(list());
  const successors = () => below().n;
  const more = () => (below().more ? "+" : "");
  const red = () => v() !== "run";
  const go = () => ({ cancel: o().cascade ? `Cancel ${S.threadsWord(list().length)} and ${successors()}${more()} ${successors() === 1 && !more() ? "successor" : "successors"}` : `Cancel ${S.threadsWord(list().length)}`, fail: `Mark ${S.threadsWord(list().length)} failed`, rework: `Rework ${S.threadsWord(list().length)}`, run: `Run ${S.threadsWord(list().length)} now` } as Record<string, string>)[v()];
  const what = () => ({
    cancel: props.tab === "Done" ? "They show under Done as Cancelled." : `They leave ${props.tab} and show under Done as Cancelled.`,
    fail: `They end as Failed: “${o().reason?.trim()}”. Retry brings them back.`,
    rework: "Each is redone as a new thread here; the originals stay.",
    run: `@${o().for} starts them at once, ahead of its queue.`,
  } as Record<string, string>)[v()];
  return (
    <div class="sel-step sel-confirm" classList={{ danger: red() }} role="group" aria-label={`Confirm ${S.VERBS[v()].name.toLowerCase()}`}>
      <div class="sel-confirm-line">
        <StepHead sel={props.sel} verb={v()} class="sel-confirm-head" />
        <Show when={v() === "cancel" && successors()}>
          <label class="check sel-cascade"><input type="checkbox" checked={!!o().cascade} onChange={(e) => props.sel.set({ cascade: e.currentTarget.checked })} /> with successors <span class="muted">({successors()}{more()})</span></label>
        </Show>
        <div class="sel-step-actions">
          <button type="button" class={`btn small ${red() ? "danger" : "primary"}`} data-go onClick={props.onGo}>{go()}</button>
          <button type="button" class="btn ghost small" onClick={props.sel.back}>Back</button>
        </div>
      </div>
      <p class="muted small sel-what">{what()}</p>
      <details class="sel-titles">
        <summary>{list().slice(0, 5).map((t) => t.title).join(" · ")}<Show when={list().length > 5}> <span class="muted">and {list().length - 5} more</span></Show></summary>
        <ol><For each={list()}>{(t) => <li><StateIcon state={t.state} />{t.title}</li>}</For></ol>
      </details>
    </div>
  );
}

function Progress(props: { job: Batch }) {
  let text!: HTMLSpanElement;
  onMount(() => text.focus({ preventScroll: true }));
  const total = () => props.job.ids.length;
  const done = () => props.job.done.length;
  const bad = () => props.job.done.filter((x) => !x.ok).length;
  return (
    <div class="sel-step sel-running" aria-busy="true">
      <span ref={text} tabIndex={-1} class="sel-progress-text" role="status" aria-live="polite">{S.VERBS[props.job.verb].ing} {done()} of {S.threadsWord(total())}…<Show when={bad()}> <span class="sel-bad">{bad()} refused</span></Show></span>
      <span class="sel-track" role="progressbar" aria-valuemin={0} aria-valuemax={total()} aria-valuenow={done()} aria-label="Threads done"><i style={{ width: `${Math.round((done() / total()) * 100)}%` }} /></span>
    </div>
  );
}

function Results(props: { sel: Selection; r: Batch; tab: string }) {
  let first!: HTMLButtonElement;
  onMount(() => first?.focus({ preventScroll: true }));
  const ok = () => props.r.done.filter((x) => x.ok).length;
  const bad = () => props.r.done.filter((x) => !x.ok);
  const row = (id: string) => props.sel.rows().find((t) => t.id === id);
  const skipped = () => (props.r.skipped ? ` · ${props.r.skipped} skipped` : "");
  return (
    <Show when={bad().length} fallback={
      <div class="sel-step sel-results ok-all" role="status">
        <span class="sel-result-text"><Icon name="check" /><strong>{ok()} {S.VERBS[props.r.verb].past}</strong>{skipped()}</span>
        <div class="sel-step-actions"><button ref={first} type="button" class="btn ghost small" onClick={props.sel.dismiss}>Dismiss</button></div>
      </div>
    }>
      <div class="sel-step sel-results" role="status">
        <span class="sel-result-text"><Icon name="alert" /><strong>{ok()} {S.VERBS[props.r.verb].past}, {bad().length} refused</strong>{skipped()}</span>
        <ul class="sel-refused-list" aria-label="Refused">
          <For each={bad()}>{(x) => <li><A href={`/t/${x.id}`}>{row(x.id)?.title ?? x.id}</A><span class="sel-reason">{x.why}</span><span class="muted">· {props.sel.current(x.id) ? `now ${S.lower(stateLabel(props.sel.current(x.id)!.state))}` : `no longer in ${props.tab}`}</span></li>}</For>
        </ul>
        <div class="sel-step-actions">
          <button ref={first} type="button" class="btn small" onClick={props.sel.keepFailed}>Select the {bad().length} failed</button>
          <button type="button" class="btn ghost small" onClick={props.sel.dismiss}>Dismiss</button>
        </div>
      </div>
    </Show>
  );
}

/** Esc (an open menu first, then the step row, then the mode) and Ctrl/Cmd+A while the mode is on. */
export function useSelectKeys(s: Selection) {
  const onKey = (e: KeyboardEvent) => {
    if (!s.on() || e.defaultPrevented) return;
    const t = e.target instanceof Element ? e.target : null;
    if (t?.closest(".channel-dock, details.menu[open]")) return;
    if (e.key === "Escape") {
      if (s.busy()) return;
      e.preventDefault();
      if (s.verb()) s.back();
      else s.leave();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
      if (t?.matches("input:not([type=checkbox]), textarea, select, [contenteditable]")) return;
      e.preventDefault();
      if (!s.busy()) s.selectAll();
    }
  };
  onMount(() => document.addEventListener("keydown", onKey));
  onCleanup(() => document.removeEventListener("keydown", onKey));
}
