// Operations (web parity with the CLI's operator verbs): health (mue doctor), kill switches (kills, kill, lift), channel reroutes (reroute, reroute --lift), live
// claims (claims --stale), open previews (previews, preview share, revoke and stop), ended runs (runs), remote mirrors (remotes), cloud runners (runners, runner-stop, runner-start, runner-key, runner-key-revoke), chat connectors (connectors, links --all, unlink) and email (email status, suppressions, unsuppress). A section or action shows only when its
// route would answer: `me().can` carries the routes' own checks; the server refuses anything else.
import { A } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, Show, type JSX } from "solid-js";
import { ago, api, changes, problemText } from "../api.ts";
import { markdown } from "../markdown.ts";
import { loaded } from "../resource.ts";
import { channels, me } from "../store.ts";
import { DiskFree, Empty } from "./common.tsx";
import { PreviewActions, PreviewState, previewTimes } from "./previews.tsx";
import { liftReroute, RerouteChanges, rerouteWhen, type RerouteView } from "./reroute.tsx";
import { diskFree } from "../../domain/disk.ts";

/** What each doctor count means, and what to do next when it is not zero (the server sends counts only). */
const CHECKS: Record<string, { label: string; next: string; href?: string }> = {
  stale_claims: { label: "Stale claims", next: "See them under Live claims, Stale only.", href: "#ops-claims" },
  old_locks: { label: "People's claims held over 24 hours", next: "Open the thread, then finish or release it." },
  blocked_on_failed: { label: "Blocked on a failed or cancelled dependency", next: "Retry the dependency, or make it soft (waive) on the blocked thread." },
  long_lineages: { label: "Lineages longer than 12 threads", next: "Look for a loop between channels on Flow.", href: "/flow" },
  ready_over_a_day: { label: "Ready for over a day", next: "Check who can take it on Queue, or with mue why <thread>.", href: "/queue" },
  overdue_asks: { label: "Blocking asks past their deadline", next: "Answer them from Needs me.", href: "/" },
  failed_threads: { label: "Failed threads", next: "Failed lists them.", href: "/#attention-failed" },
  sign_in_checks_failing: { label: "Sign-in accounts whose check keeps failing", next: "They stay signed in, also if the account ended. See the error below, and Sign-in providers in the docs." },
  export_failures: { label: "Configuration exports that failed", next: "Check Remotes below and the server log." },
};

/** A section's own error: a failed read shows here, and the rest of the page keeps working. */
const Failed = (props: { res: { error?: unknown }; children: JSX.Element }) => (
  <Show when={!props.res.error} fallback={<div class="error" role="alert">{problemText(props.res.error)}</div>}>{props.children}</Show>
);

/** "5m ago", or "just now". */
const agoText = (d: string | null) => (ago(d) === "now" ? "just now" : `${ago(d)} ago`);

