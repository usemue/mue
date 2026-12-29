// Your own agent (ADR 0027): the one that leads your assistants, on your machine and your subscription, or hosted in the cloud. This page
// connects its machine (a prompt for a coding agent there, or commands with a ticket shown once to your own session) and chooses what it runs, from what
// that machine, or the cloud, offers. `mue agent`, `mue agent-setup`, `mue agent-host` and `mue agent-run` do the same.
import { A } from "@solidjs/router";
import { createEffect, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { agoText, api } from "../api.ts";
import { projectHref } from "../project-board.ts";
import { kept } from "../resource.ts";
import { projectProblem } from "./project-edit.tsx";

interface OwnAgent {
  handle: string;
  suspended: boolean;
  machine: { state: "online" | "offline" | "none"; last_seen_at: string | null; runs: string[]; workspaces: string[] };
  run: { key: string; workspace: string; offered: boolean } | null;
  projects: { slug: string; title: string; problem: string | null; waiting: string | null }[];
}
interface MyAgent { enabled: boolean; setup_prompt: string; policy: "local_only" | "local_first" | "cloud"; hosting: Hosting | null; agent: OwnAgent | null }
/** The cloud instead of a machine: null where nobody is hosted. */
interface Hosting {
  on: boolean;
  /** It may run there without asking anyone. */
  allowed: boolean;
  asked_at: string | null;
  refused: { what: "rejected" | "ended"; at: string; by: string | null } | null;
  vendor: string;
  runs: string[];
  workspaces: string[];
  spent: string | null;
}
interface Setup { handle: string; install_url: string; command: string; run: string; expires_in: string }

/** While the machine is being connected, how often the page looks again. */
const LOOK_MS = 5_000;

export function AgentPage() {
  const [mine, { refetch }] = createResource(() => api<MyAgent>("me.agent"));
  const view = kept<MyAgent>(mine);
  const agent = () => view()?.agent ?? null;
  const [setup, setSetup] = createSignal<Setup | null>(null);
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const hosting = () => view()?.hosting ?? null;
  createEffect(() => {
    if (!view() || agent()?.machine.state === "online" || (hosting()?.on && !setup())) return;
    const timer = setInterval(() => void refetch(), LOOK_MS);
    onCleanup(() => clearInterval(timer));
  });
  // Connected: its ticket is spent.
  createEffect(() => { if (agent()?.machine.state === "online") setSetup(null); });
  const connect = async () => {
    setBusy(true);
    setErr("");
    try {
      setSetup(await api<Setup>("me.agent.setup", {}, {}));
      void refetch();
    } catch (e) {
      setErr(projectProblem(e));
    } finally {
      setBusy(false);
    }
  };
  /** Ask for the cloud, move there, or take the request back. */
  const host = async (cancel: boolean) => {
    setBusy(true);
    setErr("");
    try {
      await (cancel ? api("me.agent.host.cancel") : api("me.agent.host", {}, {}));
    } catch (e) {
      setErr(projectProblem(e));
    } finally {
      setBusy(false);
      void refetch(); // a refusal can mean it was answered meanwhile
    }
  };
  /** The cloud instead of a machine, or how far a request for it is. */
  const cloud = () => (
    <Show when={hosting() && !hosting()!.on && hosting()}>{(h) => (
      <section aria-labelledby="agent-cloud">
        <h2 id="agent-cloud" class="section-heading">{h().allowed ? "Or in the cloud" : "No machine that can stay on?"}</h2>
        <Show when={!h().asked_at && h().refused}>{(r) => <p>{r().what === "ended" ? "An administrator stopped hosting it" : "Your last request was turned down"} {agoText(r().at)}{r().by ? ` (@${r().by})` : ""}.</p>}</Show>
        <Show when={h().asked_at} fallback={<>
          <p class="muted small">It can run in the cloud, on your organization's account.{h().allowed ? "" : " An administrator approves it first."}</p>
          <p><button type="button" class="btn" disabled={busy()} onClick={() => void host(false)}>{h().allowed ? "Run it in the cloud" : "Request a hosted cloud assistant"}</button></p>
        </>}>{(at) => (<>
          <p role="status">You asked for a hosted assistant {agoText(at())}. An administrator has it in Needs me.</p>
          <p><button type="button" class="btn small" disabled={busy()} onClick={() => void host(true)}>Take the request back</button></p>
        </>)}</Show>
      </section>
    )}</Show>
  );
  /** The prompt for a coding agent on that machine, which does the rest but the approval; by hand is the other way. */
  const setUp = (label: string) => (
    <Show when={!setup()}>
      <CopyPrompt text={view()!.setup_prompt} />
      <p class="muted small">No coding agent on that machine? {connectButton(label)}</p>
      <Show when={view()!.policy === "local_first" && !hosting()}><p class="muted small">No machine that can stay on? Ask your administrator.</p></Show>
    </Show>
  );
  const connectButton = (label: string) => <button type="button" class="btn small" disabled={busy()} onClick={() => void connect()}>{busy() ? "Making a ticket…" : label}</button>;
  return (
    <div class="page agent-page">
      <h1>Your agent</h1>
      <Show when={view()} fallback={view.error() ? <div class="error" role="alert">{projectProblem(view.error())}</div> : <p class="muted small" role="status">Loading…</p>}>{(v) => (<>
        <Show when={agent()} fallback={
          <Show when={v().enabled} fallback={<p class="muted">Own agents are not turned on here. An administrator can turn them on.</p>}>
            <p>Your agent answers as your assistant. It runs on your own machine, with your own subscription{hosting() ? ", or in the cloud" : ""}. Only you and administrators can give it work, or let a channel do so. What others write on that work reaches it as information, not as instructions.</p>
            {setUp("Set it up by hand")}
            {cloud()}
          </Show>
        }>{(a) => (<>
          <p><span class="strong">@{a().handle}</span> leads your assistants, {hosting()?.on ? "in the cloud" : "on your own machine and subscription"}. Only you and administrators can give it work, or let a channel do so. What others write on that work reaches it as information, not as instructions.</p>
          <Show when={a().suspended}><div class="error" role="alert">Your agent is suspended. An administrator can restore it.</div></Show>
          <section aria-labelledby="agent-machine">
            <h2 id="agent-machine" class="section-heading">{hosting() ? "1. Where it runs" : "1. Its machine"}</h2>
            <Show when={hosting()?.on && hosting()}>{(h) => (<>
              <p role="status"><span class="ok">In the cloud ({h().vendor}), on your organization's account.</span> It wakes when you write.</p>
              <p class="muted small">{h().spent}.</p>
              <Show when={!a().suspended}><details><summary>Use your own machine instead</summary>{setUp("Connect it by hand")}</details></Show>
            </>)}</Show>
            <Show when={!hosting()?.on}><p role="status">
              <Show when={a().machine.state === "online"} fallback={<span class="error">{a().machine.state === "none" ? "Not connected yet. Your messages wait for it." : `Offline, last heard from ${agoText(a().machine.last_seen_at!)}. Your messages wait for it.`}</span>}><span class="ok">Connected.</span></Show>
            </p></Show>
            <Show when={!hosting()?.on && !setup() && !a().suspended && a().machine.state !== "online"}>
              <Show when={a().machine.state === "offline"}><p class="muted small">Start T3 Code and <code>mue host run</code> on that machine again. Or connect another machine in its place:</p></Show>
              {setUp(a().machine.state === "none" ? "Connect it by hand" : "Connect another by hand")}
            </Show>
            <Show when={!a().suspended}>{cloud()}</Show>
          </section>
        </>)}</Show>
        <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
        <Show when={setup()}>{(s) => (
          <ol class="agent-steps">
            <li>On the machine your agent will run on, install T3 Code and open it, then <a href={s().install_url} target="_blank" rel="noreferrer">install the Mue command</a>.</li>
            <li>Connect it. This works once, within {s().expires_in}:<pre>{s().command}</pre></li>
            <li>Keep it running:<pre>{s().run}</pre></li>
          </ol>
        )}</Show>
        <Show when={agent()}>{(a) => (<>
          <Show when={a().machine.runs.length > 0 || a().run}><RunForm agent={a()} hosting={hosting()} onSaved={() => void refetch()} /></Show>
          <Show when={a().projects.length}>
            <h2 class="section-heading">What it leads</h2>
            <div class="list"><For each={a().projects}>{(p) => (
              <div class="row"><span class="row-title"><A class="strong" href={projectHref({}, { p: p.slug })}>{p.title}</A><Show when={p.problem ?? p.waiting}>{(s) => <span class="muted small session-detail">{s()}</span>}</Show></span></div>
            )}</For></div>
          </Show>
        </>)}</Show>
      </>)}</Show>
    </div>
  );
}

/** The setup prompt, to paste into a coding agent on the machine. It holds no secret: approving is done here, after. */
function CopyPrompt(props: { text: string }) {
  const [said, setSaid] = createSignal("");
  let box: HTMLPreElement | undefined;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.text);
      setSaid("Copied.");
    } catch {
      getSelection()?.selectAllChildren(box!);
      setSaid("Select and copy the text above.");
    }
  };
  return (
    <section class="agent-prompt" aria-labelledby="agent-prompt-title">
      <h2 id="agent-prompt-title" class="section-heading">Copy setup prompt for your agent</h2>
      <p class="muted small">Paste it into Claude Code, Codex or another coding agent on the machine this should run on. It has no secret in it. That agent then gives you a link, where you approve the machine.</p>
      <pre ref={box}>{props.text}</pre>
      <p><button type="button" class="btn primary" onClick={() => void copy()}>Copy setup prompt</button> <span class="muted small" role="status">{said()}</span></p>
    </section>
  );
}

