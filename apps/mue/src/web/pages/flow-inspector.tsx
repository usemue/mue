// The flow canvas's side panel: one channel's design (who does the work, the model, the prompt, the workers,
// the exits) edited in place. Edits stay pending per channel until saved; saving writes the channel file (and
// its prompt file) as one configuration draft, merged at once by a channel admin, otherwise proposed.
import { A } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { api, problemText } from "../api.ts";
import { editChannel, relativeChannel, type ChannelEdit, type ExitKind, type RunEdit } from "../channel-yaml.ts";
import { movedPath } from "../../domain/channel-move.ts";
import { type AdvertRun, joinOptions, optionProblem, runFieldsKey, type RunOption, type RunOptions } from "../../domain/run-key.ts";
import { Icon } from "../icons.tsx";
import { me, type ChannelRow } from "../store.ts";
import { OptionFields } from "./reroute.tsx";

export type Kind = "agent" | "code" | "people" | "conversation";
export interface Design {
  id: string;
  file: string;
  kind: Kind;
  run: RunEdit | null;
  run_own: boolean;
  prompt_file: string | null;
  prompt_users: number;
  policies: string[];
  script_file: string | null;
  workers: string[];
  workers_own: boolean;
  agents: string[] | null;
  max_concurrent: number | null;
  hard_concurrency: number | null;
  /** Who runs its threads (ADR 0020): `owner`, each lineage owner's own agents; `pool`, any work holder. */
  runs_on?: "owner" | "pool";
  /** The channel's reroute (ADR 0023); every other field here is as configured, without it. */
  reroute?: { by: string; reason: string } | null;
  schedules: number;
  exits: { name: string; kind: ExitKind; description: string; targets: string[]; new_lineage: string[] }[];
  on_error: string | null;
  /** A router's path, for the experiment page (ADR 0008). */
  experiment?: string | null;
}
export interface Advert { runs: AdvertRun[]; workspaces: string[]; runtime_mode?: string; environments?: { name: string }[]; runner?: string }
export interface MemberInfo { id: string; handle: string; name: string; kind: "human" | "agent"; teams: string[]; disabled: boolean; own_agent_of?: string | null; wrapper?: { advert: Partial<Advert> | null } | null }
export interface Members { members: MemberInfo[]; teams: { name: string; title: string }[] }

/** A route drawn on the canvas but not saved yet: `exit` (new or existing) will start a thread in `to`. */
export interface Link { exit: string; kind: ExitKind; to: string }
export interface Pending {
  title?: string;
  description?: string;
  run?: RunEdit;
  workers?: string[];
  dispatch?: "auto" | "manual" | "off";
  paused?: boolean;
  max_concurrent?: number | null;
  hard_concurrency?: number | null;
  exitText?: Record<string, string>;
  links?: Link[];
  prompt?: string;
  /** Write the prompt file other channels share instead of giving this channel its own. */
  promptShared?: boolean;
}

export const KIND_ICON = { agent: "bot", code: "code", people: "person", conversation: "chat" } as const;
export const KIND_LABEL: Record<Kind, string> = { agent: "agent", code: "deterministic code", people: "people", conversation: "conversation" };
export const EXIT_KIND: Record<ExitKind, string> = { settle: "Hands on", wait: "Waits", fail: "Fails" };
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const exitLabel = (name: string) => name.replace(/_/g, " ");
const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/"));

/** Which agent members a set of work principals lets in (a person's own agent only by name or team, ADR 0027). */
function agentsFor(principals: readonly string[], members: readonly MemberInfo[]): MemberInfo[] {
  return members.filter((m) => m.kind === "agent" && !m.disabled && principals.some((p) =>
    (!m.own_agent_of && (p === "all" || p === "kind:agent")) || p === `member:${m.handle}` || (p.startsWith("team:") && m.teams.includes(p.slice(5)))));
}
/** Whether its machine has the environment the run names (ADR 0029); a cloud runner's are not in its advert. */
const hasEnvironment = (m: MemberInfo, run: RunEdit) => !run.environment || !!m.wrapper?.advert?.runner || !!m.wrapper?.advert?.environments?.some((e) => e.name === run.environment);
const runsModel = (m: MemberInfo, run: RunEdit) => hasEnvironment(m, run) && !!m.wrapper?.advert?.runs?.some((r) => r.provider === run.provider && r.model === run.model && !optionProblem({ runs: [{ ...r, efforts: ["default"] }] }, runFieldsKey({ ...run, effort: "default" }), run.options ?? {}));

