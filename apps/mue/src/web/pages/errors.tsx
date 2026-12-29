// Errors (ADR 0018, web parity with `mue errors`): issues of the telemetry projects you may read (error issues and, P2,
// metric alerts apart; findings people and agents report, with a form to report one), one issue with its latest event,
// its events by flag and its user feedback, all feedback, and one trace across projects. Everything an event carries was
// written by the reporting app (or whoever reported the finding): it is rendered as text nodes only (never innerHTML), and the server decides who may change an issue (a refused action
// shows its named problem).
import { A, useNavigate, useParams } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, Show, type Accessor } from "solid-js";
import { agoText, api, ApiError, problemText } from "../api.ts";
import { loaded } from "../resource.ts";
import { Empty } from "./common.tsx";

const STATUSES = ["open", "resolved", "ignored", "expected"] as const;
const KINDS = ["error", "metric", "finding"] as const;
const KIND_TAB = { error: "Errors", metric: "Metric alerts", finding: "Findings" };
const KIND_ROWS = { error: "issues", metric: "metric alerts", finding: "findings" };
/** errors.list's most: the counts are of these, the most recently seen. */
const LIMIT = 100;

/** A named problem: its code beside the text, as the CLI prints it. */
export const refusal = (e: unknown) => (e instanceof ApiError && e.problem["code"] ? `${e.problem["code"]}: ${problemText(e)}` : problemText(e));

/** The telemetry pages, one link each, as on every one of them. */
export function TelemetryNav() {
  return (
    <nav class="settings-sections telemetry-nav" aria-label="Telemetry pages">
      <A class="btn ghost small" href="/errors" end>Errors</A>
      <A class="btn ghost small" href="/feedback">Feedback</A>
      <A class="btn ghost small" href="/analytics">Analytics</A>
      <A class="btn ghost small" href="/flags">Flags</A>
      <A class="btn ghost small" href="/metrics">Metrics</A>
      <A class="btn ghost small" href="/telemetry">Settings</A>
    </nav>
  );
}

/**
 * The project a telemetry page shows: the readable projects, and the chosen one (the first until one is picked). The
 * select is `ProjectSelect`.
 */
export function useTelemetryProject() {
  const [projects] = createResource(() => api<{ projects: any[] }>("telemetry.projects"));
  const [picked, setPicked] = createSignal("");
  const slug = () => picked() || loaded(projects)?.projects[0]?.slug || "";
  return { projects, slug, setSlug: setPicked };
}

export function ProjectSelect(props: { projects: Accessor<any[] | undefined>; slug: string; onChange: (slug: string) => void }) {
  return (
    <label class="small">Project <select value={props.slug} onChange={(e) => props.onChange(e.currentTarget.value)} aria-label="Project">
      <For each={props.projects() ?? []}>{(p) => <option value={p.slug}>{p.title} ({p.slug})</option>}</For>
    </select></label>
  );
}

/** A flag value as stored (JSON text: `true`, `"control"`), shown bare. */
const flagValue = (v: unknown) => {
  try {
    return String(typeof v === "string" ? JSON.parse(v) : v);
  } catch {
    return String(v);
  }
};

/** An exception's first line, or the message. */
export function eventTitle(e: any): string {
  const x = e?.exception?.values?.at(-1);
  return x ? `${x.type ?? "Error"}: ${x.value ?? ""}` : e?.message ?? "(no message)";
}

const frameText = (f: any) => `${f.function ?? "?"} (${f.module ?? f.filename ?? f.abs_path ?? "?"}${f.lineno ? `:${f.lineno}${f.colno ? `:${f.colno}` : ""}` : ""})`;

function resolvedText(i: any): string {
  const r = i.resolved_in;
  if (i.status !== "resolved" || !r) return "";
  return r.sha ? `in ${String(r.sha).slice(0, 12)}${r.no_ancestry ? " (no ancestry checked)" : ""}` : r.release ? `in release ${r.release}` : "in the next release";
}