export function OpsPage() {
  const can = () => me()?.can ?? {};
  const [err, setErr] = createSignal("");
  const [doctor, { refetch: refetchDoctor }] = createResource(() => (can().doctor ? true : null), () => api("ops.doctor"));
  const [kills, { refetch: refetchKills }] = createResource(() => api<any[]>("ops.kills"));
  const [stale, setStale] = createSignal(false);
  // A resource skips a false source, so the filter is a word.
  const [claims, { refetch: refetchClaims }] = createResource(() => (stale() ? "stale" : "all"), (s) => api<any[]>("ops.claims", {}, undefined, { stale: s === "stale" ? "true" : undefined }));
  const [remotes, { refetch: refetchRemotes }] = createResource(() => (can().remotes ? true : null), () => api<any[]>("ops.remotes"));
  const [people] = createResource(() => api("members"));
  // Read through `loaded`: a failed members read leaves raw IDs here and an error in the kill form, not a broken page.
  const handleOf = (id: string | null) => loaded(people)?.members.find((m: any) => m.id === id)?.handle ?? id ?? "system";
  const channelOf = (id: string | null) => channels()?.find((c) => c.id === id)?.path ?? id;
  const scopeText = (k: any) => (k.scope_kind === "installation" ? "the whole installation" : k.scope_kind === "host" ? `@${handleOf(k.scope_id)}'s wrapper` : `#${channelOf(k.scope_id)} and its sub-channels`);
  const act = async (fn: () => Promise<unknown>) => {
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  const lift = (k: any) => {
    if (!confirm(`Lift kill switch ${k.id} (${k.mode}) on ${scopeText(k)}? Work in scope can start again.`)) return;
    void act(async () => {
      // Refetch either way: a 404 means someone else lifted it, so the row is stale.
      try {
        await api("ops.lift", { id: k.id });
      } finally {
        void refetchKills();
        if (can().doctor) void refetchDoctor();
      }
    });
  };
  // Live: claim events reach you as their threads (only in channels you read); kill switches as `ops`; a config change
  // may grant or revoke your read on a channel, so it refetches what channel access filters; after a reconnect (`all`)
  // everything refetches. Nothing emits for remotes: they refetch on a reconnect or a config change.
  createEffect(on(changes, (c) => {
    if (c.n === 0) return;
    const work = c.all || c.ops || c.config || c.threads.length > 0;
    if (c.all || c.ops) void refetchKills();
    if (work) void refetchClaims();
    if (work && can().doctor) void refetchDoctor();
    if ((c.all || c.config) && can().remotes) void refetchRemotes();
  }, { defer: true }));
  return (
    <div class="page ops-page">
      <h1>Operations</h1>
      <p class="page-intro">Health, kill switches, live claims and ended runs across the installation.</p>
      <nav class="settings-sections" aria-label="Operations sections">
        <Show when={can().doctor}><a class="btn ghost small" href="#ops-health">Health</a></Show>
        <a class="btn ghost small" href="#ops-kills">Kill switches</a>
        <a class="btn ghost small" href="#ops-reroutes">Reroutes</a>
        <Show when={can().runners}><a class="btn ghost small" href="#ops-runners">Cloud runners</a></Show>
        <a class="btn ghost small" href="#ops-claims">Live claims</a>
        <Show when={can().previews}><a class="btn ghost small" href="#ops-previews">Open previews</a></Show>
        <a class="btn ghost small" href="#ops-runs">Ended runs</a>
        <Show when={can().remotes}><a class="btn ghost small" href="#ops-remotes">Remotes</a></Show>
        <Show when={can().connectors}><a class="btn ghost small" href="#ops-connectors">Connectors</a></Show>
        <a class="btn ghost small" href="#ops-email">Email</a>
      </nav>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>

      <Show when={can().doctor}>
        <h2 id="ops-health" class="section-heading settings-section">Health</h2>
        <Failed res={doctor}><Show when={loaded(doctor)} fallback={<p class="muted small" role="status">Loading…</p>}>{(d) => (
          <>
            <div class="list" aria-label="Health checks">
              <For each={Object.entries(d().checks as Record<string, number>)}>{([key, n]) => {
                const c = CHECKS[key] ?? { label: key, next: "" };
                return (
                  <div class="row ops-check">
                    <span class={`chip ${Number(n) ? "st-failed" : "st-ready"}`} aria-hidden="true">{Number(n) ? "!" : "✓"}</span>
                    <span class="row-title"><span class="strong">{c.label}</span><Show when={Number(n) && c.next}><span class="muted small session-detail">next: <Show when={c.href} fallback={c.next}><a href={c.href} onClick={() => { if (key === "stale_claims") setStale(true); }}>{c.next}</a></Show></span></Show></span>
                    <span class="strong" aria-label={`${c.label}: ${n}`}>{n}</span>
                  </div>
                );
              }}</For>
            </div>
            <Show when={d().sign_in?.length}>
              <h3 class="ops-subhead">Sign-in checks that fail</h3>
              <div class="list"><For each={d().sign_in}>{(p: any) => (
                <div class="row"><span class="row-title strong">{p.title}</span><span class="muted small">{p.accounts} account{p.accounts === 1 ? "" : "s"} · last checked {agoText(p.since)} · {p.errors.join(", ")}</span></div>
              )}</For></div>
            </Show>
            <h3 class="ops-subhead">Wrappers</h3>
            <Show when={d().hosts.length} fallback={<Empty text="No wrapper has enrolled." />}>
              <div class="list"><For each={d().hosts}>{(h: any) => (
                <div class="row"><span class="row-title strong">@{h.host}</span><span class="muted small">{h.last_seen_at ? `last seen ${agoText(h.last_seen_at)}` : "never seen"}</span><Show when={diskFree(h)}>{(f) => <DiskFree f={f()} />}</Show></div>
              )}</For></div>
            </Show>
          </>
        )}</Show></Failed>
      </Show>

      <h2 id="ops-kills" class="section-heading settings-section">Kill switches</h2>
      <p class="muted small">A <strong>stop</strong> ends agent runs in scope now and starts no new ones; a <strong>drain</strong> lets running work finish and starts nothing new. Only admins lift one.</p>
      <Failed res={kills}><Show when={loaded(kills)} fallback={<p class="muted small" role="status">Loading…</p>}>{(list) => (
        <Show when={list().length} fallback={<Empty text="No kill switch is set." />}>
          <div class="list" aria-label="Active kill switches"><For each={list()}>{(k: any) => (
            <div class="row ops-kill">
              <span class="chip st-failed">{k.mode}</span>
              <span class="row-title"><span class="strong">{scopeText(k)}</span><span class="muted small session-detail">{k.reason} · set by @{handleOf(k.set_by)} {agoText(k.created_at)} · {k.id}</span></span>
              <Show when={can().lift}><button class="btn ghost small" aria-label={`Lift kill switch ${k.id}`} onClick={() => lift(k)}>Lift</button></Show>
            </div>
          )}</For></div>
        </Show>
      )}</Show></Failed>
      <KillForm people={loaded(people)?.members ?? []} peopleError={people.error} onSet={() => { setErr(""); void refetchKills(); void refetchClaims(); if (can().doctor) void refetchDoctor(); }} />

      <Reroutes />
      <Show when={can().runners}><Runners /></Show>

      <div class="members-head">
        <h2 id="ops-claims" class="section-heading settings-section">Live claims</h2>
        <div class="config-browser-sections" role="group" aria-label="Show claims">
          <button class="btn ghost small" aria-pressed={!stale()} onClick={() => setStale(false)}>All</button>
          <button class="btn ghost small" aria-pressed={stale()} onClick={() => setStale(true)}>Stale only</button>
        </div>
      </div>
      <Failed res={claims}><Show when={loaded(claims)} fallback={<p class="muted small" role="status">Loading…</p>}>{(list) => (
        <Show when={list().length} fallback={<Empty text={stale() ? "No stale claims." : "No live claims."} />}>
          <div class="list" aria-label={stale() ? "Stale claims" : "Live claims"}><For each={list()}>{(c: any) => (
            <A href={`/t/${c.thread_id}`} class="row ops-claim">
              <span class={`chip ${c.status === "stale" ? "st-failed" : "st-claimed"}`}>{c.status}</span>
              <span class="row-title"><span class="strong">{c.title}</span><span class="muted small session-detail">{c.kind} · @{c.member.handle}{c.host?.id && c.host.id !== c.member.id ? (c.host.kind === "wrapper" ? ` on wrapper ${c.host.name}` : ` on @${c.host.handle}`) : ""} · {c.id}</span></span>
              <span class="muted small">{c.started_at ? `started ${agoText(c.started_at)}` : "not started"}</span>
            </A>
          )}</For></div>
        </Show>
      )}</Show></Failed>

      <Show when={can().previews}><Previews /></Show>
      <Runs />

      <Show when={can().remotes}>
        <h2 id="ops-remotes" class="section-heading settings-section">Remotes</h2>
        <Failed res={remotes}><Show when={loaded(remotes)} fallback={<p class="muted small" role="status">Loading…</p>}>{(list) => (
          <Show when={list().length} fallback={<Empty text="No remotes." detail="Owners declare them in repos.yaml." />}>
            <div class="list" aria-label="Remotes"><For each={list()}>{(r: any) => (
              <div class="row">
                <span class={`chip ${r.status === "failed" ? "st-failed" : r.status === "pending" ? "st-waiting" : "st-ready"}`}>{r.status}</span>
                <span class="row-title"><span class="strong">{r.repo}/{r.name}</span><span class="muted small break session-detail">{r.url}</span><Show when={r.last_error}><span class="error small session-detail">{r.last_error}</span></Show></span>
                <Show when={r.last_pushed_sha}><code class="small">{r.last_pushed_sha.slice(0, 10)}</code></Show>
              </div>
            )}</For></div>
          </Show>
        )}</Show></Failed>
      </Show>

      <Show when={can().connectors}><Connectors /></Show>
      <Email />
    </div>
  );
}

const RUNNER_STATE: Record<string, { label: string; chip: string }> = {
  working: { label: "Working", chip: "st-ready" }, starting: { label: "Starting", chip: "st-waiting" }, offline: { label: "No answer", chip: "st-failed" },
  blocked: { label: "Blocked", chip: "st-failed" }, stopped: { label: "Stopped", chip: "st-waiting" },
};
const COMPUTER_STATE: Record<string, string> = { running: "on", paused: "paused", provisioning: "being made", failed: "did not start", gone: "deleted" };

/** Cloud accounts that run project leads (ADR 0028): how each is, its stop switch and the key its computers use. */
function Runners() {
  const [list, { refetch }] = createResource(() => api<any>("runners.list"));
  createEffect(on(changes, (c) => {
    if (c.n && (c.all || c.ops || c.config || c.threads.length)) void refetch();
  }, { defer: true }));
  const [err, setErr] = createSignal("");
  const [made, setMade] = createSignal<{ name: string; var: string; key: string } | null>(null);
  const act = async (fn: () => Promise<unknown>) => {
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr(problemText(e));
    } finally {
      void refetch(); // a refusal can mean someone else did it meanwhile
    }
  };
  const stop = (r: any) => confirm(`Stop ${r.name}? ${r.work ? "Everything it runs ends now. Leads' messages and work wait" : "Its leads' runs end now, and their messages wait"} until it is started again.`) && void act(() => api("runners.stop", { name: r.name }));
  const endHosting = (h: any) => confirm(`Stop hosting @${h.agent}? Its run in the cloud ends now, its computer is deleted, and its messages wait until @${h.person} connects a machine.`) && void act(() => api("members.host.end", { handle: h.person }));
  const newKey = (r: any) => (!r.key || confirm(`Make a new key for ${r.name}? The one it has stops working at once.`)) && void act(async () => setMade(await api("runners.key", { name: r.name })));
  const revoke = (r: any) => confirm(`Revoke ${r.name}'s key? ${r.work ? "What it runs" : "Its leads"} cannot use Mue until there is a new one.`) && void act(async () => { await api("runners.key.revoke", { name: r.name }); if (made()?.name === r.name) setMade(null); });
  return (
    <>
      <h2 id="ops-runners" class="section-heading settings-section">Cloud runners</h2>
      <p class="muted small">Cloud accounts that run project leads and channel work (ops/runners.yaml). Each lead, and each thread worked there, has a computer of its own.</p>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={made()}>{(k) => (
        <div class="ok" role="status">
          <p><span class="strong">{k().name}'s new key, shown once.</span> Add it to the vendor's secrets as <code>{k().var}</code>.</p>
          <pre>{k().key}</pre>
          <button class="btn ghost small" onClick={() => setMade(null)}>Done</button>
        </div>
      )}</Show>
      <Failed res={list}><Show when={loaded(list)} fallback={<p class="muted small" role="status">Loading…</p>}>{(v) => (<>
        <Show when={v().runners.length} fallback={<Empty text="No cloud runners." detail="Admins add them in ops/runners.yaml." />}>
          <div class="list" aria-label="Cloud runners"><For each={v().runners}>{(r: any) => (
            <div class="row ops-runner">
              <span class={`chip ${RUNNER_STATE[r.state]?.chip ?? "st-waiting"}`}>{RUNNER_STATE[r.state]?.label ?? r.state}</span>
              <span class="row-title">
                <span class="strong">{r.name}</span>
                <Show when={r.stopped}>{(s) => <span class="small session-detail">Stopped {s().by ? `by @${s().by} ` : ""}{agoText(s().at)}. {r.work ? "Leads' messages and work wait." : "Its leads' messages wait."}</span>}</Show>
                <Show when={r.why}><span class="error small session-detail">{r.why}</span></Show>
                <Show when={r.error}><span class="muted small break session-detail">{r.error}</span></Show>
                <span class="muted small session-detail">{r.vendor} · {r.leads} {r.leads === 1 ? "lead" : "leads"}, {r.awake} awake{r.capacity === null ? ", no limit" : ` of at most ${r.capacity}`}{r.agents.length ? ` · ${r.agents.map((a: string) => `@${a}`).join(", ")}` : ""}</span>
                <Show when={r.work}>{(w) => <span class="muted small session-detail">Work: {w().running} running{w().capacity === null ? ", no limit" : ` of at most ${w().capacity}`} · {w().max === null ? "no budget" : `at most ${w().max.toLocaleString("en-CA")} ${r.spend.unit}`} per claim</span>}</Show>
                <span class="muted small session-detail">{r.spent}</span>
                <Show when={r.hosted}>
                  <span class="muted small session-detail">{r.hosted.length ? "Hosts people's own agents:" : "For people's own agents. It hosts nobody yet."}</span>
                  <For each={r.hosted}>{(h: any) => (
                    <span class="small session-detail">
                      @{h.agent} for @{h.person}, {h.hosting === "policy" ? "by policy" : `approved${h.by ? ` by @${h.by}` : ""}`} {agoText(h.at)}. {h.on ? `${h.spent}.` : "On their own machine now."}{" "}
                      <button class="btn ghost small" aria-label={`Stop hosting ${h.agent}`} onClick={() => endHosting(h)}>Stop hosting</button>
                    </span>
                  )}</For>
                </Show>
                <Show when={r.computers.length}><span class="muted small session-detail">Computers: <For each={r.computers}>{(m: any, i) => <>{i() ? ", " : ""}<A href={`/t/${m.thread_id}`}>{m.name}</A> {COMPUTER_STATE[m.state] ?? m.state}</>}</For></span></Show>
                <span class="muted small session-detail">{r.session_keys ? "Mue gives each session a key of its own, so there is none to paste." : r.key ? `Key made ${agoText(r.key.created_at)} by @${r.key.created_by}, ${r.key.last_used_at ? `last used ${agoText(r.key.last_used_at)}` : "never used"}` :  r.work ? "No key yet, so what it runs cannot use Mue." : "No key yet, so its leads cannot use Mue."}</span>
              </span>
              <span class="actions">
                <Show when={r.can.key}><button class="btn ghost small" aria-label={`New key for ${r.name}`} onClick={() => newKey(r)}>New key</button></Show>
                <Show when={r.key}><button class="btn ghost small" aria-label={`Revoke ${r.name}'s key`} onClick={() => revoke(r)}>Revoke key</button></Show>
                <Show when={r.stopped} fallback={<button class="btn ghost small" aria-label={`Stop ${r.name}`} onClick={() => stop(r)}>Stop</button>}>
                  <button class="btn ghost small" aria-label={`Start ${r.name} again`} onClick={() => void act(() => api("runners.start", { name: r.name }))}>Start again</button>
                </Show>
              </span>
            </div>
          )}</For></div>
        </Show>
        <Show when={v().left.length}><p class="muted small">Left at a vendor by a runner no longer configured, delete them there: {v().left.map((m: any) => `${m.name} (${m.runner})`).join(", ")}</p></Show>
      </>)}</Show></Failed>
    </>
  );
}

