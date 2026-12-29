// Channel workflows (ops.schedules) and its incoming webhook: run, add, edit, turn off.
// Runs go through the workflows.run route; edits are configuration drafts merged by a channel admin.
import { A } from "@solidjs/router";
import { createEffect, createResource, createSignal, For, Index, Show } from "solid-js";
import { api, problemText } from "../api.ts";
import { me } from "../store.ts";
import { Icon } from "../icons.tsx";
import { removeWorkflow, setHookAuth, setWorkflowEnabled, upsertWorkflow, workflowId, type HookAuth, type WorkflowSpec } from "../channel-yaml.ts";
import { DAYS, describe, parseSimple, toCron, workflowName } from "../workflow-schedule.ts";

export interface WorkflowChannel {
  id: string;
  path: string;
  admin: boolean;
  can_post: boolean;
  workflows: WorkflowSpec[];
  hooks: { auth: HookAuth; url?: string } | null;
}

export async function runWorkflow(ch: WorkflowChannel, w: WorkflowSpec): Promise<{ id: string }> {
  return api("workflows.run", { id: ch.id, workflow: w.id });
}

async function saveChannel(ch: WorkflowChannel, change: (source: string) => string, title: string): Promise<void> {
  const path = `channels/${ch.path}/channel.yaml`;
  const f = await api("config.file", {}, undefined, { path });
  const text = change(f.text);
  if (text === f.text) return;
  const d = await api("config.drafts.create", {}, { files: { [path]: text }, title });
  await api("config.drafts.merge", { id: d.id }, { expected_version: d.version, diff_hash: d.diff_hash });
}

const HOOK_MODES: [HookAuth | "", string, string][] = [
  ["", "Off", "This channel takes no webhooks."],
  ["standard-webhooks", "Signed", "Senders sign each delivery (Standard Webhooks). An admin creates a secret URL and a signing secret."],
  ["secret-url-only", "Secret URL", "Anyone holding the secret URL can post. No signature."],
  ["none", "Open URL, no secret", "A fixed URL with no secret: anyone who can reach this server can post. Use it on a private network only."],
];

export function WorkflowsDialog(props: { channel: WorkflowChannel; open: boolean; onClose: () => void; onChanged: () => void }) {
  let dialog!: HTMLDialogElement;
  createEffect(() => {
    if (props.open && !dialog.open) dialog.showModal();
    if (!props.open && dialog.open) dialog.close();
  });
  const [editing, setEditing] = createSignal<WorkflowSpec | "new" | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [ran, setRan] = createSignal<{ id: string; title: string } | null>(null);
  const act = async (fn: () => Promise<void>) => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  const change = (fn: (s: string) => string, title: string) => act(async () => {
    await saveChannel(props.channel, fn, title);
    props.onChanged();
  });
  const run = (w: WorkflowSpec) => act(async () => {
    const r = await runWorkflow(props.channel, w);
    setRan({ id: r.id, title: workflowName(w.title) });
    props.onChanged();
  });
  return (
    <dialog ref={dialog} class="wf-dialog" aria-labelledby="wf-dialog-title" onClose={props.onClose}>
      <div class="wf-dialog-head">
        <h2 id="wf-dialog-title">Workflows · #{props.channel.path}</h2>
        <button class="btn ghost icon-btn" aria-label="Close" onClick={() => dialog.close()}><Icon name="close" /></button>
      </div>
      <p class="muted small">A workflow posts one thread in this channel on its schedule, or when you run it now. The channel's queue takes it from there.</p>
      <Show when={ran()}>{(r) => <p class="ok" role="status">Posted “{r().title}”. <A href={`/t/${r().id}`} onClick={() => dialog.close()}>Open thread</A></p>}</Show>
      <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
      <Show when={editing()} fallback={
        <>
          <Show when={props.channel.workflows.length} fallback={<p class="muted">No workflows yet.</p>}>
            <ul class="wf-list">
              <For each={props.channel.workflows}>{(w) => (
                <li class="wf-item">
                  <div class="wf-item-text">
                    <strong>{workflowName(w.title)}</strong>
                    <Show when={!w.enabled}><span class="chip st-waiting">Off</span></Show>
                    <div class="muted small">{describe(w.cron, w.tz)}</div>
                    <Show when={w.swarm}>{(sw) => <div class="muted small">Its run may start a swarm owned by @{sw().owner}, limit {sw().limit.toLocaleString()} weighted tokens{sw().max_running ? `, at most ${sw().max_running} running` : ""}</div>}</Show>
                  </div>
                  <div class="wf-item-actions">
                    <Show when={props.channel.can_post}><button class="btn small primary" disabled={busy()} onClick={() => run(w)}>Run now</button></Show>
                    <Show when={props.channel.admin}>
                      <button class="btn small ghost" disabled={busy()} onClick={() => setEditing(w)}>Edit</button>
                      <button class="btn small ghost" disabled={busy()} onClick={() => change((s) => setWorkflowEnabled(s, w.id, !w.enabled), `${w.enabled ? "Turn off" : "Turn on"} workflow ${w.id} in ${props.channel.path}`)}>{w.enabled ? "Turn off" : "Turn on"}</button>
                    </Show>
                  </div>
                </li>
              )}</For>
            </ul>
          </Show>
          <Show when={props.channel.admin}><button class="btn" disabled={busy()} onClick={() => setEditing("new")}>New workflow</button></Show>
          <WebhookSection channel={props.channel} busy={busy()} change={change} />
        </>
      }>
        {(e) => <WorkflowEditor
          initial={e() === "new" ? null : e() as WorkflowSpec}
          taken={props.channel.workflows.map((w) => w.id)}
          busy={busy()}
          onCancel={() => setEditing(null)}
          onDelete={(id) => change((s) => removeWorkflow(s, id), `Delete workflow ${id} in ${props.channel.path}`).then(() => { if (!err()) setEditing(null); })}
          onSave={(w) => change((s) => upsertWorkflow(s, w), `${e() === "new" ? "Add" : "Edit"} workflow ${w.id} in ${props.channel.path}`).then(() => { if (!err()) setEditing(null); })}
        />}
      </Show>
    </dialog>
  );
}

