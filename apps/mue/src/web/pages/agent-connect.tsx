// Approving the machine your own agent runs on (ADR 0027): `mue host connect` on that machine gave you this link and a check
// code. You see which machine it is, choose its model and workspace, and approve; the machine then connects by itself.
import { A, useSearchParams } from "@solidjs/router";
import { createEffect, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { agoText, api, ApiError } from "../api.ts";
import { kept } from "../resource.ts";
import { projectProblem } from "./project-edit.tsx";

interface Ask {
  state: "waiting" | "approved" | "connected" | "refused";
  check: string;
  machine: { name: string; os: string; arch: string; runtime_mode: string; run?: string; workspace?: string };
  from: string;
  asked_at: string;
  runs: string[];
  workspaces: string[];
  agent: { handle: string; replaces: boolean } | null;
}

/** Once approved, how often the page looks whether the machine has connected. */
const LOOK_MS = 2_000;
const OS: Record<string, string> = { darwin: "macOS", linux: "Linux", win32: "Windows" };
const ACCESS: Record<string, string> = { "full-access": "It runs commands there without asking." };

export function AgentConnectPage() {
  const [sp] = useSearchParams();
  const code = () => (typeof sp["code"] === "string" ? sp["code"] : "");
  const [asked, { refetch, mutate }] = createResource(() => code() || null, (c) => api<Ask>("me.agent.connect.get", {}, undefined, { code: c }));
  const last = kept<Ask>(asked, code);
  // A look that failed keeps the last answer, but a request that ran out is over, whatever it said before.
  const over = () => { const e = last.error(); return e instanceof ApiError && e.problem["code"] === "connect_gone"; };
  const view = () => (over() ? undefined : last());
  const [run, setRun] = createSignal<string | null>(null);
  const [workspace, setWorkspace] = createSignal<string | null>(null);
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  createEffect(() => {
    if (view()?.state !== "approved") return;
    const timer = setInterval(() => void refetch(), LOOK_MS);
    onCleanup(() => clearInterval(timer));
  });
  // Preselected: what the agent there proposed, or the only one there is. Never a guess among several.
  const only = (list: string[]) => (list.length === 1 ? list[0]! : "");
  const picked = () => ({ run: run() ?? view()?.machine.run ?? only(view()?.runs ?? []), workspace: workspace() ?? view()?.machine.workspace ?? only(view()?.workspaces ?? []) });
  const answer = async (approve: boolean) => {
    setBusy(true);
    setErr("");
    try {
      mutate(await api<Ask>("me.agent.connect", {}, { code: code(), approve, ...(approve ? picked() : {}) }));
    } catch (e) {
      setErr(projectProblem(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="page agent-page">
      <Show when={code()} fallback={<><h1>Connect a machine</h1><p class="muted">Open the link your agent gave you, or start on <A href="/agent">your agent's page</A>.</p></>}>
        <Show when={view()} fallback={<><h1>Connect a machine</h1>{last.error() ? <div class="error" role="alert">{projectProblem(last.error())}</div> : <p class="muted small" role="status">Loading…</p>}</>}>{(v) => (<>
          <Show when={v().state === "waiting"} fallback={<>
            <h1>{v().state === "connected" ? "Connected" : v().state === "approved" ? "Approved" : "Turned down"}</h1>
            <p role="status">
              {v().state === "connected" ? <><span class="strong">{v().machine.name}</span> runs <span class="strong">@{v().agent?.handle}</span>. It answers as soon as it has started there; you can go back to your conversation.</>
                : v().state === "approved" ? <>Waiting for <span class="strong">{v().machine.name}</span> to connect. Nothing more to do here.</>
                : <>Nothing was connected. That machine has no access to your agent.</>}
            </p>
            <p><A href="/agent">Your agent</A></p>
          </>}>
            <h1>Connect this machine to your agent?</h1>
            <p>It will run <Show when={v().agent} fallback="your own agent">{(a) => <span class="strong">@{a().handle}</span>}</Show>, which answers as your assistant.</p>
            <dl class="agent-machine">
              <dt>Machine</dt><dd>{v().machine.name} <span class="muted small">{OS[v().machine.os] ?? v().machine.os} {v().machine.arch}</span></dd>
              <dt>Asked from</dt><dd>{v().from}, {agoText(v().asked_at)}</dd>
              <dt>Check code</dt><dd><span class="agent-check">{v().check}</span><br /><span class="muted small">It must match the code your agent shows you.</span></dd>
              <dt>Access</dt><dd>{v().machine.runtime_mode} <span class="muted small">{ACCESS[v().machine.runtime_mode] ?? "Set on that machine."}</span></dd>
            </dl>
            <form class="agent-run" onSubmit={(e) => { e.preventDefault(); void answer(true); }}>
              <Picker id="connect-run" label="Model" placeholder="Choose a model" list={v().runs} value={picked().run} disabled={busy()} onPick={setRun} />
              <Picker id="connect-workspace" label="Workspace" placeholder="Choose a workspace" list={v().workspaces} value={picked().workspace} disabled={busy()} onPick={setWorkspace} />
              <Show when={v().agent?.replaces}><p class="muted small">This signs out the machine your agent runs on now.</p></Show>
              <p class="muted small">Approve only if you started this yourself. Whoever has that machine reads what you write to your assistant.</p>
              <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
              <button type="submit" class="btn primary" disabled={busy() || !picked().run || !picked().workspace}>{busy() ? "Connecting…" : "Connect and start"}</button>{" "}
              <button type="button" class="btn ghost" disabled={busy()} onClick={() => void answer(false)}>Not mine</button>
            </form>
          </Show>
        </>)}</Show>
      </Show>
    </div>
  );
}

function Picker(props: { id: string; label: string; placeholder: string; list: string[]; value: string; disabled: boolean; onPick: (v: string) => void }) {
  return (
    <label>{props.label}<select id={props.id} disabled={props.disabled} value={props.value} onChange={(e) => props.onPick(e.currentTarget.value)}>
      <option value="" disabled selected={!props.value}>{props.placeholder}</option>
      <For each={props.list}>{(x) => <option value={x} selected={x === props.value}>{x}</option>}</For>
    </select></label>
  );
}