/** The active reroutes of the channels you see (mue reroute, --lift; ADR 0023). One is set from its channel's options. */
function Reroutes() {
  const [list, { refetch }] = createResource(() => api<(RerouteView & { can_lift: boolean })[]>("ops.reroutes"));
  createEffect(on(changes, (c) => {
    if (c.n && (c.all || c.ops || c.config)) void refetch();
  }, { defer: true }));
  const [err, setErr] = createSignal("");
  const lift = async (r: RerouteView) => {
    setErr("");
    try {
      await liftReroute(r.channel.path, r.channel.id);
    } catch (e) {
      setErr(problemText(e));
    } finally {
      void refetch(); // a refusal can mean it was lifted meanwhile
    }
  };
  return (
    <>
      <h2 id="ops-reroutes" class="section-heading settings-section">Reroutes</h2>
      <p class="muted small">Channels sent to other agents, on another run or prompt, for now. Set one from a channel's options; lifting it puts the channel back.</p>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Failed res={list}><Show when={loaded(list)} fallback={<p class="muted small" role="status">Loading…</p>}>{(rows) => (
        <Show when={rows().length} fallback={<Empty text="No channel is rerouted." />}>
          <div class="list" aria-label="Active reroutes"><For each={rows()}>{(r) => (
            <div class="row">
              <span class="row-title">
                <A class="strong" href={`/c/${r.channel.path}`}>#{r.channel.path}</A>
                <span class="muted small session-detail">{r.reason} · {rerouteWhen(r)}</span>
                <span class="session-detail"><RerouteChanges changes={r.changes} prompt={r.prompt ?? r.prompt_add} /></span>
              </span>
              <Show when={r.can_lift}><button class="btn ghost small" aria-label={`Lift the reroute on ${r.channel.path}`} onClick={() => void lift(r)}>Lift</button></Show>
            </div>
          )}</For></div>
        </Show>
      )}</Show></Failed>
    </>
  );
}