function WorkflowEditor(props: { initial: WorkflowSpec | null; taken: string[]; busy: boolean; onCancel: () => void; onSave: (w: WorkflowSpec) => void; onDelete: (id: string) => void }) {
  const init = props.initial;
  const simple = init ? parseSimple(init.cron) : { times: ["09:00"], days: [1, 2, 3, 4, 5] };
  const [title, setTitle] = createSignal(init?.title ?? "");
  const [body, setBody] = createSignal(init?.body ?? "");
  const [raw, setRaw] = createSignal(!simple);
  const [times, setTimes] = createSignal<string[]>(simple?.times ?? ["09:00"]);
  const [days, setDays] = createSignal<number[]>(simple?.days ?? [1, 2, 3, 4, 5]);
  const [cronText, setCronText] = createSignal(init ? (typeof init.cron === "string" ? [init.cron] : init.cron).join("\n") : "");
  const [tz, setTz] = createSignal(init?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [enabled, setEnabled] = createSignal(init?.enabled ?? true);
  const [problem, setProblem] = createSignal("");
  const zones = (Intl as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  const toggleDay = (d: number) => setDays(days().includes(d) ? days().filter((x) => x !== d) : [...days(), d].sort());
  const switchToRaw = () => {
    if (!raw()) setCronText((() => { const c = toCron({ times: times(), days: days() }); return typeof c === "string" ? c : c.join("\n"); })());
    setRaw(!raw());
  };
  const submit = (e: Event) => {
    e.preventDefault();
    setProblem("");
    if (!title().trim()) return setProblem("A workflow needs a thread title.");
    let cron: string | string[];
    if (raw()) {
      const lines = cronText().split("\n").map((l) => l.trim()).filter(Boolean);
      if (!lines.length) return setProblem("Add at least one cron line.");
      cron = lines.length === 1 ? lines[0]! : lines;
    } else {
      const ts = times().filter(Boolean);
      if (!ts.length) return setProblem("Add at least one time.");
      if (!days().length) return setProblem("Pick at least one day.");
      cron = toCron({ times: ts, days: days() });
    }
    props.onSave({ id: init?.id ?? workflowId(title(), props.taken), title: title().trim(), body: body(), cron, tz: tz().trim() || "UTC", catch_up: init?.catch_up ?? null, enabled: enabled() });
  };
  return (
    <form class="wf-editor" onSubmit={submit} aria-label={init ? `Edit workflow ${init.title}` : "New workflow"}>
      <h3>{init ? "Edit workflow" : "New workflow"}</h3>
      <label>Thread title<input value={title()} onInput={(e) => setTitle(e.currentTarget.value)} placeholder="Daily scout {{date}}" required /></label>
      <p class="muted small">{"{{date}}"} becomes the run's date in the workflow's time zone.</p>
      <label>Thread details<textarea rows={6} value={body()} onInput={(e) => setBody(e.currentTarget.value)} placeholder="What the agent should do…" /></label>
      <fieldset class="wf-when">
        <legend>When</legend>
        <Show when={!raw()} fallback={
          <label>Cron, one per line (fires when any matches)<textarea rows={3} class="mono" value={cronText()} onInput={(e) => setCronText(e.currentTarget.value)} placeholder="0 9,21 * * *" /></label>
        }>
          <div class="wf-times">
            <Index each={times()}>{(t, i) => (
              <span class="wf-time">
                <input type="time" aria-label={`Time ${i + 1}`} value={t()} onInput={(e) => setTimes(times().map((x, j) => (j === i ? e.currentTarget.value : x)))} />
                <Show when={times().length > 1}><button type="button" class="btn ghost icon-btn small" aria-label={`Remove time ${t()}`} onClick={() => setTimes(times().filter((_, j) => j !== i))}><Icon name="close" /></button></Show>
              </span>
            )}</Index>
            <button type="button" class="btn small ghost" onClick={() => setTimes([...times(), "12:00"])}>Add time</button>
          </div>
          <div class="wf-days" role="group" aria-label="Days">
            <For each={[1, 2, 3, 4, 5, 6, 0]}>{(d) => <button type="button" class={`chip ${days().includes(d) ? "wf-day-on" : ""}`} aria-pressed={days().includes(d)} onClick={() => toggleDay(d)}>{DAYS[d]}</button>}</For>
          </div>
        </Show>
        <label>Time zone<input list="wf-zones" value={tz()} onInput={(e) => setTz(e.currentTarget.value)} /></label>
        <datalist id="wf-zones"><For each={zones}>{(z) => <option value={z} />}</For></datalist>
        <button type="button" class="link small" onClick={switchToRaw}>{raw() ? "Use times and days" : "Use cron instead"}</button>
      </fieldset>
      <label class="check"><input type="checkbox" checked={enabled()} onChange={(e) => setEnabled(e.currentTarget.checked)} /> On (runs on schedule; Run now works either way)</label>
      <Show when={problem()}><p class="error" role="alert">{problem()}</p></Show>
      <div class="wf-editor-actions">
        <button class="btn primary" disabled={props.busy}>{props.busy ? "Saving…" : "Save and merge"}</button>
        <button type="button" class="btn ghost" disabled={props.busy} onClick={props.onCancel}>Cancel</button>
        <Show when={init}><button type="button" class="btn danger" disabled={props.busy} onClick={() => { if (confirm(`Delete workflow “${init!.title}”?`)) props.onDelete(init!.id); }}>Delete</button></Show>
      </div>
    </form>
  );
}

function WebhookSection(props: { channel: WorkflowChannel; busy: boolean; change: (fn: (s: string) => string, title: string) => Promise<void> }) {
  const installAdmin = () => ["owner", "admin"].includes(me()?.role ?? "");
  const auth = () => props.channel.hooks?.auth ?? "";
  const secretUrls = () => !!props.channel.hooks && props.channel.hooks.auth !== "none" && installAdmin();
  const [hooks, { refetch }] = createResource(secretUrls, async () => (await api<{ id: string; channel_id: string; created_at: string; revoked_at: string | null }[]>("hooks.list")).filter((h) => h.channel_id === props.channel.id && !h.revoked_at));
  const [created, setCreated] = createSignal<{ url: string; signing_secret: string; auth: string } | null>(null);
  const [err, setErr] = createSignal("");
  const copy = (text: string) => void navigator.clipboard?.writeText(text);
  const create = async () => {
    setErr("");
    try {
      setCreated(await api("hooks.create", { id: props.channel.id }));
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  const revoke = async (id: string) => {
    if (!confirm("Revoke this webhook URL? Senders using it will get 404.")) return;
    try {
      await api("hooks.revoke", { id });
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  return (
    <section class="wf-hooks" aria-labelledby="wf-hooks-title">
      <h3 id="wf-hooks-title">Incoming webhook</h3>
      <p class="muted small">Each delivery becomes an untrusted thread in this channel, its body shown as data.</p>
      {/* The auth mode is an installation-admin key: channel admins see it, read-only. */}
      <Show when={installAdmin()} fallback={<p class="small">Mode: {HOOK_MODES.find(([k]) => k === auth())?.[1]}</p>}>
        <label>Mode
          <select value={auth()} disabled={props.busy} onChange={(e) => {
            const v = e.currentTarget.value as HookAuth | "";
            void props.change((s) => setHookAuth(s, v || null), `Webhooks ${v || "off"} for ${props.channel.path}`);
          }}>
            <For each={HOOK_MODES}>{([k, label]) => <option value={k}>{label}</option>}</For>
          </select>
        </label>
      </Show>
      <p class="muted small">{HOOK_MODES.find(([k]) => k === auth())?.[2]}</p>
      <Show when={props.channel.hooks?.url}>{(url) => (
        <div class="wf-url"><code>{url()}</code><button class="btn small ghost" onClick={() => copy(url())}>Copy</button></div>
      )}</Show>
      <Show when={secretUrls()}>
        <Show when={created()}>{(c) => (
          <div class="card wf-created" role="status">
            <p class="small">Shown once. Store it now.</p>
            <div class="wf-url"><code>{c().url}</code><button class="btn small ghost" onClick={() => copy(c().url)}>Copy URL</button></div>
            <Show when={c().auth === "standard-webhooks"}><div class="wf-url"><code>{c().signing_secret}</code><button class="btn small ghost" onClick={() => copy(c().signing_secret)}>Copy secret</button></div></Show>
          </div>
        )}</Show>
        <ul class="wf-list">
          <For each={hooks() ?? []}>{(h) => <li class="wf-item"><span class="small">URL {h.id} · created {new Date(h.created_at).toLocaleDateString()}</span><button class="btn small danger" onClick={() => revoke(h.id)}>Revoke</button></li>}</For>
        </ul>
        <button class="btn small" onClick={create}>Create webhook URL</button>
      </Show>
      <Show when={props.channel.hooks && props.channel.hooks.auth !== "none" && !installAdmin()}><p class="muted small">An installation admin creates the secret URL.</p></Show>
      <Show when={err()}><p class="error" role="alert">{err()}</p></Show>
    </section>
  );
}