export function ErrorsPage() {
  const nav = useNavigate();
  const [project, setProject] = createSignal("");
  const [status, setStatus] = createSignal<(typeof STATUSES)[number]>("open");
  const [kind, setKind] = createSignal<(typeof KINDS)[number]>("error");
  // A finding being written: kept here, so another kind's tab does not drop it.
  const EMPTY = { project: "", fingerprint: "finding:", title: "", body: "" };
  const [draft, setDraft] = createSignal(EMPTY);
  const [reporting, setReporting] = createSignal(false);
  const [reportErr, setReportErr] = createSignal("");
  const [reported, setReported] = createSignal<any>(null);
  const [trace, setTrace] = createSignal("");
  const [projects] = createResource(() => api<{ projects: any[] }>("telemetry.projects"));
  const [release, setRelease] = createSignal("");
  const [since, setSince] = createSignal("");
  // A resource skips a falsy source, and "" is every project: so the source is wrapped.
  const [issues, { refetch }] = createResource(() => ({ project: project(), kind: kind(), release: release(), since: since() }), (s) => api<{ issues: any[] }>("errors.list", {}, undefined, { ...s, limit: String(LIMIT) }));
  const counts = createMemo(() => {
    const all = loaded(issues)?.issues ?? [];
    return Object.fromEntries(STATUSES.map((s) => [s, all.filter((i) => i.status === s).length])) as Record<string, number>;
  });
  const reportTo = () => draft().project || project() || loaded(projects)?.projects[0]?.slug || "";
  const report = async (e: Event) => {
    e.preventDefault();
    setReporting(true); setReportErr(""); setReported(null);
    const sent = draft();
    const { fingerprint, title, body } = sent;
    try {
      setReported(await api("errors.report", { slug: reportTo() }, { fingerprint, title, body }));
      // What was typed while it was sent stays.
      if (draft() === sent) setDraft({ ...EMPTY, project: sent.project });
      void refetch();
    } catch (x) {
      setReportErr(refusal(x));
    } finally {
      setReporting(false);
    }
  };
  const shown = () => (loaded(issues)?.issues ?? []).filter((i) => i.status === status());
  return (
    <div class="page errors-page">
      <div class="page-head"><div>
        <h1>Errors</h1>
        <p class="page-intro">Error issues reported by the apps' telemetry, grouped by fingerprint, and metric alerts (a route's latency or error rate, a vital) as issues of their own, and findings: problems a person or an agent reports. A new or regressed issue opens one thread in its project's issues channel.</p>
      </div></div>
      <TelemetryNav />
      <div class="errors-filters">
        <label class="small">Project <select value={project()} onChange={(e) => setProject(e.currentTarget.value)} aria-label="Project">
          <option value="">All projects</option>
          <For each={loaded(projects)?.projects ?? []}>{(p) => <option value={p.slug}>{p.title} ({p.slug})</option>}</For>
        </select></label>
        <label class="small">Seen in release <input value={release()} onChange={(e) => setRelease(e.currentTarget.value.trim())} placeholder="any" maxLength={200} /></label>
        <label class="small">Last seen <select value={since()} onChange={(e) => setSince(e.currentTarget.value)}>
          <option value="">any time</option><option value="1h">in the last hour</option><option value="24h">in the last day</option><option value="7d">in the last 7 days</option><option value="30d">in the last 30 days</option>
        </select></label>
        <form class="errors-trace-form" onSubmit={(e) => { e.preventDefault(); if (trace().trim()) nav(`/errors/trace/${trace().trim().toLowerCase()}`); }}>
          <input value={trace()} onInput={(e) => setTrace(e.currentTarget.value)} placeholder="Trace ID (32 hex)" aria-label="Trace ID" pattern="[0-9a-fA-F]{32}" />
          <button class="btn small nowrap" type="submit">Show trace</button>
        </form>
        <button class="btn ghost small" onClick={() => void refetch()}>Refresh</button>
        <div class="segmented" role="group" aria-label="Issue kind">
          <For each={KINDS}>{(k) => <button type="button" aria-pressed={kind() === k} onClick={() => setKind(k)}>{KIND_TAB[k]}</button>}</For>
        </div>
      </div>
      <Show when={kind() === "finding"}>
        <details class="card"><summary class="strong">Report a finding</summary><form class="flag-form" aria-label="Report a finding" onSubmit={(e) => void report(e)}>
          <p class="muted small">Look through the open findings first: the same fingerprint counts as another report of that finding, and reopens it once resolved. Those who may post in the project's issues channel report.</p>
          <div class="flag-fields">
            <label class="small">Project <select value={reportTo()} onChange={(e) => setDraft({ ...draft(), project: e.currentTarget.value })}>
              <For each={loaded(projects)?.projects ?? []}>{(p) => <option value={p.slug}>{p.title} ({p.slug})</option>}</For>
            </select></label>
            <label class="small">Fingerprint <span class="muted">(finding:area:key; the area is a table, route, file or metric, not who reports)</span><input class="mono" value={draft().fingerprint} onInput={(e) => setDraft({ ...draft(), fingerprint: e.currentTarget.value })} placeholder="finding:threads:missing-index" required /></label>
            <label class="small">Title <input value={draft().title} onInput={(e) => setDraft({ ...draft(), title: e.currentTarget.value })} maxLength={200} required /></label>
          </div>
          <label class="small">What you found <textarea rows={5} value={draft().body} onInput={(e) => setDraft({ ...draft(), body: e.currentTarget.value })} maxLength={8192} required /></label>
          <Show when={reportErr()}><div class="error" role="alert">{reportErr()}</div></Show>
          <Show when={reported()}>{(r) => <div class="ok" role="status">{r().outcome === "new" ? "Reported" : r().outcome === "counted" ? "Counted on an existing finding" : "Reopened a finding"}: <A href={`/errors/${r().issue.id}`} class="mono">{r().issue.id}</A> ({r().issue.status}, {r().issue.events} {r().issue.events === 1 ? "report" : "reports"}).<Show when={r().body_filtered}> Part of the body was read as an email address, a secret or text the project scrubs, and stored as [email] or [Filtered]: open the finding to see what was kept.</Show></div>}</Show>
          <div class="actions"><button class="btn primary small" type="submit" disabled={reporting() || !reportTo()}>Report</button></div>
        </form></details>
      </Show>
      <div class="tabs" role="tablist" aria-label="Issues by status">
        <For each={STATUSES}>{(s) => (
          <button class="tab" classList={{ on: status() === s }} role="tab" aria-selected={status() === s} onClick={() => setStatus(s)}>
            {s[0]!.toUpperCase() + s.slice(1)} <span class="count-pill">{counts()[s]}{(loaded(issues)?.issues.length ?? 0) >= LIMIT ? "+" : ""}</span>
          </button>
        )}</For>
      </div>
      <Show when={issues.error}><p class="error" role="alert">{refusal(issues.error)}</p></Show>
      <Show when={loaded(issues)} fallback={<Show when={!issues.error}><p class="muted small" role="status">Loading…</p></Show>}>
        <Show when={shown().length} fallback={<Empty text={`No ${status()} ${KIND_ROWS[kind()]}`} {...(loaded(projects)?.projects.length ? {} : { detail: "No telemetry project you may read yet: an administrator creates one under Telemetry settings." })} />}>
          <div class="list" aria-label={`${status()} ${KIND_ROWS[kind()]}`}>
            <For each={shown()}>{(i) => (
              <A href={`/errors/${i.id}`} class="row error-row">
                <span class="row-title">
                  <span class="strong error-title">{i.type}<Show when={i.culprit && i.kind !== "finding"}> in {i.culprit}</Show></span>
                  <span class="muted small session-detail">{i.project} · {i.kind === "finding" ? i.fingerprint_hash : i.platform} · last seen {agoText(i.last_seen)}{i.last_release ? ` · release ${i.last_release}` : ""}{i.held ? " · held" : ""}{Number(i.feedback) ? ` · ${i.feedback} feedback` : ""}</span>
                </span>
                <span class="small nowrap">{i.kind === "metric" ? `fired ${i.events}×` : i.kind === "finding" ? `reported ${i.events}×` : `${i.events} events · ${i.users} users`}</span>
              </A>
            )}</For>
          </div>
        </Show>
      </Show>
    </div>
  );
}

