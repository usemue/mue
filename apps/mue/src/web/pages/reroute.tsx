// Channel reroutes (`mue reroute`, ADR 0023): the banner on a rerouted channel, the dialog that sets one, and what one
// changes, as the channel, thread and Operations pages show it.
import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js";
import { ago, api, problemText, until } from "../api.ts";
import { joinOptions, modelOf, type OptionChanges, type OptionValue, parseRunKey, type RunOption, type RunOptions } from "../../domain/run-key.ts";
import { RUNTIME_MODES, runtimeAboveCap } from "../../domain/runtime-mode.ts";
import { loaded } from "../resource.ts";
import { Icon } from "../icons.tsx";

export interface RerouteView {
  id: string; channel: { id: string; path: string }; reason: string; by: string; at: string; until: string | null;
  changes: { field: string; from: string; to: string }[]; prompt: string | null; prompt_add: string | null;
}
interface Offers { handle: string; offline: boolean; wrappers: { runs: string[]; options: Record<string, RunOption[]>; workspaces: string[]; runtime_mode: string | null }[] }
interface Options { may: "admin" | "lead" | null; script: boolean; run_key: string; options: RunOptions; workspace: string; agents: (Offers & { works: boolean })[]; leads: (Offers & { project: string | null })[] }
interface Result { changes: RerouteView["changes"]; agents: { handle: string; offers: boolean; refuses?: string; offline: string | null }[]; leads: { handle: string; project: string | null; offers: boolean; refuses?: string; why: string | null }[]; waiting: number; running: number; stuck: { thread: string; why: string }[]; replaced: { by: string; reason: string } | null; warnings: string[] }

const FIELD: Record<string, string> = { run: "Run", workspace: "Workspace", worktree: "Worktree", runtime_mode: "Permissions", options: "Options", agents: "Agents", prompt: "Prompt", max_concurrent: "At most at once", runs_on: "Runs on" };

const offerWords = (x: { offers: boolean; refuses?: string }) => (x.offers ? "offers the run" : x.refuses ? `does not offer the run with these options: ${x.refuses}` : "does not offer the run");

/** "by @ada 5m ago, until Dec 24, 09:00". */
export const rerouteWhen = (r: RerouteView) => `by @${r.by} ${ago(r.at) === "now" ? "just now" : `${ago(r.at)} ago`}${r.until ? `, until ${new Date(r.until).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} (${until(r.until)})` : ", until it is lifted"}`;

export function RerouteChanges(props: { changes: RerouteView["changes"]; prompt?: string | null }) {
  return (
    <>
      <ul class="reroute-changes small"><For each={props.changes}>{(c) => <li><span class="muted">{FIELD[c.field] ?? c.field}</span> {c.from} → <strong>{c.to}</strong></li>}</For></ul>
      <Show when={props.prompt}><details class="small"><summary>What the prompt says</summary><pre>{props.prompt}</pre></details></Show>
    </>
  );
}

/** The options a form shows for a model: what it takes (`takes`), and what is set beneath (`base`) that it does not, to take off. */
export const optionRows = (takes: readonly RunOption[], base: RunOptions): RunOption[] =>
  [...takes, ...Object.keys(base).filter((id) => !takes.some((o) => o.id === id)).map((id): RunOption => ({ id, type: "select", values: [] }))];

/** What a model takes beside the effort (`--option`): each stays as it is beneath, is set, or is taken off. */
export function OptionFields(props: { rows: RunOption[]; base: RunOptions; keeps: string; changes: OptionChanges; disabled?: boolean; onChange: (changes: OptionChanges) => void }) {
  const now = (id: string) => (!(id in props.changes) ? "" : props.changes[id] === null ? "off" : `=${props.changes[id]}`);
  const pick = (o: RunOption, choice: string) => {
    const { [o.id]: _, ...rest } = props.changes;
    const value: OptionValue | null = choice === "off" ? null : o.type === "boolean" ? choice === "=true" : choice.slice(1);
    props.onChange(choice ? { ...rest, [o.id]: value } : rest);
  };
  return (
    <For each={props.rows}>{(o) => (
      <label>{o.id}<select disabled={props.disabled} value={now(o.id)} onChange={(e) => pick(o, e.currentTarget.value)}>
        <option value="">{o.id in props.base ? `${props.keeps}: ${props.base[o.id]}` : "Not set: the model's default"}</option>
        <For each={o.type === "boolean" ? ["true", "false"] : o.values ?? []}>{(v) => <option value={`=${v}`} selected={now(o.id) === `=${v}`}>{o.type === "boolean" ? (v === "true" ? "On" : "Off") : v}</option>}</For>
        <Show when={o.id in props.base}><option value="off" selected={now(o.id) === "off"}>Take it off</option></Show>
      </select></label>
    )}</For>
  );
}