/** Open live previews (mue previews, mue preview share, revoke and stop; ADR 0022): the ones you may see, whichever wrapper runs them. */
function Previews() {
  const [list, { refetch }] = createResource(() => api("previews.list"));
  createEffect(on(changes, (c) => {
    if (c.n && (c.all || c.ops || c.config)) void refetch();
  }, { defer: true }));
  const [err, setErr] = createSignal("");
  const act = async (call: () => Promise<unknown>) => {
    setErr("");
    try {
      await call();
    } catch (e) {
      setErr(problemText(e));
    } finally {
      void refetch(); // a refusal can mean it ended meanwhile
    }
  };
  return (
    <>
      <h2 id="ops-previews" class="section-heading settings-section">Open previews</h2>
      <p class="muted small">Servers that agents run from their worktrees for someone to look at. One ends with its thread, after 2 hours without use, and after 24 hours at most.</p>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Failed res={list}><Show when={loaded(list)} fallback={<p class="muted small" role="status">Loading…</p>}>{(r) => (
        <Show when={r().previews.length} fallback={<Empty text="No open previews." />}>
          <div class="list" aria-label="Open previews"><For each={r().previews}>{(p: any) => (
            <div class="row">
              <PreviewState p={p} />
              <span class="row-title">
                <A class="strong" href={`/t/${p.thread}`}>{p.title ?? p.thread_title ?? p.id}</A>
                <span class="muted small session-detail">@{p.agent}{p.wrapper !== p.agent ? ` on wrapper ${p.wrapper}` : ""} · {p.port ? `port ${p.port}` : "no port yet"} · {p.id}{p.shared ? " · shared with its thread's readers" : ""}</span>
                <span class="muted small session-detail">{previewTimes(p)}</span>
                <Show when={p.notes_md}><details class="small session-detail"><summary>Notes</summary><div class="md" innerHTML={markdown(p.notes_md)} /></details></Show>
              </span>
              <PreviewActions p={p} act={act} />
            </div>
          )}</For></div>
        </Show>
      )}</Show></Failed>
    </>
  );
}