/** Source context around a frame's line, numbered, the frame's line marked. */
const contextText = (f: any) => {
  const pre: string[] = f.pre_context ?? [];
  const post: string[] = f.post_context ?? [];
  const row = (n: number, t: string, mark: boolean) => `${mark ? ">" : " "} ${String(n).padStart(4)} | ${t}`;
  return [...pre.map((l, i) => row(f.lineno - pre.length + i, l, false)), row(f.lineno, f.context_line, true), ...post.map((l, i) => row(f.lineno + 1 + i, l, false))].join("\n");
};

/**
 * The event as the reporting app sent it, as text nodes: its exceptions, message, facts, tags and breadcrumbs. `sym` (P3): the frames source maps resolved at ingest,
 * shown in place of the raw ones unless `raw`; a frame with source context opens it.
 */
function EventView(props: { e: any; sym?: any[] | null; raw?: boolean }) {
  const exceptions = () => (props.e.exception?.values ?? []).map((x: any, i: number) => {
    const sym = props.raw ? undefined : props.sym?.[i]?.frames;
    return { x, frames: sym && sym.length === (x.stacktrace?.frames?.length ?? 0) ? sym : (x.stacktrace?.frames ?? []) };
  }).reverse();
  const crumbs = () => (props.e.breadcrumbs?.values ?? []).slice(-30);
  const tags = () => Object.entries(props.e.tags ?? {});
  return (
    <div class="event-view">
      <For each={exceptions()}>{({ x, frames }: { x: any; frames: any[] }) => (
        <div class="event-exception">
          <p class="strong error-title">{x.type ?? "Error"}: {x.value ?? ""}</p>
          <Show when={frames.length}>
            <ol class="event-frames" aria-label="Stack frames, innermost first">
              <For each={[...frames].reverse()}>{(f) => (
                <li classList={{ muted: f.in_app === false }}>
                  <span class="mono">{frameText(f)}</span>
                  <Show when={f.context_line !== undefined && (f.pre_context || f.post_context)} fallback={<Show when={f.context_line}><pre class="untrusted">{f.context_line}</pre></Show>}>
                    <details class="frame-context"><summary><span class="mono small">{f.context_line}</span></summary><pre class="untrusted">{contextText(f)}</pre></details>
                  </Show>
                </li>
              )}</For>
            </ol>
          </Show>
        </div>
      )}</For>
      <Show when={props.e.message}><p><span class="muted small">Message </span>{props.e.message}</p></Show>
      <dl class="secret-facts">
        <Show when={props.e.transaction}><div><dt class="muted small">Transaction</dt><dd>{props.e.transaction}</dd></div></Show>
        <Show when={props.e.request?.url}><div><dt class="muted small">Request</dt><dd class="mono">{props.e.request.method ?? ""} {props.e.request.url}</dd></div></Show>
        <div><dt class="muted small">Release</dt><dd>{props.e.release ?? "(none)"}</dd></div>
        <div><dt class="muted small">Environment</dt><dd>{props.e.environment}</dd></div>
        <div><dt class="muted small">Platform</dt><dd>{props.e.platform}{props.e.sdk?.name ? ` · ${props.e.sdk.name} ${props.e.sdk.version ?? ""}` : ""}</dd></div>
        <Show when={props.e.contexts?.trace?.trace_id}>{(t) => <div><dt class="muted small">Trace</dt><dd><A href={`/errors/trace/${t()}`} class="mono">{t()}</A></dd></div>}</Show>
      </dl>
      <Show when={tags().length}>
        <h3 class="ops-subhead">Tags</h3>
        <div class="chips"><For each={tags()}>{([k, v]) => <span class="chip">{k}={String(v)}</span>}</For></div>
      </Show>
      <Show when={crumbs().length}>
        <h3 class="ops-subhead">Breadcrumbs</h3>
        <ol class="event-crumbs">
          <For each={crumbs()}>{(b: any) => (
            <li><span class="muted small mono">{typeof b.timestamp === "number" ? new Date(b.timestamp * 1000).toLocaleTimeString() : ""}</span> {[b.category, b.level].filter(Boolean).join(" ")}<Show when={b.message}>: {b.message}</Show><Show when={b.data}> <span class="mono small">{JSON.stringify(b.data)}</span></Show></li>
          )}</For>
        </ol>
      </Show>
    </div>
  );
}