/** Lift one after asking; throws what the server refuses. False when the person said no. */
export async function liftReroute(path: string, channelId: string): Promise<boolean> {
  if (!confirm(`Lift the reroute on #${path}? Everything not started goes back to the channel's own run, agents and prompt. Work under way finishes as it is.`)) return false;
  await api("channels.reroute.lift", { id: channelId });
  return true;
}

export function RerouteBanner(props: { reroute: RerouteView; canLift: boolean; onLift: () => void }) {
  return (
    <section class="card note reroute-banner" aria-label="This channel is rerouted">
      <div class="reroute-head">
        <div><strong>Rerouted</strong> <span class="muted small">{rerouteWhen(props.reroute)}</span><div>{props.reroute.reason}</div></div>
        <Show when={props.canLift}><button class="btn small" onClick={props.onLift}>Lift</button></Show>
      </div>
      <RerouteChanges changes={props.reroute.changes} prompt={props.reroute.prompt ?? props.reroute.prompt_add} />
    </section>
  );
}

/** Send one channel's work to other agents, on another run or prompt, until it is lifted. */
export function RerouteDialog(props: { channel: { id: string; path: string; reroute: RerouteView | null }; open: boolean; onClose: () => void; onSet: () => void }) {
  let dialog!: HTMLDialogElement;
  createEffect(() => {
    if (props.open && !dialog.open) dialog.showModal();
    if (!props.open && dialog.open) dialog.close();
  });
  return (
    <dialog ref={dialog} class="wf-dialog" aria-labelledby="reroute-title" onClose={props.onClose}>
      <div class="wf-dialog-head">
        <h2 id="reroute-title">Reroute · #{props.channel.path}</h2>
        <button class="btn ghost icon-btn" aria-label="Close" onClick={() => dialog.close()}><Icon name="close" /></button>
      </div>
      <Show when={props.open}><RerouteForm channel={props.channel} onSet={props.onSet} onClose={() => dialog.close()} /></Show>
    </dialog>
  );
}