export function Inspector(props: {
  row: ChannelRow;
  design: Design;
  rows: Map<string, ChannelRow>;
  members: Members | undefined;
  pending: Pending;
  setPending: (p: Pending) => void;
  onSaved: () => void;
  onClose: () => void;
  select: (id: string) => void;
  /** Whether moving it under `parent` (null: the top level) is saved at once rather than proposed. */
  mayMove: (parent: string | null) => boolean;
  onMove: (parent: string | null) => Promise<{ status: "saved" | "proposed"; path: string }>;
}) {
  const d = () => props.design;
  const p = () => props.pending;
  const patch = (x: Partial<Pending>) => props.setPending({ ...p(), ...x });
  const dirty = () => Object.keys(p()).length > 0;
  const rev = () => me()?.config.rev ?? "";
  // The channel's own file (edits keep its comments) and the prompt as it is now.
  const [source] = createResource(() => ({ file: d().file, rev: rev() }), (k) => api<{ text: string }>("config.file", {}, undefined, { path: k.file }));
  const [prompt] = createResource(() => (d().prompt_file ? { file: d().prompt_file!, rev: rev() } : null), (k) => api<{ text: string }>("config.file", {}, undefined, { path: k.file }).then((r) => r.text, () => ""));
  const [busy, setBusy] = createSignal(false);
  const [msg, setMsg] = createSignal("");
  const [err, setErr] = createSignal("");

  const run = () => p().run ?? d().run;
  const workers = () => p().workers ?? d().workers;
  const members = () => props.members?.members ?? [];
  const agents = createMemo(() => members().filter((m) => m.kind === "agent" && !m.disabled));
  // Every provider · model a wrapper advertises, with the efforts it offers; the current one even if nobody does.
  const models = createMemo(() => {
    const out = new Map<string, { provider: string; model: string; efforts: Set<string>; by: string[] }>();
    for (const m of agents()) for (const r of m.wrapper?.advert?.runs ?? []) {
      const k = `${r.provider}:${r.model}`;
      const e = out.get(k) ?? { provider: r.provider, model: r.model, efforts: new Set<string>(), by: [] };
      for (const x of r.efforts ?? []) e.efforts.add(x);
      e.by.push(m.handle);
      out.set(k, e);
    }
    const r = run();
    if (r && !out.has(`${r.provider}:${r.model}`)) out.set(`${r.provider}:${r.model}`, { provider: r.provider, model: r.model, efforts: new Set(), by: [] });
    return out;
  });
  const workspaces = createMemo(() => [...new Set(agents().flatMap((m) => m.wrapper?.advert?.workspaces ?? []))].sort());
  const allowed = createMemo(() => agentsFor(workers(), members()));
  const runners = createMemo(() => { const r = run(); return r ? allowed().filter((m) => runsModel(m, r)) : []; });
  const setRun = (x: { [K in keyof RunEdit]?: RunEdit[K] | undefined }) => {
    const next: Record<string, unknown> = { ...(run() ?? { adapter: "t3code", workspace: workspaces()[0] ?? "monorepo", provider: "", model: "" }), ...x };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    patch({ run: next as unknown as RunEdit });
  };
  /** The efforts the chosen model is advertised with (any, when nobody advertises it), plus the current one. */
  const efforts = () => {
    const r = run(), m = r && models().get(`${r.provider}:${r.model}`);
    const list = m?.efforts.size ? [...m.efforts] : EFFORTS;
    return r?.effort && !list.includes(r.effort) ? [...list, r.effort] : list;
  };
  const pickModel = (key: string) => {
    const m = models().get(key);
    if (!m) return;
    const effort = run()?.effort && (m.efforts.has(run()!.effort!) || !m.efforts.size) ? run()!.effort : [...m.efforts][0];
    // Another model takes other options: it starts with none.
    setRun({ provider: m.provider, model: m.model, ...(effort ? { effort } : {}), options: undefined });
  };
  /** What the chosen model takes beside the effort, and what is set that nobody advertises for it. */
  const options = createMemo((): RunOption[] => {
    const r = run();
    if (!r) return [];
    const takes = joinOptions(agents().flatMap((m) => m.wrapper?.advert?.runs ?? []).filter((x) => x.provider === r.provider && x.model === r.model).map((x) => x.options ?? []));
    return [...takes, ...Object.entries(r.options ?? {}).filter(([id]) => !takes.some((o) => o.id === id)).map(([id, v]): RunOption => ({ id, type: "select", values: [String(v)] }))];
  });
  const giveToAgent = () => {
    const first = [...models().values()][0];
    setRun({ provider: first?.provider ?? "claudeAgent", model: first?.model ?? "claude-opus-5-5", effort: first ? [...first.efforts][0] ?? "high" : "high" });
  };

  const promptText = () => p().prompt ?? prompt() ?? "";
  const promptOwnFile = () => d().prompt_file && d().prompt_users <= 1;
  const exitText = (name: string, fallback: string) => p().exitText?.[name] ?? fallback;
  const links = () => p().links ?? [];

  const principalLabel = (x: string) => {
    if (x === "all") return "Everyone";
    if (x === "kind:agent") return "Any agent";
    if (x === "kind:human") return "Any person";
    if (x.startsWith("role:")) return `Any ${x.slice(5)}`;
    if (x.startsWith("team:")) return props.members?.teams.find((t) => t.name === x.slice(5))?.title ?? x.slice(5);
    return `@${x.slice(7)}`;
  };
  const principalNote = (x: string) => {
    const r = run();
    if (!x.startsWith("member:") || !r) return null;
    const m = members().find((y) => y.handle === x.slice(7));
    if (!m || m.kind !== "agent") return null;
    if (!m.wrapper?.advert) return { ok: false, text: "has not connected yet" };
    return runsModel(m, r) ? { ok: true, text: `runs ${r.model}` } : { ok: false, text: hasEnvironment(m, r) ? `doesn't run ${r.model}` : `has no environment ${r.environment}` };
  };
  const candidates = createMemo(() => {
    const taken = new Set(workers());
    return [
      ...agents().map((m) => ({ value: `member:${m.handle}`, label: `@${m.handle} (agent)` })),
      ...members().filter((m) => m.kind === "human" && !m.disabled).map((m) => ({ value: `member:${m.handle}`, label: `@${m.handle}` })),
      ...(props.members?.teams ?? []).map((t) => ({ value: `team:${t.name}`, label: `Team: ${t.title}` })),
      { value: "kind:agent", label: "Any agent" }, { value: "kind:human", label: "Any person" },
    ].filter((c) => !taken.has(c.value));
  });

  const save = async () => {
    if (busy() || !dirty()) return;
    setErr("");
    setMsg("");
    const x = p();
    const e: ChannelEdit = {};
    if (x.title !== undefined) e.title = x.title;
    if (x.description !== undefined) e.description = x.description;
    if (x.run) e.run = x.run;
    if (x.workers) e.workers = x.workers;
    if (x.dispatch) e.dispatch = x.dispatch;
    if (x.paused !== undefined) e.paused = x.paused;
    if (x.max_concurrent !== undefined) e.max_concurrent = x.max_concurrent;
    if (x.hard_concurrency !== undefined) e.hard_concurrency = x.hard_concurrency;
    if (x.exitText || x.links?.length) {
      const exits: NonNullable<ChannelEdit["exits"]> = {};
      for (const [name, text] of Object.entries(x.exitText ?? {})) exits[name] = { description: text };
      for (const l of x.links ?? []) {
        const to = props.rows.get(l.to);
        if (!to) continue;
        const ex = (exits[l.exit] ??= {});
        if (!d().exits.some((y) => y.name === l.exit)) ex.kind = l.kind;
        ex.add = [...(ex.add ?? []), relativeChannel(props.row.path, to.path)];
      }
      e.exits = exits;
    }
    const files: Record<string, string> = {};
    if (x.prompt !== undefined) {
      if (d().prompt_file && (promptOwnFile() || x.promptShared)) files[d().prompt_file!] = x.prompt;
      else {
        files[`${dirOf(d().file)}/prompt.md`] = x.prompt;
        e.prompt = "prompt.md";
      }
    }
    setBusy(true);
    try {
      if (Object.keys(e).length) files[d().file] = editChannel(source()?.text ?? (await api<{ text: string }>("config.file", {}, undefined, { path: d().file })).text, e);
      const draft = await api("config.drafts.create", {}, { files, title: `Flow: ${props.row.path}` });
      if (props.row.admin) {
        await api("config.drafts.merge", { id: draft.id }, { expected_version: draft.version, diff_hash: draft.diff_hash });
        setMsg("Saved.");
      } else {
        await api("config.drafts.propose", { id: draft.id });
        setMsg("Proposed: an admin approves it from Needs me.");
      }
      props.onSaved();
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside class="fi" aria-label={`Design of #${props.row.path}`} onKeyDown={(e) => e.key === "Escape" && props.onClose()}>
      <header class={`fi-head k-${d().kind}`}>
        <span class="fnode-tile"><Icon name={KIND_ICON[d().kind]} /></span>
        <div class="fi-head-text">
          <span class="fi-path">#{props.row.path}</span>
          <input class="fi-title" aria-label="Title" value={p().title ?? props.row.title} onInput={(e) => patch({ title: e.currentTarget.value })} />
        </div>
        <button class="btn ghost icon-btn" aria-label="Close" onClick={props.onClose}><Icon name="close" /></button>
      </header>
      <div class="fi-body">
        <div class="fi-links">
          <span class={`fi-kind k-${d().kind}`}>{KIND_LABEL[d().kind]}</span>
          <A href={`/c/${props.row.path}`} class="fi-open">Open channel <Icon name="arrow" /></A>
          <Show when={d().experiment}>{(x) => <A href={`/experiment/${x()}`} class="fi-open">Open experiment <Icon name="arrow" /></A>}</Show>
        </div>
        <label>Description<textarea rows={2} value={p().description ?? props.row.description ?? ""} placeholder="What this step is for, in a line" onInput={(e) => patch({ description: e.currentTarget.value })} /></label>

        <Place row={props.row} rows={props.rows} mayMove={props.mayMove} onMove={props.onMove} />

        <section class="fi-section">
          <h3>Who does the work</h3>
          <Show when={d().kind === "code"}>
            <p class="fi-note">Runs <code>{d().script_file}</code>; edit the script in Configuration.</p>
          </Show>
          <Show when={d().kind === "conversation"}>
            <p class="fi-note">No process: a place to talk. Nothing is dispatched here.</p>
          </Show>
          <Show when={d().kind === "people" && !p().run}>
            <p class="fi-note">People take these threads and pick the exit.</p>
            <button class="btn small" onClick={giveToAgent}><Icon name="bot" />Give it to an agent</button>
          </Show>
          <Show when={(d().kind === "agent" || (d().kind === "people" && p().run)) && run()}>{(r) => (
            <div class="fi-run">
              <label>Model
                <select value={`${r().provider}:${r().model}`} onChange={(e) => pickModel(e.currentTarget.value)}>
                  <For each={[...models().entries()]}>{([k, m]) => <option value={k}>{m.model} · {m.provider}{m.by.length ? "" : " (no worker runs it)"}</option>}</For>
                </select>
              </label>
              <div class="fi-grid">
                <label>Effort
                  <select value={r().effort ?? ""} onChange={(e) => setRun({ effort: e.currentTarget.value || undefined })}>
                    <option value="">Default</option>
                    <For each={efforts()}>{(x) => <option value={x}>{x}</option>}</For>
                  </select>
                </label>
                <label>Workspace
                  <input list="fi-workspaces" value={r().workspace} onInput={(e) => setRun({ workspace: e.currentTarget.value })} />
                  <datalist id="fi-workspaces"><For each={workspaces()}>{(w) => <option value={w} />}</For></datalist>
                </label>
              </div>
              <Show when={options().length}>
                <div class="fi-grid"><OptionFields rows={options()} base={{}} keeps="" changes={r().options ?? {}} onChange={(o) => setRun({ options: Object.keys(o).length ? (o as RunOptions) : undefined })} /></div>
              </Show>
              <div class="fi-grid">
                <label>Access
                  <select value={r().runtime_mode ?? ""} onChange={(e) => setRun({ runtime_mode: e.currentTarget.value || undefined })}>
                    <option value="">The worker's own</option>
                    <For each={[...new Set(["auto", "full-access", ...(r().runtime_mode ? [r().runtime_mode!] : [])])]}>{(x) => <option value={x}>{x}</option>}</For>
                  </select>
                </label>
                <label class="check fi-check"><input type="checkbox" checked={!!r().worktree} onChange={(e) => setRun({ worktree: e.currentTarget.checked })} />Own git worktree</label>
              </div>
              <Show when={r().environment}><p class="fi-note">Environment: {r().environment}.</p></Show>
              <Show when={!d().run_own && d().run && !p().run}><p class="fi-note">Set by the channel's base file; saving gives this channel its own.</p></Show>
              <p class={runners().length ? "fi-note ok" : "fi-note warn"}>
                {runners().length ? `Run by ${runners().map((m) => `@${m.handle}`).join(", ")}.` : allowed().length ? `None of the agents allowed here runs ${r().model}${Object.keys(r().options ?? {}).length ? " with these options" : ""}${r().environment ? ` in environment ${r().environment}` : ""}.` : "No agent may work here yet: add one under Workers."}
              </p>
            </div>
          )}</Show>
        </section>

        <Show when={d().kind === "agent" || p().run}>
          <section class="fi-section">
            <h3>Prompt</h3>
            <textarea class="fi-prompt" rows={12} spellcheck={false} placeholder="What the agent does here, step by step." value={promptText()} onInput={(e) => patch({ prompt: e.currentTarget.value })} />
            <p class="fi-note">
              <Show when={d().prompt_file} fallback={<>Saved as <code>{dirOf(d().file)}/prompt.md</code>.</>}>
                <code>{d().prompt_file}</code>
                <Show when={d().prompt_users > 1}> · shared with {d().prompt_users - 1} other channel{d().prompt_users > 2 ? "s" : ""}</Show>
              </Show>
            </p>
            <Show when={d().prompt_users > 1 && p().prompt !== undefined}>
              <label class="check"><input type="checkbox" checked={!!p().promptShared} onChange={(e) => patch({ promptShared: e.currentTarget.checked })} />Change it for all {d().prompt_users} channels (otherwise this channel gets its own copy)</label>
            </Show>
            <Show when={d().policies.length}><p class="fi-note">Also follows {d().policies.map((x) => x.split("/").pop()).join(", ")}.</p></Show>
          </section>
        </Show>

        <Show when={d().kind !== "conversation"}>
          <section class="fi-section">
            <h3>Workers</h3>
            <ul class="fi-chips">
              <For each={workers()}>{(x) => {
                const note = () => principalNote(x);
                return (
                  <li class="fi-chip" classList={{ warn: note()?.ok === false }} title={note()?.text}>
                    {principalLabel(x)}<Show when={note()}>{(n) => <span class="fi-chip-note">{n().ok ? "✓" : "!"}</span>}</Show>
                    <button aria-label={`Remove ${principalLabel(x)}`} onClick={() => patch({ workers: workers().filter((y) => y !== x) })}><Icon name="close" /></button>
                  </li>
                );
              }}</For>
              <li>
                <select class="fi-add" aria-label="Add a worker" value="" onChange={(e) => { const v = e.currentTarget.value; e.currentTarget.value = ""; if (v) patch({ workers: [...workers(), v] }); }}>
                  <option value="">+ Add</option>
                  <For each={candidates()}>{(c) => <option value={c.value}>{c.label}</option>}</For>
                </select>
              </li>
            </ul>
            <Show when={!d().workers_own && !p().workers}><p class="fi-note">Inherited from the parent channel.</p></Show>
            <Show when={d().agents}><p class="fi-note">Sensitive tree: only agents matching {d().agents!.join(", ")} are offered work.</p></Show>
          </section>

          <section class="fi-section">
            <h3>Exits</h3>
            <ul class="fi-exits">
              <For each={d().exits}>{(x) => (
                <li class={`fi-exit k-${x.kind}`}>
                  <div class="fi-exit-head"><span class="fi-exit-name">{exitLabel(x.name)}</span><span class="fi-exit-kind">{EXIT_KIND[x.kind]}</span></div>
                  <input aria-label={`What ${exitLabel(x.name)} means`} placeholder="When to take it" value={exitText(x.name, x.description)} onInput={(e) => patch({ exitText: { ...p().exitText, [x.name]: e.currentTarget.value } })} />
                  <Show when={x.targets.length || links().some((l) => l.exit === x.name)}>
                    <div class="fi-targets">
                      <Icon name="arrow" />
                      <For each={x.targets}>{(t) => <button class="fi-target" onClick={() => props.select(t)}>#{props.rows.get(t)?.path ?? t}</button>}</For>
                      <For each={links().filter((l) => l.exit === x.name)}>{(l) => <span class="fi-target new">#{props.rows.get(l.to)?.path}</span>}</For>
                    </div>
                  </Show>
                </li>
              )}</For>
              <For each={[...new Set(links().filter((l) => !d().exits.some((x) => x.name === l.exit)).map((l) => l.exit))]}>{(name) => (
                <li class={`fi-exit new k-${links().find((l) => l.exit === name)!.kind}`}>
                  <div class="fi-exit-head"><span class="fi-exit-name">{exitLabel(name)}</span><span class="fi-exit-kind">new · {EXIT_KIND[links().find((l) => l.exit === name)!.kind]}</span></div>
                  <div class="fi-targets"><Icon name="arrow" /><For each={links().filter((l) => l.exit === name)}>{(l) => <span class="fi-target new">#{props.rows.get(l.to)?.path}</span>}</For></div>
                </li>
              )}</For>
            </ul>
            <Show when={d().on_error}><p class="fi-note">On error, work goes to <button class="fi-target" onClick={() => props.select(d().on_error!)}>#{props.rows.get(d().on_error!)?.path}</button>.</p></Show>
            <p class="fi-note">Drag from a step's right handle to another step to add a route.</p>
          </section>

          <section class="fi-section">
            <h3>Dispatch</h3>
            <div class="fi-seg" role="radiogroup" aria-label="Dispatch">
              <For each={[["auto", "Automatic"], ["manual", "Manual"], ["off", "Off"]] as const}>{([v, l]) => (
                <button role="radio" aria-checked={(p().dispatch ?? props.row.dispatch ?? "auto") === v} onClick={() => patch({ dispatch: v })}>{l}</button>
              )}</For>
            </div>
            <div class="fi-grid">
              <label>At most at once<input type="number" min="1" placeholder="No limit" value={(p().max_concurrent !== undefined ? p().max_concurrent : d().max_concurrent) ?? ""} onInput={(e) => patch({ max_concurrent: e.currentTarget.value ? Math.max(1, Number(e.currentTarget.value)) : null })} /></label>
              <label title="hard_concurrency: while a step here runs, its wrapper runs at most this many steps in all, whatever its capacity">At most on its wrapper<input type="number" min="1" placeholder="No limit" value={(p().hard_concurrency !== undefined ? p().hard_concurrency : d().hard_concurrency) ?? ""} onInput={(e) => patch({ hard_concurrency: e.currentTarget.value ? Math.max(1, Math.floor(Number(e.currentTarget.value))) : null })} /></label>
              <label class="check fi-check"><input type="checkbox" checked={p().paused ?? !!props.row.paused} onChange={(e) => patch({ paused: e.currentTarget.checked })} />Paused</label>
            </div>
          </section>
        </Show>
      </div>
      <footer class="fi-foot">
        <span class="fi-status" role="status">{err() ? <span class="error">{err()}</span> : dirty() ? "Unsaved changes" : msg()}</span>
        <button class="btn ghost small" disabled={!dirty() || busy()} onClick={() => { props.setPending({}); setErr(""); }}>Discard</button>
        <button class="btn primary small" disabled={!dirty() || busy() || source.loading} onClick={save}>{busy() ? "Saving…" : props.row.admin ? "Save" : "Propose"}</button>
      </footer>
    </aside>
  );
}

/** Where the channel sits: under which parent. Moving takes its sub-channels along. */
function Place(props: { row: ChannelRow; rows: Map<string, ChannelRow>; mayMove: (parent: string | null) => boolean; onMove: (parent: string | null) => Promise<{ status: "saved" | "proposed"; path: string }> }) {
  const [to, setTo] = createSignal(props.row.parent_id ?? "");
  const [busy, setBusy] = createSignal(false);
  const [msg, setMsg] = createSignal("");
  const [err, setErr] = createSignal("");
  const all = createMemo(() => [...props.rows.values()].sort((a, b) => a.path.localeCompare(b.path)));
  const mine = (c: ChannelRow) => c.path === props.row.path || c.path.startsWith(`${props.row.path}/`);
  const subs = () => all().filter(mine).length - 1;
  const target = () => (to() ? props.rows.get(to()) : undefined);
  const changed = () => to() !== (props.row.parent_id ?? "");
  const path = () => movedPath(all().map((c) => c.path), props.row.path, target()?.path ?? "");
  const move = async () => {
    setBusy(true);
    setErr("");
    setMsg("");
    try {
      const r = await props.onMove(to() || null);
      setTo(props.row.parent_id ?? "");
      setMsg(r.status === "saved" ? `Moved to #${r.path}.` : `Proposed moving it to #${r.path}: an admin approves it from Needs me.`);
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="fi-section">
      <h3>Place</h3>
      <label>Inside
        <select value={to()} disabled={busy()} onChange={(e) => { setTo(e.currentTarget.value); setMsg(""); setErr(""); }}>
          <option value="">The top level</option>
          <For each={all().filter((c) => !mine(c))}>{(c) => <option value={c.id}>#{c.path}</option>}</For>
        </select>
      </label>
      <Show when={changed()} fallback={<Show when={msg()}><p class="fi-note ok" role="status">{msg()}</p></Show>}>
        <p class="fi-note">
          Becomes <code>#{path()}</code>{subs() ? `, with its ${subs()} sub-channel${subs() > 1 ? "s" : ""}` : ""}. Routes in the configuration follow it; links, scripts and webhook URLs that name <code>#{props.row.path}</code> do not.
          {props.mayMove(to() || null) ? " Saved when you may change every file the move touches; otherwise it is proposed to an admin." : ""}
        </p>
        <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
        <div class="flink-actions">
          <button class="btn ghost small" disabled={busy()} onClick={() => setTo(props.row.parent_id ?? "")}>Cancel</button>
          <button class="btn primary small" disabled={busy()} onClick={move}>{busy() ? "Moving…" : props.mayMove(to() || null) ? "Move" : "Propose move"}</button>
        </div>
      </Show>
    </section>
  );
}