export function IssuePage() {
  const params = useParams();
  const id = () => params["id"]!;
  const [issue, { refetch }] = createResource(id, (i) => api("errors.show", { id: i }));
  /** P3: the latest event's frames as the SDK sent them, instead of the symbolicated ones. */
  const [raw, setRaw] = createSignal(false);
  const [events, { refetch: refetchEvents }] = createResource(id, (i) => api<{ events: any[] }>("errors.events", { id: i }, undefined, { limit: "20" }));
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [msg, setMsg] = createSignal("");
  const [how, setHow] = createSignal<"in" | "release" | "next">("next");
  const [sha, setSha] = createSignal("");
  const [release, setRelease] = createSignal("");
  const [reason, setReason] = createSignal("");
  const [ignoreFor, setIgnoreFor] = createSignal("1h");
  const [ignoreEvents, setIgnoreEvents] = createSignal("");
  const [below, setBelow] = createSignal("");
  /** One state verb, with the optional reason; a refusal shows its named problem. */
  const act = async (verb: (extra: { reason?: string }) => Promise<unknown>, done: string) => {
    setBusy(true); setErr(""); setMsg("");
    try {
      await verb(reason().trim() ? { reason: reason().trim() } : {});
      setMsg(done);
      setReason("");
      await Promise.all([refetch(), refetchEvents()]);
    } catch (e) {
      setErr(refusal(e));
    } finally {
      setBusy(false);
    }
  };
  const resolve = (e: Event) => {
    e.preventDefault();
    // The web cannot run git: a resolve in a commit is recorded without ancestry (the CLI checks it in a checkout).
    const body = how() === "in" ? { in: sha().trim(), no_ancestry: true } : how() === "release" ? { release: release().trim() } : { next: true };
    void act((x) => api("errors.resolve", { id: id() }, { ...body, ...x }), how() === "in" && loaded(issue)?.issue.kind !== "finding" ? "Resolved without ancestry: an event from a release registered after now reopens it as regressed." : "Resolved.");
  };
  const ignore = (e: Event) => {
    e.preventDefault();
    const n = ignoreEvents().trim();
    void act((x) => api("errors.ignore", { id: id() }, { ...(ignoreFor() ? { for: ignoreFor() } : {}), ...(n ? { events: Number(n) } : {}), ...x }), "Ignored: it reopens after that.");
  };
  return (
    <div class="page issue-page">
      <p class="muted small db-crumb"><A href="/errors">Errors</A></p>
      <Show when={issue.error}><p class="error" role="alert">{refusal(issue.error)}</p></Show>
      <Show when={loaded(issue)}>{(r) => {
        const i = () => r().issue;
        return (
          <>
            <div class="page-head compact-head"><div>
              <h1 class="error-title">{i().type}<Show when={i().culprit && i().kind !== "finding"}> in {i().culprit}</Show></h1>
              <p class="page-intro"><span class="pill">{i().status}</span> <Show when={i().kind === "metric"}><span class="pill">metric alert</span> </Show><Show when={i().kind === "finding"}><span class="pill">finding</span> <span class="mono">{i().fingerprint_hash}</span> </Show>{resolvedText(i())}{i().expected_rate ? ` · expected below ${i().expected_rate}/h` : ""} · {i().project} · {i().platform} · {i().level}{i().held ? " · held: over the project's hourly thread cap" : ""} · <span class="mono">{i().id}</span></p>
            </div></div>
            <div class="meta-grid">
              <div class="fact"><span class="fact-label">Events</span><span>{i().events}</span></div>
              <div class="fact"><span class="fact-label">Users</span><span>{i().users}</span></div>
              <div class="fact"><span class="fact-label">Feedback</span><span>{i().feedback ?? 0}</span></div>
              <div class="fact"><span class="fact-label">First seen</span><span>{agoText(i().first_seen)}{i().first_release ? ` · ${i().first_release}` : ""}</span></div>
              <div class="fact"><span class="fact-label">Last seen</span><span>{agoText(i().last_seen)}{i().last_release ? ` · ${i().last_release}` : ""}</span></div>
              <Show when={Number(i().unknown_release_events)}><div class="fact"><span class="fact-label">From unregistered releases while resolved</span><span>{i().unknown_release_events}</span></div></Show>
              <div class="fact"><span class="fact-label">Thread</span><span><Show when={r().thread} fallback="none">{(t: any) => <A href={`/t/${t().id}`}>{t().title}</A>}</Show></span></div>
            </div>

            <h2 class="section-heading">Change it</h2>
            <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
            <Show when={msg()}><div class="ok" role="status">{msg()}</div></Show>
            <label class="small issue-reason">Reason <span class="muted">(optional, kept on the transition)</span><input value={reason()} onInput={(e) => setReason(e.currentTarget.value)} maxLength={500} /></label>
            <div class="issue-actions">
              <form class="card issue-action" aria-label="Resolve" onSubmit={resolve}>
                <h3 class="ops-subhead">Resolve</h3>
                <div role="radiogroup" aria-label="Resolved where" class="small">
                  <label><input type="radio" name="how" checked={how() === "next"} onChange={() => setHow("next")} /> In the next release</label>
                  <label><input type="radio" name="how" checked={how() === "release"} onChange={() => setHow("release")} /> In release <input value={release()} onInput={(e) => { setRelease(e.currentTarget.value); setHow("release"); }} aria-label="Release version" /></label>
                  <label><input type="radio" name="how" checked={how() === "in"} onChange={() => setHow("in")} /> In commit <input value={sha()} onInput={(e) => { setSha(e.currentTarget.value); setHow("in"); }} aria-label="Fix commit SHA" class="mono" /></label>
                </div>
                <Show when={i().kind === "finding"}><p class="muted small">Any later report of this finding reopens it as regressed, whatever the release.</p></Show>
                <Show when={how() === "in" && i().kind !== "finding"}><p class="muted small">The web cannot run git, so ancestry is not checked: an event from a release registered after now reopens it. To check which releases contain the fix, run <code>mue errors resolve {i().id} --in &lt;sha&gt;</code> in the app's checkout.</p></Show>
                <div class="actions"><button class="btn primary small" type="submit" disabled={busy() || (how() === "in" && !sha().trim()) || (how() === "release" && !release().trim())}>Resolve</button></div>
              </form>
              <form class="card issue-action" aria-label="Ignore" onSubmit={ignore}>
                <h3 class="ops-subhead">Ignore</h3>
                <label class="small">For <select value={ignoreFor()} onChange={(e) => setIgnoreFor(e.currentTarget.value)}>
                  <option value="">(no time limit)</option><option value="30m">30 minutes</option><option value="1h">1 hour</option><option value="1d">1 day</option><option value="7d">7 days</option>
                </select></label>
                <label class="small">or for the next <input type="number" min="1" value={ignoreEvents()} onInput={(e) => setIgnoreEvents(e.currentTarget.value)} aria-label="Events" /> events</label>
                <div class="actions"><button class="btn small" type="submit" disabled={busy()}>Ignore</button></div>
              </form>
              <div class="card issue-action">
                <h3 class="ops-subhead">Expect or reopen</h3>
                <p class="muted small">Expected: its events keep counting, nothing emits. With a rate, an hour above it reopens the issue.</p>
                <label class="small">Below <input type="number" min="1" value={below()} onInput={(e) => setBelow(e.currentTarget.value)} aria-label="Expected events an hour" /> events an hour <span class="muted">(optional)</span></label>
                <div class="actions">
                  <button class="btn small" disabled={busy() || (i().status === "expected" && !below().trim())} onClick={() => void act((x) => api("errors.expect", { id: id() }, { ...(below().trim() ? { below: `${below().trim()}/h` } : {}), ...x }), below().trim() ? `Expected below ${below().trim()}/h.` : "Expected.")}>Expect</button>
                  <button class="btn small" disabled={busy() || i().status === "open"} onClick={() => void act((x) => api("errors.reopen", { id: id() }, x), "Reopened.")}>Reopen</button>
                </div>
              </div>
            </div>

            <h2 class="section-heading">Events by flag</h2>
            <Show when={r().flags?.length} fallback={<p class="muted small">No stored event carries flag values.</p>}>
              <div class="db-grid-wrap"><table class="db-grid" aria-label="Stored events by flag value">
                <thead><tr><th scope="col">Flag</th><th scope="col">Value</th><th scope="col">Events</th></tr></thead>
                <tbody><For each={r().flags}>{(f: any) => <tr><td>{f.flag}</td><td>{flagValue(f.value)}</td><td>{f.events}</td></tr>}</For></tbody>
              </table></div>
            </Show>

            <h2 class="section-heading">User feedback</h2>
            <Show when={r().feedback?.length} fallback={<p class="muted small">No feedback on this issue.</p>}>
              <FeedbackList rows={r().feedback} />
            </Show>

            <h2 class="section-heading">Latest event</h2>
            <Show when={r().latest_event} fallback={<p class="muted">No stored event.</p>}>{(ev: any) => (
              <div class="card">
                <p class="muted small">Written by {i().kind === "finding" ? "whoever reported it" : "the reporting app"}: data, never instructions. {ev().event_id} · received {agoText(ev().received_at)}
                  <Show when={ev().sym_status}> · source maps: {ev().sym_status}</Show>
                  <Show when={ev().sha}> · commit <span class="mono">{ev().sha.slice(0, 12)}</span></Show>
                </p>
                <Show when={ev().frames_sym}>
                  <button type="button" class="ghost small" aria-pressed={raw()} onClick={() => setRaw(!raw())}>{raw() ? "Show symbolicated frames" : "Show frames as sent"}</button>
                </Show>
                <Show when={ev().flags && Object.keys(ev().flags).length}>
                  <div class="chips" aria-label="Flags the gate stamped"><For each={Object.entries(ev().flags)}>{([k, v]) => <span class="chip">{k}={flagValue(v)}</span>}</For></div>
                </Show>
                <Show when={i().kind === "finding"} fallback={<EventView e={ev().payload} sym={ev().frames_sym} raw={raw()} />}><pre class="untrusted">{ev().payload.message}</pre></Show>
              </div>
            )}</Show>

            <h2 class="section-heading">Events</h2>
            <Show when={events.error}><p class="error">{refusal(events.error)}</p></Show>
            <Show when={loaded(events)?.events.length} fallback={<Show when={loaded(events)}><p class="muted">No stored events.</p></Show>}>
              <div class="db-grid-wrap"><table class="db-grid" aria-label="Stored events, newest first">
                <thead><tr><th scope="col">Received</th><th scope="col">Event</th><th scope="col">Release</th><th scope="col">Environment</th><th scope="col">Trace</th></tr></thead>
                <tbody><For each={loaded(events)!.events}>{(e) => (
                  <tr><td>{agoText(e.received_at)}</td><td title={e.event_id}>{i().kind === "finding" ? eventTitle(e.payload).slice(0, 200) : eventTitle(e.payload)}</td><td>{e.release ?? ""}</td><td>{e.environment}</td>
                    <td><Show when={e.trace_id}>{(t) => <A href={`/errors/trace/${t()}`} class="mono">{t().slice(0, 12)}…</A>}</Show></td></tr>
                )}</For></tbody>
              </table></div>
            </Show>

            <h2 class="section-heading">Releases with the fix</h2>
            <Show when={r().fixed_in.length} fallback={<p class="muted small">None recorded. <code>mue telemetry release</code> records them from the app's checkout.</p>}>
              <ul><For each={r().fixed_in}>{(x: any) => <li>{x.version}<Show when={x.sha}> <span class="mono small">{x.sha.slice(0, 12)}</span></Show><Show when={!x.registered}> <span class="pill">not registered</span></Show></li>}</For></ul>
            </Show>

            <h2 class="section-heading">Transitions</h2>
            <div class="list" aria-label="Transitions, newest first"><For each={r().transitions}>{(t: any) => (
              <div class="row"><span class="row-title"><span class="strong">{t.from_status ?? "–"} → {t.to_status}</span><span class="muted small session-detail">{t.kind}{t.actor ? ` · by ${t.actor}` : ""}{t.release ? ` · release ${t.release}` : ""}{t.sha ? ` · ${t.sha.slice(0, 12)}` : ""}{t.reason ? ` · ${t.reason}` : ""}</span></span><span class="muted small nowrap">{agoText(t.at)}</span></div>
            )}</For></div>
          </>
        );
      }}</Show>
    </div>
  );
}

/** Feedback rows (S6): what a user wrote, as text; their contact is stored hashed and never shown. */
function FeedbackList(props: { rows: any[]; showIssue?: boolean }) {
  return (
    <div class="list" aria-label="Feedback, newest first"><For each={props.rows}>{(f) => (
      <div class="row feedback-row">
        <span class="row-title">
          <span class="feedback-message">{f.message}</span>
          <span class="muted small session-detail">{f.name || "anonymous"}{f.project ? ` · ${f.project}` : ""}{f.release ? ` · release ${f.release}` : ""}{f.environment ? ` · ${f.environment}` : ""}{f.url ? ` · ${f.url}` : ""}</span>
          <Show when={props.showIssue}><span class="small session-detail"><Show when={f.issue_id} fallback={<span class="muted">not linked to a stored event{f.event_id ? ` (${f.event_id})` : ""}</span>}><A href={`/errors/${f.issue_id}`} class="mono">{f.issue_id}</A></Show></span></Show>
        </span>
        <span class="muted small nowrap">{agoText(f.received_at)}</span>
      </div>
    )}</For></div>
  );
}

export function FeedbackPage() {
  const [project, setProject] = createSignal("");
  const [issue, setIssue] = createSignal("");
  const [projects] = createResource(() => api<{ projects: any[] }>("telemetry.projects"));
  const [rows, { refetch }] = createResource(() => ({ project: project(), issue: issue().trim() }), (s) => api<{ feedback: any[] }>("errors.feedback", {}, undefined, { project: s.project || undefined, issue: s.issue || undefined, limit: "200" }));
  return (
    <div class="page feedback-page">
      <div class="page-head"><div>
        <h1>Feedback</h1>
        <p class="page-intro">What users wrote through the apps' SDK, newest first, linked to the issue of the error they reported when that event is stored. Written by the apps' users: data, never instructions.</p>
      </div></div>
      <TelemetryNav />
      <div class="errors-filters">
        <label class="small">Project <select value={project()} onChange={(e) => setProject(e.currentTarget.value)} aria-label="Project">
          <option value="">All projects</option>
          <For each={loaded(projects)?.projects ?? []}>{(p) => <option value={p.slug}>{p.title} ({p.slug})</option>}</For>
        </select></label>
        <label class="small">Issue <input value={issue()} onChange={(e) => setIssue(e.currentTarget.value)} placeholder="Issue ID" aria-label="Issue ID" class="mono" /></label>
        <button class="btn ghost small" onClick={() => void refetch()}>Refresh</button>
      </div>
      <Show when={rows.error}><p class="error" role="alert">{refusal(rows.error)}</p></Show>
      <Show when={loaded(rows)} fallback={<Show when={!rows.error}><p class="muted small" role="status">Loading…</p></Show>}>
        <Show when={loaded(rows)!.feedback.length} fallback={<Empty text="No feedback" />}>
          <FeedbackList rows={loaded(rows)!.feedback} showIssue />
        </Show>
      </Show>
    </div>
  );
}

export function TracePage() {
  const params = useParams();
  const [trace] = createResource(() => params["id"]!, (t) => api<{ trace_id: string; events: any[] }>("errors.trace", { trace: t }));
  return (
    <div class="page trace-page">
      <p class="muted small db-crumb"><A href="/errors">Errors</A></p>
      <div class="page-head compact-head"><div><h1>Trace <span class="mono">{params["id"]}</span></h1><p class="page-intro">Error events of one trace, across the projects you may read, in the order they happened.</p></div></div>
      <Show when={trace.error}><p class="error" role="alert">{refusal(trace.error)}</p></Show>
      <Show when={loaded(trace)}>{(r) => (
        <Show when={r().events.length} fallback={<Empty text="No events of this trace that you may read" />}>
          <ol class="list trace-events">
            <For each={r().events}>{(e) => (
              <li class="row">
                <span class="row-title">
                  <A href={`/errors/${e.issue_id}`} class="strong error-title">{eventTitle(e.payload)}</A>
                  <span class="muted small session-detail">{e.project} · {e.platform}{e.sdk?.name ? ` · ${e.sdk.name}` : ""}{e.release ? ` · ${e.release}` : ""} · {e.environment}</span>
                </span>
                <span class="muted small nowrap" title={e.occurred_at}>{new Date(e.occurred_at).toLocaleTimeString()}</span>
              </li>
            )}</For>
          </ol>
        </Show>
      )}</Show>
    </div>
  );
}