/**
 * Chat connectors (mue connectors; ADR 0016): whether each adapter runs in this server, what each app is bound to, and
 * every linked chat account with Unlink (mue links --all, mue unlink). Admins.
 */
function Connectors() {
  const [list] = createResource(() => api<any[]>("connectors.list"));
  const [links, { refetch }] = createResource(() => api<any[]>("links.list", {}, undefined, { all: "true" }));
  const [err, setErr] = createSignal("");
  const unlink = async (l: any) => {
    if (!confirm(`Unlink ${l.name ?? l.user} (${l.connector}) from @${l.member}? Its messages will then be read as context only.`)) return;
    setErr("");
    try {
      await api("links.remove", {}, { connector: l.connector, workspace: l.workspace, user: l.user });
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  return (
    <>
      <h2 id="ops-connectors" class="section-heading settings-section">Connectors</h2>
      <p class="muted small">Chat tools whose threads reach project leads (ops/connectors.yaml). People link their chat account from the chat; anyone unlinked is read as context only.</p>
      <Failed res={list}><Show when={loaded(list)} fallback={<p class="muted small" role="status">Loading…</p>}>{(rows) => (
        <Show when={rows().length} fallback={<Empty text="No connectors." detail="Admins add them in ops/connectors.yaml." />}>
          <div class="list" aria-label="Connectors"><For each={rows()}>{(c: any) => (
            <div class="row">
              <span class={`chip ${c.adapter === "running" ? "st-ready" : "st-waiting"}`}>{c.adapter === "running" ? "running" : "no adapter"}</span>
              <span class="row-title">
                <span class="strong">{c.name}</span>
                <span class="muted small session-detail">{c.links} linked {c.links === 1 ? "account" : "accounts"} · {c.threads} linked {c.threads === 1 ? "thread" : "threads"}</span>
                <Show when={c.last_send_error}>{(e) => <span class="error small session-detail">Last failed send {agoText(e().at)}: {e().error}</span>}</Show>
                <For each={c.apps}>{(a: any) => (<>
                  <span class="small session-detail">@{a.name} → <Show when={a.kind} fallback={<>project <A href={`/projects?p=${encodeURIComponent(a.project)}`}>{a.project}</A>, home channel {a.home_channel}, reacts :{a.reaction_emoji}: to mentions elsewhere</>}>
                    kind <A href={`/projects?p=${encodeURIComponent(a.kind)}`}>{a.kind}</A>{a.dm ? ", dm" : ""}{a.watched_channels.length ? `, watches ${a.watched_channels.map((w: any) => `${w.channel}${w.new_threads ? " (new threads start one)" : ""}`).join(", ")}` : ""}
                  </Show></span>
                  {/* Its setup on the platform, step by step (mue connectors shows the same). */}
                  <Show when={a.setup}>{(st) => (<>
                    <span class="muted small session-detail">Setup: {st().state}<Show when={st().error}>: <span class="error">{st().error}</span></Show></span>
                    <ol class="small session-detail" aria-label={`@${a.name} setup`}>
                      <For each={st().steps}>{(x: any) => (
                        <li>{x.done ? "✓" : "○"} {x.step}: {x.detail}<Show when={x.url}> · <a href={x.url} target="_blank" rel="noopener">{x.step === "install" ? "Install in Slack" : "Open"}</a></Show></li>
                      )}</For>
                    </ol>
                    <Show when={st().manifest}><details class="small session-detail"><summary>Manifest</summary><pre>{JSON.stringify(st().manifest, null, 2)}</pre></details></Show>
                  </>)}</Show>
                </>)}</For>
              </span>
            </div>
          )}</For></div>
        </Show>
      )}</Show></Failed>
      <h3 class="ops-subhead">Linked chat accounts</h3>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Failed res={links}><Show when={loaded(links)} fallback={<p class="muted small" role="status">Loading…</p>}>{(rows) => (
        <Show when={rows().length} fallback={<p class="muted small">Nobody has linked a chat account yet.</p>}>
          <div class="list" aria-label="Linked chat accounts"><For each={rows()}>{(l: any) => (
            <div class="row">
              <span class="row-title"><span class="strong">{l.name ?? l.user} → @{l.member}</span><span class="muted small session-detail">{l.connector} · workspace {l.workspace} · {l.user} · linked {agoText(l.linked_at)}</span></span>
              <button class="btn ghost small" aria-label={`Unlink ${l.name ?? l.user} from @${l.member}`} onClick={() => void unlink(l)}>Unlink</button>
            </div>
          )}</For></div>
        </Show>
      )}</Show></Failed>
    </>
  );
}

/** The server's `why` starts a sentence here. */
const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);

/** "Test an address" (mue email route): which route mail to it takes, why, and the routes it beat. */
function RouteTest(props: { inbound: string }) {
  const [address, setAddress] = createSignal("");
  const [result, setResult] = createSignal<any>(null);
  const [err, setErr] = createSignal("");
  const test = async (e: Event) => {
    e.preventDefault();
    setErr("");
    setResult(null);
    try {
      setResult(await api("email.route", {}, undefined, { address: address() }));
    } catch (x) {
      setErr(problemText(x));
    }
  };
  const at = (x: any) => (x.channel ? <>{x.kind === "catch_all" ? "the catch-all" : <>{x.kind} <code>{x.match}</code></>} → <A href={`/c/${x.channel}`}>#{x.channel}</A></> : <>{x.kind === "catch_all" ? "the catch-all" : x.kind === "exact" ? "an exact address" : "a pattern"} to a channel you cannot read</>);
  return (
    <form class="route-test" onSubmit={(e) => void test(e)} aria-label="Test an address">
      <label class="small">Test an address <input value={address()} onInput={(e) => setAddress(e.currentTarget.value)} placeholder={`support or support@${props.inbound}`} /></label>
      <button class="btn small" type="submit" disabled={!address().trim()}>Test</button>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={result()}>{(r) => (
        <div class="small" role="status">
          <Show when={r().route} fallback={<p><span class="strong">{r().address}</span>: {r().reserved ? "reserved" : "no route"}. {cap(r().why)}.</p>}>
            <p><span class="strong">{r().address}</span>: {at(r().route)}. {cap(r().why)}.</p>
            <For each={r().beaten}>{(b: any) => <p class="muted">Also matches {at(b)}: {b.why}.</p>}</For>
          </Show>
        </div>
      )}</Show>
    </form>
  );
}

/**
 * Email (mue email status, route, move-routes, suppressions, unsuppress; ADR 0019, 0021): the setup, each domain's
 * routing table as you may see it and a box that says which route an address takes, the DNS records the domain needs;
 * admins also see mail that was not posted, the addresses Mue no longer mails, and the move of channels' ops.email.
 */
function Email() {
  const [status, { refetch }] = createResource(() => api("email.status"));
  // Admins only (the status's quarantine says so): nobody else is shown a list they would be refused.
  const admin = () => !!loaded(status)?.quarantine;
  const [suppressed, { refetch: refetchSuppressed }] = createResource(() => (admin() ? true : null), () => api<any[]>("email.suppressions"));
  createEffect(on(changes, (c) => {
    if (!c.n || !(c.all || c.config || c.ops)) return;
    void refetch();
    if (admin()) void refetchSuppressed();
  }, { defer: true }));
  const [err, setErr] = createSignal("");
  const [done, setDone] = createSignal("");
  const [moved, setMoved] = createSignal<any>(null);
  const [moveErr, setMoveErr] = createSignal("");
  const move = async () => {
    if (!confirm("Draft the move of every channel's ops.email into the routing table? Nothing changes until the draft is merged.")) return;
    setMoveErr("");
    try {
      setMoved(await api("email.routes.move", {}, {}));
    } catch (e) {
      setMoveErr(problemText(e));
    }
  };
  const unsuppress = async (s: any) => {
    if (!confirm(`Mail ${s.address} again? It was suppressed after a ${s.reason.replace(/_/g, " ")}.`)) return;
    setErr("");
    setDone("");
    try {
      const r = await api("email.unsuppress", {}, { address: s.address });
      setDone(r.removed ? `${s.address} removed: Mue may mail it again.` : `${s.address} was not suppressed.`);
      void refetchSuppressed();
      void refetch();
    } catch (e) {
      setErr(problemText(e));
    }
  };
  return (
    <>
      <h2 id="ops-email" class="section-heading settings-section">Email</h2>
      <Failed res={status}><Show when={loaded(status)} fallback={<p class="muted small" role="status">Loading…</p>}>{(r) => (
        <Show when={r().configured} fallback={<Empty text="Email is not set up." detail="Admins set it up in ops/email.yaml." />}>
          <p class="muted small">Domain {r().domain}; mail arrives at *@{r().inbound} ({r().transport}, {r().region}).</p>
          <For each={r().domains}>{(d: any) => (<>
            <h3 class="ops-subhead">Routes for *@{d.inbound}</h3>
            <p class="muted small">{d.legacy ? "Each channel's own ops.email (configuration from before the routing table)." : <>From <Show when={admin()} fallback={<code>{d.file}</code>}><A href={`/config?path=${encodeURIComponent(d.file)}`}><code>{d.file}</code></A></Show>.</>} An exact address wins, then the pattern with the longest literal part, then the catch-all.</p>
            <Show when={d.routes.length} fallback={<p class="muted small">No route to a channel you can see.</p>}>
              <div class="db-grid-wrap"><table class="db-grid" aria-label={`Routes for ${d.inbound}`}>
                <thead><tr><th>Kind</th><th>Address</th><th>Channel</th><th>Name and senders</th><th>Threads with mail</th></tr></thead>
                <tbody><For each={d.routes}>{(x: any) => (
                  <tr>
                    <td>{x.kind === "catch_all" ? "catch-all" : x.kind}<Show when={x.primary}> <span class="chip" title="A new outbound thread is sent from it">primary</span></Show></td>
                    <td><code>{x.address}</code></td>
                    <td><A href={`/c/${x.channel}`}>#{x.channel}</A><Show when={x.can_send}> <span class="chip st-ready">you may send</span></Show></td>
                    <td class="small">{x.display_name ? `“${x.display_name}” · ` : ""}senders: {x.senders === "anyone" ? "anyone" : x.senders.join(", ")}</td>
                    <td class="small"><Show when={x.threads?.length} fallback={<span class="muted">No thread has mail yet.</span>}>{x.mail_threads} thread{x.mail_threads === 1 ? "" : "s"} with mail: <For each={x.threads}>{(t: any, i) => <>{i() ? ", " : ""}<A href={`/t/${t.id}`}>{t.title}</A></>}</For></Show></td>
                  </tr>
                )}</For></tbody>
              </table></div>
            </Show>
          </>)}</For>
          <RouteTest inbound={r().inbound} />
          <Show when={r().move}>
            <p class="small">Channels still bind addresses with <code>ops.email</code>. New configuration is refused until they move into the routing table.</p>
            <Show when={moved()} fallback={<button class="btn small" onClick={() => void move()}>Draft the move</button>}>{(m) => (
              <p class="small" role="status">Draft {m().draft} moves {m().moved} address{m().moved === 1 ? "" : "es"} into <code>{m().file}</code>. <A href={`/config?draft=${m().draft}`}>Review and merge it</A>.</p>
            )}</Show>
            <Show when={moveErr()}><div class="error" role="alert">{moveErr()}</div></Show>
          </Show>
          <h3 class="ops-subhead">DNS records</h3>
          <p class="muted small">The records the domain needs, at its DNS host (or made by your infrastructure): Mue changes no DNS.</p>
          <div class="db-grid-wrap"><table class="db-grid" aria-label="DNS records to make">
            <thead><tr><th>Type</th><th>Name</th><th>Value</th><th>Why</th></tr></thead>
            <tbody><For each={r().dns}>{(d: any) => <tr><td>{d.type}</td><td><code>{d.name}</code></td><td><code>{d.value}</code></td><td>{d.why}</td></tr>}</For></tbody>
          </table></div>
          <Show when={r().topics}>{(topics) => (<>
            <h3 class="ops-subhead">Delivery from SES</h3>
            <p class="muted small">Mue confirms each SNS subscription itself; until it has, SNS delivers nothing.</p>
            <div class="list" aria-label="SNS topics"><For each={topics()}>{(t: any) => (
              <div class="row">
                <span class={`chip ${t.confirmed_at ? "st-ready" : "st-failed"}`}>{t.confirmed_at ? "confirmed" : "not confirmed"}</span>
                <span class="row-title"><span class="strong">{t.topic}</span><span class="muted small session-detail">last notification {t.last_notification_at ? agoText(t.last_notification_at) : "never"} · <code>{t.arn}</code></span></span>
              </div>
            )}</For></div>
            <Show when={r().staged}>{(st) => <p class="muted small">Mail waiting under the staging prefix: {"error" in st() ? `unknown (${st().error})` : `${st().count}${st().more ? "+" : ""}`}.</p>}</Show>
          </>)}</Show>
          <Show when={r().queues}>{(qs) => (<>
            {/* P2a: what waits, in and out; drafts asked to be sent are in Needs me. */}
            <h3 class="ops-subhead">Queues</h3>
            <div class="list" aria-label="Email queues">
              <div class="row"><span class="row-title"><span class="strong">Inbound</span><span class="muted small session-detail">{r().staged && !("error" in r().staged) ? `${r().staged.count}${r().staged.more ? "+" : ""} staged · ` : ""}{qs().deferred} deferred (over an address's limit a minute; retried by the sweep)</span></span></div>
              <div class="row"><span class="row-title"><span class="strong">Outbound</span><span class="muted small session-detail">{qs().outbound.send_requested ?? 0} asked to send · {(qs().outbound.approved ?? 0) + (qs().outbound.sending ?? 0)} sending · {qs().outbound.failed ?? 0} failed · {qs().outbound.sent_24h ?? 0} sent in the last 24 hours</span></span>
                <A class="btn ghost small" href="/#attention-email">Asked to send in Needs me</A></div>
            </div>
          </>)}</Show>
          <Show when={r().quarantine}>{(q) => (<>
            <h3 class="ops-subhead">Not posted</h3>
            <p class="muted small">{Object.entries(q().counts as Record<string, number>).map(([k, v]) => `${v} ${k}`).join(", ") || "Every mail was posted."}</p>
            <Show when={q().recent.length}>
              <div class="list" aria-label="Recent mail not posted"><For each={q().recent}>{(m: any) => (
                <div class="row">
                  <span class={`chip ${m.disposition === "quarantined" ? "st-waiting" : "st-failed"}`}>{m.disposition}</span>
                  <span class="row-title"><span class="strong">{m.from_addr ?? "?"}: {m.subject ?? ""}</span><span class="muted small session-detail">to {m.recipient}{m.reason ? ` · ${m.reason}` : ""} · {m.id}</span></span>
                  <span class="muted small">{agoText(m.created_at)}</span>
                </div>
              )}</For></div>
            </Show>
          </>)}</Show>
          <Show when={r().receipts?.length}>
            <h3 class="ops-subhead">Recent receipts</h3>
            <p class="muted small">Every mail Mue took, whatever became of it, with why. Mue never bounces.</p>
            <div class="list" aria-label="Recent receipts"><For each={r().receipts}>{(m: any) => (
              <div class="row">
                <span class={`chip ${m.disposition === "posted" ? "st-ready" : m.disposition === "quarantined" ? "st-waiting" : "st-failed"}`}>{m.disposition}</span>
                <span class="row-title"><span class="strong">{m.from_addr ?? "?"}: {m.subject ?? ""}</span><span class="muted small session-detail">to {m.recipient}{m.reason ? ` · ${m.reason}` : ""} · {m.id}<Show when={m.thread_id}> · <A href={`/t/${m.thread_id}`}>open the thread</A></Show></span></span>
                <span class="muted small">{agoText(m.created_at)}</span>
              </div>
            )}</For></div>
          </Show>
        </Show>
      )}</Show></Failed>
      <Show when={admin()}>
        <h3 class="ops-subhead">Suppressed addresses</h3>
        <p class="muted small">Mue no longer mails these, after a hard bounce or a complaint. Remove one only when you know it is fixed.</p>
        <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
        <Show when={done()}><p class="small" role="status">{done()}</p></Show>
        <Failed res={suppressed}><Show when={loaded(suppressed)} fallback={<p class="muted small" role="status">Loading…</p>}>{(rows) => (
          <Show when={rows().length} fallback={<p class="muted small">No suppressed addresses.</p>}>
            <div class="list" aria-label="Suppressed addresses"><For each={rows()}>{(s: any) => (
              <div class="row">
                <span class="row-title"><span class="strong">{s.address}</span><span class="muted small session-detail">{s.reason.replace(/_/g, " ")} · {agoText(s.created_at)}</span></span>
                <button class="btn ghost small" aria-label={`Remove ${s.address} from the suppressed addresses`} onClick={() => void unsuppress(s)}>Remove</button>
              </div>
            )}</For></div>
          </Show>
        )}</Show></Failed>
      </Show>
    </>
  );
}

/** Set a kill switch (mue kill): scope, target, mode and a reason, confirmed. People, operators and admins may (the server's rule). */
function KillForm(props: { people: any[]; peopleError?: unknown; onSet: () => void }) {
  const [scope, setScope] = createSignal<"installation" | "host" | "channel_tree">("installation");
  const [target, setTarget] = createSignal("");
  const [mode, setMode] = createSignal<"stop" | "drain">("stop");
  const [reason, setReason] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [done, setDone] = createSignal("");
  const agents = createMemo(() => props.people.filter((m) => m.kind === "agent"));
  const where = () => (scope() === "installation" ? "the whole installation" : scope() === "host" ? `@${target()}'s wrapper` : `#${target()} and its sub-channels`);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy()) return;
    if (scope() !== "installation" && !target()) return setErr(scope() === "host" ? "Choose an agent." : "Choose a channel.");
    if (!confirm(`Set a ${mode()} kill switch on ${where()}? ${mode() === "stop" ? "Agent runs in scope end now." : "Running work finishes; nothing new starts."}`)) return;
    setBusy(true);
    setErr("");
    setDone("");
    try {
      const r = await api("ops.kill", {}, { scope: scope(), ...(scope() === "installation" ? {} : { target: target() }), mode: mode(), reason: reason().trim() });
      setDone(`Kill switch ${r.id} set (${r.mode}); it ended ${r.ended_claims} ${r.ended_claims === 1 ? "claim" : "claims"}.`);
      setReason("");
      props.onSet();
    } catch (x) {
      setErr(problemText(x));
    } finally { setBusy(false); }
  };
  return (
    <details class="ops-kill-form">
      <summary class="btn ghost small">Set a kill switch</summary>
      <Show when={props.peopleError}><div class="error small" role="alert">Agents could not load, so none can be chosen: {problemText(props.peopleError)}</div></Show>
      <form class="inline-form invite-form" aria-label="Set a kill switch" onSubmit={submit}>
        <label>Scope<select value={scope()} onChange={(e) => { setScope(e.currentTarget.value as "host"); setTarget(""); }}>
          <option value="installation">Whole installation</option>
          <option value="host">One agent's wrapper</option>
          <option value="channel_tree">A channel and its sub-channels</option>
        </select></label>
        <Show when={scope() === "host"}><label>Agent<select value={target()} onChange={(e) => setTarget(e.currentTarget.value)}>
          <option value="">Choose an agent</option>
          <For each={agents()}>{(m) => <option value={m.handle}>@{m.handle}</option>}</For>
        </select></label></Show>
        <Show when={scope() === "channel_tree"}><label>Channel<select value={target()} onChange={(e) => setTarget(e.currentTarget.value)}>
          <option value="">Choose a channel</option>
          <For each={channels() ?? []}>{(c) => <option value={c.path}>#{c.path}</option>}</For>
        </select></label></Show>
        <label>Mode<select value={mode()} onChange={(e) => setMode(e.currentTarget.value as "stop")}>
          <option value="stop">Stop</option>
          <option value="drain">Drain</option>
        </select></label>
        <label>Reason<input required placeholder="Why, for whoever lifts it" value={reason()} onInput={(e) => setReason(e.currentTarget.value)} /></label>
        <button class="btn danger" disabled={busy() || !reason().trim()}>{busy() ? "Setting…" : "Set kill switch"}</button>
      </form>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
      <Show when={done()}><p class="small" role="status">{done()}</p></Show>
    </details>
  );
}

/** Ended runs you can read (mue runs), with the CLI's filters. */
function Runs() {
  const [since, setSince] = createSignal("7d");
  const [channel, setChannel] = createSignal("");
  const [state, setState] = createSignal("");
  const [arm, setArm] = createSignal("");
  const [query, setQuery] = createSignal<Record<string, string | undefined>>({ since: "7d" });
  const [runs, { refetch }] = createResource(query, (q) => api<any[]>("runs.list", {}, undefined, q));
  // A run ends with its claim: a thread event (or a reconnect) may be one. A config change may grant or revoke your read.
  createEffect(on(changes, (c) => { if (c.n && (c.all || c.config || c.threads.length)) void refetch(); }, { defer: true }));
  const apply = (e: Event) => {
    e.preventDefault();
    setQuery({ since: since().trim() || undefined, channel: channel() || undefined, state: state() || undefined, arm: arm().trim() || undefined });
  };
  return (
    <>
      <h2 id="ops-runs" class="section-heading settings-section">Ended runs</h2>
      <form class="inline-form invite-form" aria-label="Filter ended runs" onSubmit={apply}>
        <label>Since<input placeholder="7d, 12h or an ISO time" value={since()} onInput={(e) => setSince(e.currentTarget.value)} /></label>
        <label>Channel<select value={channel()} onChange={(e) => setChannel(e.currentTarget.value)}>
          <option value="">Every channel</option>
          <For each={channels() ?? []}>{(c) => <option value={c.path}>#{c.path}</option>}</For>
        </select></label>
        <label>State<select value={state()} onChange={(e) => setState(e.currentTarget.value)}>
          <option value="">Any</option>
          <option value="settled">Settled</option>
          <option value="failed">Failed</option>
          <option value="cancelled">Cancelled</option>
        </select></label>
        <label>Experiment arm<input placeholder="experiment:arm" value={arm()} onInput={(e) => setArm(e.currentTarget.value)} /></label>
        <button class="btn">Show runs</button>
      </form>
      <Failed res={runs}>
        <Show when={loaded(runs)} fallback={<p class="muted small" role="status">Loading…</p>}>{(list) => (
          <Show when={list().length} fallback={<Empty text="No ended runs match." detail="Widen Since, or pick another channel." />}>
            <div class="list" aria-label="Ended runs"><For each={list()}>{(r: any) => (
              <div class="row ops-run">
                <span class={`chip ${r.state === "failed" ? "st-failed" : r.state === "settled" ? "st-ready" : ""}`}>{r.state}{r.exit ? `: ${r.exit}` : ""}</span>
                <span class="row-title"><A href={`/t/${r.thread}`} class="strong">{r.title}</A><span class="muted small session-detail">#{r.channel} · @{r.member}{r.end_reason ? ` · ${r.end_reason}` : ""}{r.model ? ` · ${r.model}` : ""}{r.duration_s ? ` · ${r.duration_s < 60 ? `${Math.round(r.duration_s)}s` : `${Math.round(r.duration_s / 60)}m`}` : ""} · ended {agoText(r.ended_at)}</span></span>
                <Show when={r.transcript}><A href={`/runs/${r.claim}/transcript`} class="btn ghost small" aria-label={`Transcript of ${r.title} (${r.claim})`}>Transcript</A></Show>
              </div>
            )}</For></div>
          </Show>
        )}</Show>
      </Failed>
    </>
  );
}
