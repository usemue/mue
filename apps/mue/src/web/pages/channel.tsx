import { A, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { api, changes, draft, problemText } from "../api.ts";
import { channels, me, refetchMe } from "../store.ts";
import { Icon } from "../icons.tsx";
import { ActionMenu, Avatar, Empty, exitIcon, ThreadRow } from "./common.tsx";
import { createSelection, SelectSurface, TAB_NAMES, useSelectKeys, type SelChannel, type SelThread } from "./channel-select.tsx";
import { runWorkflow, WorkflowsDialog, type WorkflowChannel } from "./workflows.tsx";
import { workflowName } from "../workflow-schedule.ts";
import { AttachBar, attachments } from "../files.tsx";
import { setPaused } from "../channel-yaml.ts";
import { loadPages } from "../channel-pages.ts";
import { withItem } from "../swarm-board.ts";
import { liftReroute, RerouteBanner, RerouteDialog, type RerouteView } from "./reroute.tsx";

const TABS = [
  ["open", "Open"],
  ["waiting", "Waiting"],
  ["failed", "Failed"],
  ["done", "Done"],
] as const;

interface ChannelExit { name: string; kind: "settle" | "wait" | "fail"; description: string | null; creates: string[] }

/** A successor channel as written in config ("../review", ".") resolved against this channel's path. */
function resolveChannel(from: string, rel: string): string {
  if (!rel.startsWith(".")) return rel;
  const parts = from.split("/");
  for (const seg of rel.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  return parts.join("/");
}

const exitLabel = (name: string) => name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** One quiet line under the list: how many threads, and for open ones, how many wait on a person or are being worked. */
export function ChannelPage() {
  const [mobileHeader, setMobileHeader] = createSignal<{ context: HTMLElement; actions: HTMLElement }>();
  onMount(() => {
    const media = window.matchMedia("(max-width: 767px)");
    const moveHeader = () => {
      setMobileHeader(media.matches ? { context: document.getElementById("mobile-page-context")!, actions: document.getElementById("mobile-page-actions")! } : undefined);
    };
    moveHeader();
    media.addEventListener("change", moveHeader);
    onCleanup(() => media.removeEventListener("change", moveHeader));
  });
  const params = useParams();
  const nav = useNavigate();
  const [search, setSearch] = useSearchParams();
  const tab = () => TABS.find(([state]) => state === search["state"])?.[0] ?? "open";
  // How many pages of this channel and tab are loaded (Load more); another channel or tab starts from one.
  const [shown, setShown] = createSignal({ at: "", pages: 1 });
  const listAt = () => `${params["path"] ?? ""}\n${tab()}`;
  const key = createMemo(() => ({ path: params["path"] ?? "", tab: tab(), pages: shown().at === listAt() ? shown().pages : 1 }));
  const [data, { refetch }] = createResource(key, (k) => loadPages((before) => api("channels.threads", { id: k.path }, undefined, { state: k.tab, limit: "100", before }), k.pages));
  const loadMore = () => setShown({ at: listAt(), pages: key().pages + 1 });
  // Waiting threads stay off Open; the tab says how many there are, so none is out of sight.
  const waitingCount = () => channels()?.find((c) => c.id === data()?.channel.id)?.counts["waiting"] ?? 0;
  createEffect(on(changes, (c) => c.n && data() && (c.all || c.config || c.channels.includes(data()!.channel.id)) && refetch(), { defer: true }));
  // Select mode (batch verbs on the current tab's rows): a tab switch clears the selection, another channel ends it.
  const sel = createSelection({ rows: () => data()?.threads as SelThread[] | undefined, tab, refetch });
  createEffect(on(tab, () => sel.tabChanged(), { defer: true }));
  createEffect(on(() => params["path"], () => { sel.leave(); sel.setNotice(null); }, { defer: true }));
  useSelectKeys(sel);
  const setTab = (k: string) => setSearch({ state: k === "open" ? undefined : k });
  const breadcrumbs = createMemo(() => {
    const channel = data()?.channel;
    if (!channel) return [];
    const parents = [];
    let parent = channels()?.find((c) => c.id === channel.parent_id);
    while (parent) {
      parents.unshift(parent);
      parent = channels()?.find((c) => c.id === parent!.parent_id);
    }
    return [...parents, channel];
  });
  const titleDraft = createMemo(() => draft(`post-title:${params["path"]}`));
  const bodyDraft = createMemo(() => draft(`post-body:${params["path"]}`));
  const title = () => titleDraft()[0]();
  const setTitle = (v: string) => titleDraft()[1](v);
  const body = () => bodyDraft()[0]();
  const setBody = (v: string) => bodyDraft()[1](v);
  const postTitle = () => title().trim() || body().trim().split("\n", 1)[0]!.trim().slice(0, 200);
  const [posting, setPosting] = createSignal(false);
  // Files for the new thread (ADR 0011), dropped when another channel opens.
  const att = attachments(() => ({ channel: params["path"] ?? "" }));
  createEffect(on(() => params["path"], () => att.clear(), { defer: true }));
  let titleInput: HTMLInputElement | undefined;
  const clearComposer = () => { setTitle(""); setBody(""); setErr(""); att.clear(); queueMicrotask(() => titleInput?.focus()); };
  const [err, setErr] = createSignal("");
  const hidden = createMemo(() => !!data() && (me()?.hidden_channels ?? []).includes(data()!.channel.id));

  const post = async (e: Event) => {
    e.preventDefault();
    if (posting() || !postTitle() || att.uploading()) return;
    setPosting(true);
    setErr("");
    try {
      const r = await api("threads.post", { id: params["path"] ?? "" }, { title: postTitle(), body: body(), ...(att.files().length ? { files: att.ids() } : {}) });
      setTitle("");
      setBody("");
      att.clear();
      nav(`/t/${r.id}`);
    } catch (x) {
      setErr(problemText(x));
    } finally {
      setPosting(false);
    }
  };
  // Pause is configuration (ops.paused): a draft on the channel file, merged by a channel admin.
  const togglePause = async () => {
    const ch = data()!.channel;
    const path = `channels/${ch.path}/channel.yaml`;
    try {
      const f = await api("config.file", {}, undefined, { path });
      const paused = !ch.paused;
      const text = setPaused(f.text, paused);
      const d = await api("config.drafts.create", {}, { files: { [path]: text }, title: `${paused ? "Pause" : "Resume"} ${ch.path}` });
      await api("config.drafts.merge", { id: d.id }, { expected_version: d.version, diff_hash: d.diff_hash });
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  const [workflowsOpen, setWorkflowsOpen] = createSignal(false);
  const [rerouteOpen, setRerouteOpen] = createSignal(false);
  const lift = async () => {
    setErr("");
    try {
      await liftReroute(data()!.channel.path, data()!.channel.id);
    } catch (e) {
      setErr(problemText(e));
    } finally {
      void refetch(); // a refusal can mean it was lifted meanwhile
    }
  };
  const [ran, setRan] = createSignal<{ id: string; title: string } | null>(null);
  createEffect(on(() => params["path"], () => { setRan(null); setWorkflowsOpen(false); setRerouteOpen(false); }, { defer: true }));
  const showWorkflows = () => !!data() && (data()!.channel.workflows.length > 0 || data()!.channel.admin);
  const runFromMenu = async (w: WorkflowChannel["workflows"][number]) => {
    setErr("");
    try {
      setRan({ id: (await runWorkflow(data()!.channel, w)).id, title: workflowName(w.title) });
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  const toggleHide = async () => {
    await api("channels.hide", { id: data()!.channel.id }, { show: hidden() });
    void refetchMe();
  };

  return (
    <div class="page channel-page">
      <Show when={data()} fallback={<Empty text={data.error ? problemText(data.error) : "Loading…"} />}>
        {(d) => {
          const Breadcrumb = () => <>
            <nav class="channel-breadcrumb" aria-label="Channel breadcrumb">
              <Icon name="hash" />
              <ol><For each={breadcrumbs()}>{(ch, i) => <li><Show when={i() > 0}><span aria-hidden="true">/</span></Show><A href={`/c/${ch.path}`} end aria-current={ch.id === d().channel.id ? "page" : undefined}>{i() ? ch.path.slice(breadcrumbs()[i() - 1]!.path.length + 1) : ch.path}</A></li>}</For></ol>
            </nav>
            <Show when={d().channel.paused}><span class="chip st-waiting">Paused</span></Show>
            <Show when={d().channel.runs_on === "owner"}><span class="chip" title="Each thread runs on its lineage owner's own agents (ops.runs_on: owner)">Runs on the owner's agents</span></Show>
          </>;
          const Options = () => <>
            <ActionMenu label="Channel options">
              <div class="channel-details">
                <strong>{d().channel.title}</strong>
                <Show when={d().channel.description}><p>{d().channel.description}</p></Show>
                <div>Priority {d().channel.priority}
                  <Show when={d().channel.run_key}> · {d().channel.run_key}</Show>
                  <Show when={d().channel.environment}> · environment {d().channel.environment}</Show>
                  <Show when={d().channel.dispatch !== "auto"}> · dispatch {d().channel.dispatch}</Show>
                  <Show when={d().channel.order === "queue"}> · queue: oldest first</Show>
                  <Show when={d().channel.works}> · you work it</Show>
                </div>
              </div>
              <div class="menu-facts"><Facts /></div>
              <Show when={mobileHeader() && showWorkflows()}>
                <div class="menu-section" role="group" aria-label="Workflows">
                  <span class="menu-section-head">Workflows</span>
                  <Show when={d().channel.can_post}>
                    <For each={d().channel.workflows as WorkflowChannel["workflows"]}>{(w) => <button class="link" onClick={() => runFromMenu(w)}><Icon name="play" />Run {workflowName(w.title)}<Show when={!w.enabled}> (off)</Show></button>}</For>
                  </Show>
                  <button class="link" onClick={() => setWorkflowsOpen(true)}>Manage workflows</button>
                </div>
              </Show>
              <button class="link" onClick={toggleHide}>{hidden() ? "Show channel" : "Hide channel"}</button>
              <Show when={d().channel.can_reroute}><button class="link" aria-haspopup="dialog" onClick={() => setRerouteOpen(true)}>Reroute…</button></Show>
              <Show when={d().channel.admin}>
                <button class="link" onClick={togglePause}>{d().channel.paused ? "Resume dispatch" : "Pause dispatch"}</button>
                <A href={`/config?path=${encodeURIComponent(`channels/${d().channel.path}/channel.yaml`)}`}>Edit channel</A>
              </Show>
            </ActionMenu>
          </>;
          const exits = () => (d().channel.exits ?? []) as ChannelExit[];
          const workers = () => (d().channel.workers ?? []) as { handle: string; kind: string }[];
          const overflow = () => (d().channel.overflow ?? []) as { handle: string; kind: string }[];
          const exitDescription = (e: ChannelExit) => ((t) => t.charAt(0).toUpperCase() + t.slice(1))(e.description ?? (e.kind === "fail" ? "marks the thread failed" : e.kind === "wait" ? "pauses the thread until it is answered" : "finishes the thread"));
          // The channel's facts: who works here and how threads finish, each exit with where it hands on.
          const Facts = () => (
            <>
              <Show when={workers().length}>
                <div class="fact" aria-label="Who works here">
                  <span class="fact-label">Worked by</span>
                  <ul class="worker-list"><For each={workers()}>{(m) => <li><Avatar m={m} small /><span>@{m.handle}</span></li>}</For></ul>
                </div>
              </Show>
              <Show when={overflow().length}>
                <div class="fact" aria-label="Who a run override reaches" title="Agents that take a thread here only when its run is overridden">
                  <span class="fact-label">On override</span>
                  <ul class="worker-list"><For each={overflow()}>{(m) => <li><Avatar m={m} small /><span>@{m.handle}</span></li>}</For></ul>
                </div>
              </Show>
              <div class="fact" aria-label="How threads finish here">
                <span class="fact-label">Exits</span>
                <Show when={exits().length} fallback={<span class="muted">Conversation only: threads here don't hand work on.</span>}>
                  <ul class="exit-list"><For each={exits()}>{(e) => (
                    <li class={`exit-item k-${e.kind}`} title={exitDescription(e)}>
                      <Icon name={exitIcon(e.kind, !!e.creates.length && e.creates.every((c) => resolveChannel(d().channel.path, c) === d().channel.path), e.name === "dropped" || e.name === "task_dropped")} />
                      <span class="exit-name">{exitLabel(e.name)}</span>
                      <span class="sr-only">: {exitDescription(e)}</span>
                      <Show when={e.creates.length}><span class="exit-next"><Icon name="arrow" /><For each={e.creates}>{(c, i) => <><Show when={i()}>, </Show><A href={`/c/${resolveChannel(d().channel.path, c)}`}>#{resolveChannel(d().channel.path, c)}</A></>}</For></span></Show>
                    </li>
                  )}</For></ul>
                </Show>
              </div>
            </>
          );
          return <>
            <Show when={mobileHeader()} fallback={<header class="channel-head"><div class="channel-title"><Breadcrumb /><h1 class="sr-only">{d().channel.title}</h1></div><Show when={showWorkflows()}><button class="btn ghost" aria-haspopup="dialog" onClick={() => setWorkflowsOpen(true)}><Icon name="clock" />Workflows<Show when={d().channel.workflows.length}><span class="channel-count">{d().channel.workflows.length}</span></Show></button></Show><Options /></header>}>
              {(target) => <><Portal mount={target().context}><Breadcrumb /></Portal><Portal mount={target().actions}><Show when={sel.on() || d().threads.length}><button type="button" class="btn ghost sel-mode-btn" aria-pressed={sel.on()} disabled={sel.busy()} onClick={() => (sel.on() ? sel.leave() : sel.enter())}>{sel.on() ? "Done" : "Select"}</button></Show><Options /></Portal><h1 class="sr-only">{d().channel.title}</h1></>}
            </Show>
            <div class="channel-body">
            <div class="channel-main">
            <WorkflowsDialog channel={d().channel as WorkflowChannel} open={workflowsOpen()} onClose={() => setWorkflowsOpen(false)} onChanged={() => void refetch()} />
            <RerouteDialog channel={d().channel as { id: string; path: string; reroute: RerouteView | null }} open={rerouteOpen()} onClose={() => setRerouteOpen(false)} onSet={() => void refetch()} />
            <Show when={d().channel.reroute as RerouteView | null}>{(r) => <RerouteBanner reroute={r()} canLift={d().channel.can_reroute} onLift={() => void lift()} />}</Show>
            <Show when={ran()}>{(r) => <p class="ok" role="status">Posted “{r().title}”. <A href={`/t/${r().id}`}>Open thread</A></p>}</Show>
            <Show when={err() && !d().channel.can_post}><div class="error" role="alert">{err()}</div></Show>
            <Show when={sel.notice()}>{(n) => <p class="ok" role="status">{n().text}<Show when={n().tab}>{(to) => <> <button class="link" onClick={() => { sel.setNotice(null); setTab(to()); }}>Show {TAB_NAMES[to()]}</button></>}</Show></p>}</Show>
            <Show when={sel.on()} fallback={
              <div class="tabs" role="group" aria-label="Filter threads by state">
                <For each={TABS}>{([k, label]) => <button class={`tab ${tab() === k ? "on" : ""}`} aria-pressed={tab() === k} onClick={() => setTab(k)}>{label}<Show when={k === "waiting" && waitingCount()}>{(n) => <> <span class="channel-count tab-count">{n()}</span></>}</Show></button>}</For>
                <Show when={!mobileHeader() && d().threads.length}><button type="button" class="btn ghost small sel-enter" aria-keyshortcuts="Shift+Click" title="Select threads to act on several at once (or Shift+click a row)" onClick={() => sel.enter()}>Select</button></Show>
              </div>
            }>
              <SelectSurface sel={sel} channel={d().channel as SelChannel} tab={tab()} setTab={setTab} phone={!!mobileHeader()} tabs={TABS} more={!!d().next} />
            </Show>
            <Show when={sel.rows().length} fallback={<Empty text={`No ${tab() === "done" ? "completed" : tab()} threads`} detail={tab() === "open" ? "New threads in this channel will appear here." : "Choose another filter to see more work in this channel."} />}>
              <div class="list"><For each={sel.rows()}>{(t) => (
                <ThreadRow t={withItem(t)} onClick={(e) => { if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); sel.enter([t.id]); } }}
                  select={sel.on() ? { on: sel.sel().has(t.id), disabled: sel.busy() || !!sel.frozen(), refused: sel.marks().get(t.id), toggle: (shift) => sel.toggle(t.id, shift) } : undefined} />
              )}</For></div>
              <Show when={d().next}><button type="button" class="btn ghost small list-more" disabled={data.loading} onClick={loadMore}>{data.loading ? "Loading…" : "Load more"}</button></Show>
            </Show>
            <Show when={d().channel.can_post}>
              <form id="new-thread" class="card thread-composer channel-dock" aria-label="New thread" aria-busy={posting()} onSubmit={post} onKeyDown={(e) => {
                if (e.ctrlKey && e.key === "Enter" && !e.isComposing) {
                  e.preventDefault();
                  if (!e.repeat && !posting()) e.currentTarget.requestSubmit();
                }
              }}>
                <label class="thread-composer-title"><span class="sr-only">Thread title</span><input ref={titleInput} readOnly={posting()} placeholder={`New thread in #${d().channel.path}`} title="Leave blank to use the first line of the details" value={title()} onInput={(e) => setTitle(e.currentTarget.value)} /></label>
                <label class="sr-only" for="thread-details">Details</label>
                <textarea id="thread-details" readOnly={posting()} placeholder="Add context, instructions or a question…" rows={2} value={body()} onInput={(e) => setBody(e.currentTarget.value)}
                  onPaste={att.onPaste} onDrop={att.onDrop} onDragOver={att.onDragOver} />
                <div class="thread-composer-footer">
                  <AttachBar att={att} disabled={posting()} />
                  <span class="muted small composer-hint">Ctrl+Enter to post</span>
                  <Show when={title() || body() || att.files().length}><button type="button" class="btn ghost" disabled={posting()} onClick={clearComposer}>Clear</button></Show>
                  <button class="btn primary" disabled={posting() || !postTitle() || att.uploading() > 0} aria-keyshortcuts="Control+Enter" title="Post thread (Ctrl+Enter)">{posting() ? "Posting…" : "Post thread"}</button>
                </div>
                <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
              </form>
            </Show>
            </div>
            </div>
          </>;
        }}
      </Show>
    </div>
  );
}