/** What the agent runs: a model and a workspace its machine offers, or the cloud while it runs there. Nothing is chosen for them, but the only one there is. */
function RunForm(props: { agent: OwnAgent; hosting: Hosting | null; onSaved: () => void }) {
  const [run, setRun] = createSignal<string | null>(null);
  const [workspace, setWorkspace] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [msg, setMsg] = createSignal<{ ok: boolean; text: string } | null>(null);
  const only = (list: string[]) => (list.length === 1 ? list[0]! : "");
  const there = () => (props.hosting?.on ? props.hosting : null);
  const runs = () => [...(there()?.runs ?? []), ...props.agent.machine.runs];
  const model = () => run() ?? props.agent.run?.key ?? only(runs());
  /** The place that offers the picked model has the workspaces: one kept from the other place is chosen anew. */
  const workspaces = () => (there()?.runs.includes(model()) ? there()!.workspaces : props.agent.machine.workspaces);
  const picked = () => ({ run: model(), workspace: workspace() ?? (run() === null || workspaces().includes(props.agent.run?.workspace ?? "") ? props.agent.run?.workspace : undefined) ?? only(workspaces()) });
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api("me.agent.run", {}, picked());
      setRun(null);
      setWorkspace(null);
      setMsg({ ok: true, text: "Saved. It answers with this from its next message on." });
      props.onSaved();
    } catch (e) {
      setMsg({ ok: false, text: projectProblem(e) });
    } finally {
      setBusy(false);
    }
  };
  const same = () => props.agent.run?.key === picked().run && props.agent.run?.workspace === picked().workspace;
  /** What was chosen stays in the list when the machine no longer offers it, and says so. */
  const options = (list: string[], now: string | undefined) => (now && !list.includes(now) ? [now, ...list] : list);
  const label = (x: string, list: string[]) => (list.includes(x) ? x : `${x} (not offered now)`);
  return (
    <form class="agent-run" aria-labelledby="agent-run-title" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <h2 id="agent-run-title" class="section-heading">2. What it runs</h2>
      <p class="muted small">{props.agent.run ? "It stays the same when you start a new conversation." : "It does not answer until you choose. This is what your machine offers."}{there() ? " Your organization chose what it can run in the cloud." : ""}</p>
      <label>Model<select id="agent-run-key" disabled={busy()} value={picked().run} onChange={(e) => { setMsg(null); setRun(e.currentTarget.value); if (!workspaces().includes(workspace() ?? "")) setWorkspace(null); }}>
        <option value="" disabled>Choose a model</option>
        <For each={options(runs(), props.agent.run?.key)}>{(k) => <option value={k} selected={k === picked().run}>{label(k, runs())}</option>}</For>
      </select></label>
      <label>Workspace<select id="agent-run-workspace" disabled={busy()} value={picked().workspace} onChange={(e) => { setMsg(null); setWorkspace(e.currentTarget.value); }}>
        <option value="" disabled>Choose a workspace</option>
        <For each={options(workspaces(), props.agent.run?.workspace)}>{(w) => <option value={w} selected={w === picked().workspace}>{label(w, workspaces())}</option>}</For>
      </select></label>
      <Show when={props.agent.run && !props.agent.run.offered && !msg()}><p class="error" role="alert">{there() ? "Your organization" : "Your machine"} does not offer this now, so your agent does not start. Choose another.</p></Show>
      <Show when={msg()}>{(m) => <p class={m().ok ? "ok" : "error"} role={m().ok ? "status" : "alert"}>{m().text}</p>}</Show>
      <button type="submit" class="btn primary" disabled={busy() || !picked().run || !picked().workspace || same()}>{busy() ? "Saving…" : props.agent.run ? "Change" : "Use this"}</button>
    </form>
  );
}

/** The way to your agent's page, on People, where own agents are on or you have one. */
export function OwnAgentLink() {
  const [mine] = createResource(() => api<MyAgent>("me.agent"));
  const view = kept<MyAgent>(mine);
  return (
    <Show when={view()?.enabled || view()?.agent}>
      <section id="settings-agent" class="settings-section" tabIndex={-1} aria-labelledby="settings-agent-title">
        <h2 id="settings-agent-title" class="section-heading">Your agent</h2>
        <p class="muted small">{view()?.agent ? `@${view()!.agent!.handle} leads your assistants ${view()!.hosting?.on ? "in the cloud" : "on your own machine"}.` : "An agent of your own can lead your assistants."} <A href="/agent">{view()?.agent ? "Its machine and what it runs" : "Set it up"}</A></p>
      </section>
    </Show>
  );
}