function RerouteForm(props: { channel: { id: string; path: string; reroute: RerouteView | null }; onSet: () => void; onClose: () => void }) {
  const [options] = createResource(() => api<Options>("channels.reroute.get", { id: props.channel.id }));
  const [agents, setAgents] = createSignal<string[]>([]);
  const [run, setRun] = createSignal("");
  const [chosen, setOptions] = createSignal<OptionChanges>({});
  const [workspace, setWorkspace] = createSignal("");
  const [worktree, setWorktree] = createSignal("");
  const [mode, setMode] = createSignal("");
  const [promptAs, setPromptAs] = createSignal<"" | "prompt_add" | "prompt">("");
  const [prompt, setPrompt] = createSignal("");
  const [cap, setCap] = createSignal("");
  const [runsOn, setRunsOn] = createSignal("");
  const [reason, setReason] = createSignal("");
  const [end, setEnd] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [checked, setChecked] = createSignal<Result | null>(null);
  // The wrappers that would take the work: of the chosen agents, or those that work here, or where nobody does the leads'
  // (whose wakes no ceiling keeps back). A run is listed where it would start: in the workspace and permissions chosen.
  const taking = createMemo(() => {
    const o = loaded(options), workers = (o?.agents ?? []).filter((a) => (agents().length ? agents().includes(a.handle) : a.works));
    return workers.length ? workers.flatMap((a) => a.wrappers).filter((w) => !runtimeAboveCap(mode() || undefined, w.runtime_mode ?? undefined)) : (o?.leads ?? []).flatMap((l) => l.wrappers);
  });
  const union = (of: (w: Offers["wrappers"][number]) => string[], now: string) => [...new Set([...taking().flatMap(of), ...(now ? [now] : [])])].sort();
  // The channel's options hold on its own model; another starts with none.
  const base = (): RunOptions => { const o = loaded(options); return o && (!run() || modelOf(run()) === modelOf(o.run_key)) ? o.options : {}; };
  const optionList = createMemo(() => {
    const o = loaded(options);
    if (!o || o.script) return [];
    const there = taking().filter((w) => w.workspaces.includes(workspace() || o.workspace));
    return optionRows(joinOptions(there.map((w) => w.options[modelOf(run() || o.run_key)] ?? [])), base());
  });
  // Only what the form shows is sent: a choice made for another model or agent is not.
  const changed = () => Object.fromEntries(Object.entries(chosen()).filter(([id]) => optionList().some((o) => o.id === id)));
  const fields = () => ({
    ...(agents().length ? { agents: agents() } : {}),
    ...(run() ? { run: parseRunKey(run()) } : {}),
    ...(Object.keys(changed()).length ? { options: changed() } : {}),
    ...(workspace() ? { workspace: workspace() } : {}),
    ...(worktree() ? { worktree: worktree() === "yes" } : {}),
    ...(mode() ? { runtime_mode: mode() } : {}),
    ...(promptAs() ? { [promptAs()]: prompt() } : {}),
    ...(cap() ? { max_concurrent: Number(cap()) } : {}),
    ...(runsOn() ? { runs_on: runsOn() } : {}),
  });
  // What a check said stands for the form as it was then.
  createEffect(() => { fields(); setChecked(null); });
  const send = async (check: boolean) => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api<Result>("channels.reroute", { id: props.channel.id }, { ...fields(), check, reason: reason(), ...(end() ? { until: new Date(end()).toISOString() } : {}) });
      if (check) return void setChecked(r);
      props.onSet();
      props.onClose();
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Show when={!options.error} fallback={<p class="error" role="alert">{problemText(options.error)}</p>}>
      <Show when={loaded(options)} fallback={<p class="muted small" role="status">Loading…</p>}>{(o) => (
        <form class="wf-editor" aria-label="Reroute this channel" onSubmit={(e) => { e.preventDefault(); void send(false); }}>
          <p class="muted small">Work not started here moves until you lift it; work under way finishes as it is. What you leave out stays the channel's, and its exits and schedules never change.</p>
          <Show when={props.channel.reroute}>{(r) => <p class="small">This takes the place of the reroute set {rerouteWhen(r())}: {r().reason}</p>}</Show>
          <fieldset class="reroute-agents">
            <legend>Agents (none chosen: the channel's)</legend>
            <For each={o().agents} fallback={<p class="muted small">No agent can stand in here.</p>}>{(a) => (
              <label class="check"><input type="checkbox" checked={agents().includes(a.handle)} onChange={(e) => setAgents(e.currentTarget.checked ? [...agents(), a.handle] : agents().filter((h) => h !== a.handle))} /> @{a.handle}<Show when={a.works || a.offline}><span class="muted small"> {[a.works ? "works here" : "", a.offline ? "offline" : ""].filter(Boolean).join(", ")}</span></Show></label>
            )}</For>
          </fieldset>
          <Show when={o().leads.length}><p class="small muted">Leads that run as this channel does: {o().leads.map((l) => `@${l.handle}${l.project ? ` (${l.project})` : ""}`).join(", ")}</p></Show>
          <Show when={!o().script} fallback={<p class="muted small">This channel runs a script: only its agents and how many run at once can change.</p>}>
            <label>Run<select value={run()} onChange={(e) => { setRun(e.currentTarget.value); setOptions({}); }}>
              <option value="">The channel's: {o().run_key}</option>
              <For each={union((w) => (w.workspaces.includes(workspace() || o().workspace) ? w.runs : []), run()).filter((k) => k !== o().run_key)}>{(k) => <option value={k} selected={k === run()}>{k}</option>}</For>
            </select></label>
            <OptionFields rows={optionList()} base={base()} keeps="The channel's" changes={chosen()} onChange={setOptions} />
            <label>Prompt<select value={promptAs()} onChange={(e) => setPromptAs(e.currentTarget.value as "prompt")}>
              <option value="">The channel's</option>
              <option value="prompt_add">The channel's, after a note</option>
              <option value="prompt">Another prompt in its place</option>
            </select></label>
            <Show when={promptAs()}><label>{promptAs() === "prompt" ? "The prompt" : "The note"}<textarea required rows={5} value={prompt()} onInput={(e) => setPrompt(e.currentTarget.value)} /></label></Show>
          </Show>
          <details>
            <summary class="small">More</summary>
            <Show when={!o().script}>
              <label>Workspace<select value={workspace()} onChange={(e) => setWorkspace(e.currentTarget.value)}>
                <option value="">The channel's: {o().workspace}</option>
                <For each={union((w) => w.workspaces, workspace()).filter((k) => k !== o().workspace)}>{(k) => <option value={k} selected={k === workspace()}>{k}</option>}</For>
              </select></label>
              <label>Worktree<select value={worktree()} onChange={(e) => setWorktree(e.currentTarget.value)}><option value="">The channel's</option><option value="yes">Its own worktree</option><option value="no">No worktree</option></select></label>
              <label>Permissions (runtime_mode)<select value={mode()} onChange={(e) => setMode(e.currentTarget.value)}><option value="">The channel's</option><For each={RUNTIME_MODES}>{(m) => <option value={m}>{m}</option>}</For></select></label>
              <label>Runs on<select value={runsOn()} onChange={(e) => setRunsOn(e.currentTarget.value)}><option value="">The channel's</option><option value="pool">Any of its agents</option><option value="owner">The lineage owner's own agents</option></select></label>
            </Show>
            <label>At most at once<input type="number" min="1" placeholder="The channel's" value={cap()} onInput={(e) => setCap(e.currentTarget.value)} /></label>
          </details>
          <label>Reason<input required placeholder="Why, for whoever lifts it" value={reason()} onInput={(e) => setReason(e.currentTarget.value)} /></label>
          <label>Until (optional)<input type="datetime-local" value={end()} onInput={(e) => setEnd(e.currentTarget.value)} /></label>
          <Show when={checked()}>{(r) => (
            <div class="card note" role="status">
              <strong>Nothing has changed yet. This would:</strong>
              <RerouteChanges changes={r().changes} />
              <p class="small">{r().waiting} not started would move; {r().running} under way would finish as they are.</p>
              <For each={r().agents}>{(a) => <div class="small">{a.offers ? "✓" : "✗"} @{a.handle} {offerWords(a)}{a.offline ? ` (${a.offline === "none" ? "no wrapper" : a.offline})` : ""}</div>}</For>
              <For each={r().leads}>{(l) => <div class="small">{l.offers && !l.why ? "✓" : "✗"} Lead @{l.handle}{l.project ? ` (${l.project})` : ""} {offerWords(l)}{l.why ? `; it could not wake: ${l.why}` : ""}</div>}</For>
              <For each={r().stuck}>{(s) => <div class="small">✗ {s.thread}: {s.why}</div>}</For>
              <For each={r().warnings}>{(w) => <div class="small">{w}</div>}</For>
            </div>
          )}</Show>
          <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
          <div class="wf-editor-actions">
            <button class="btn primary" disabled={busy() || !reason().trim() || !Object.keys(fields()).length}>{busy() ? "Working…" : "Reroute"}</button>
            <button type="button" class="btn" disabled={busy() || !Object.keys(fields()).length} onClick={() => void send(true)}>Check</button>
            <button type="button" class="btn ghost" disabled={busy()} onClick={props.onClose}>Cancel</button>
          </div>
        </form>
      )}</Show>
    </Show>
  );
}
