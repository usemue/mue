// Metrics (plan telemetry-p2 step 8, web parity with `mue metrics`): a telemetry project's routes by release (count,
// error rate, p50/p95/p99 from merged histograms), its vitals and pools, any one of them over time, and Mue's own database statements from
// pg_stat_statements. Route names, releases and statement text are the reporting side's: rendered as text only.
import { createMemo, createResource, createSignal, For, Show } from "solid-js";
import { agoText, api } from "../api.ts";
import { loaded } from "../resource.ts";
import { Columns, pointTime } from "./analytics.tsx";
import { Empty } from "./common.tsx";
import { ProjectSelect, refusal, TelemetryNav, useTelemetryProject } from "./errors.tsx";

const WINDOWS = [["15", "15 minutes"], ["60", "hour"], ["360", "6 hours"], ["1440", "day"], ["10080", "7 days"]] as const;
const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

export function MetricsPage() {
  const { projects, slug, setSlug } = useTelemetryProject();
  const [minutes, setMinutes] = createSignal("60");
  const src = () => (slug() ? { project: slug(), minutes: minutes() } : null);
  const [routes] = createResource(src, (s) => api<{ routes: any[] }>("metrics.routes", {}, undefined, s));
  const [vitals] = createResource(src, (s) => api<{ vitals: any[]; pools: any[] }>("metrics.vitals", {}, undefined, s));
  const [db] = createResource(() => ({ minutes: minutes() }), (s) => api<{ available: boolean; statements: any[] }>("metrics.db", {}, undefined, s));
  // One of them over time: picked from a table, or typed (a table shows the busiest routes only).
  const [kind, setKind] = createSignal<string>("route");
  const [name, setName] = createSignal("");
  const [series] = createResource(() => (slug() && name() ? { project: slug(), minutes: minutes(), interval: Number(minutes()) > 1440 ? "hour" : "minute", [kind()]: name() } : null),
    (s) => api<{ kind: string; name: string; interval: string; points: any[] }>("metrics.series", {}, undefined, s));
  let over: HTMLHeadingElement | undefined;
  const pick = (k: string, n: string) => { setKind(k); setName(n); over?.scrollIntoView({ block: "start" }); };
  const Name = (props: { kind: string; name: string }) => <button class="link tel-name" title="Over time" onClick={() => pick(props.kind, props.name)}>{props.name}</button>;
  return (
    <div class="page metrics-page">
      <div class="page-head"><div>
        <h1>Metrics</h1>
        <p class="page-intro">Requests by route and release, vitals and connection pools, per minute, from Mue itself and from the apps' backends (the SDK's metrics helper). A regression opens a metric alert under Errors.</p>
      </div></div>
      <TelemetryNav />
      <div class="errors-filters">
        <ProjectSelect projects={() => loaded(projects)?.projects} slug={slug()} onChange={setSlug} />
        <label class="small">Last <select value={minutes()} onChange={(e) => setMinutes(e.currentTarget.value)} aria-label="Window">
          <For each={WINDOWS}>{([v, label]) => <option value={v}>{label}</option>}</For>
        </select></label>
      </div>
      <Show when={projects.error}><p class="error" role="alert">{refusal(projects.error)}</p></Show>
      <Show when={loaded(projects) && !slug()}><Empty text="No telemetry project you may read" /></Show>

      <Show when={slug()}>
        <h2 class="section-heading">Routes by release</h2>
        <Show when={routes.error}><p class="error">{refusal(routes.error)}</p></Show>
        <Show when={loaded(routes)}>{(r) => (
          <Show when={r().routes.length} fallback={<p class="muted small">No requests in this window.</p>}>
            <div class="db-grid-wrap"><table class="db-grid" aria-label="Routes by release">
              <thead><tr><th scope="col">Route</th><th scope="col">Release</th><th scope="col">Flag</th><th scope="col">Requests</th><th scope="col">Errors</th><th scope="col">p50 ms</th><th scope="col">p95 ms</th><th scope="col">p99 ms</th></tr></thead>
              <tbody><For each={r().routes}>{(x) => (
                <tr><td><Name kind="route" name={x.route} /></td><td>{x.release || "–"}</td><td>{x.flag || "–"}</td><td>{x.count}</td>
                  <td classList={{ "tel-bad": x.error_rate > 0.01 }}>{num(x.error_rate * 100)} %</td><td>{num(x.p50_ms)}</td><td>{num(x.p95_ms)}</td><td>{num(x.p99_ms)}</td></tr>
              )}</For></tbody>
            </table></div>
          </Show>
        )}</Show>

        <h2 class="section-heading">Vitals</h2>
        <Show when={vitals.error}><p class="error">{refusal(vitals.error)}</p></Show>
        <Show when={loaded(vitals)}>{(r) => (
          <>
            <Show when={r().vitals.length} fallback={<p class="muted small">No vitals in this window.</p>}>
              <div class="db-grid-wrap"><table class="db-grid" aria-label="Vitals">
                <thead><tr><th scope="col">Vital</th><th scope="col">Latest</th><th scope="col">Max in the window</th><th scope="col">At</th></tr></thead>
                <tbody><For each={r().vitals}>{(v) => <tr><td><Name kind="vital" name={v.name} /></td><td>{num(v.latest)}</td><td>{num(v.max)}</td><td>{agoText(v.at)}</td></tr>}</For></tbody>
              </table></div>
            </Show>
            <h3 class="ops-subhead">Pools</h3>
            <Show when={r().pools.length} fallback={<p class="muted small">No pool counts in this window.</p>}>
              <div class="db-grid-wrap"><table class="db-grid" aria-label="Pools">
                <thead><tr><th scope="col">Pool</th><th scope="col">Latest</th><th scope="col">Max in the window</th><th scope="col">At</th></tr></thead>
                <tbody><For each={r().pools}>{(v) => <tr><td><Name kind="pool" name={v.name} /></td><td>{num(v.latest)}</td><td>{num(v.max)}</td><td>{agoText(v.at)}</td></tr>}</For></tbody>
              </table></div>
            </Show>
          </>
        )}</Show>

        <h2 class="section-heading" ref={over}>Over time</h2>
        <form class="errors-filters" aria-label="A metric over time" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget); setKind(String(f.get("kind"))); setName(String(f.get("name") ?? "").trim()); }}>
          <label class="small">Kind <select name="kind" value={kind()}><option value="route">Route</option><option value="vital">Vital</option><option value="pool">Pool</option></select></label>
          <label class="small">Name <input name="name" value={name()} placeholder="GET /v1/things" maxLength={400} /></label>
          <button class="btn small" type="submit">Show</button>
        </form>
        <Show when={!name()}><p class="muted small">Pick a route, vital or pool above, or type its name.</p></Show>
        <Show when={series.error}><p class="error">{refusal(series.error)}</p></Show>
        <Show when={name() ? loaded(series) : undefined}>{(r) => {
          const isRoute = () => r().kind === "route";
          const some = () => r().points.filter((p) => p.count || typeof p.mean === "number");
          const strips = () => (isRoute() ? [["Requests", "count"], ["Error rate", "error_rate"], ["p95 ms", "p95_ms"]] as const : [["Mean", "mean"], ["Max", "max"]] as const);
          const show = (key: string, v: number | null) => (v === null ? "nothing reported" : key === "error_rate" ? `${num(v * 100)} %` : num(v));
          return (
            <Show when={some().length} fallback={<p class="muted small">Nothing reported for {r().name} in this window.</p>}>
              <div class="tel-cards"><For each={strips()}>{([label, key]) => {
                const max = createMemo(() => Math.max(0, ...r().points.map((p) => p[key] ?? 0)));
                return (
                  <section class="card">
                    <h3 class="ops-subhead">{label}</h3>
                    <p class="muted small">At most {show(key, max())} in one {r().interval}</p>
                    <Columns label={`${label} of ${r().name} by the ${r().interval}, at most ${show(key, max())}`} max={max()} points={r().points.map((p) => ({ time: pointTime(p.at, r().interval), n: p[key] }))} show={(n) => show(key, n)} />
                  </section>
                );
              }}</For></div>
              <details class="small"><summary>As a table</summary>
                <div class="db-grid-wrap"><table class="db-grid" aria-label={`${r().name} over time`}>
                  <thead><tr><th scope="col">Time (UTC)</th><For each={isRoute() ? ["Requests", "Errors", "p50 ms", "p95 ms", "p99 ms"] : ["Mean", "Max"]}>{(h) => <th scope="col">{h}</th>}</For></tr></thead>
                  <tbody><For each={[...some()].reverse()}>{(p) => (
                    <tr><td>{pointTime(p.at, r().interval)}</td><For each={isRoute() ? [num(p.count), show("error_rate", p.error_rate), num(p.p50_ms), num(p.p95_ms), num(p.p99_ms)] : [num(p.mean), num(p.max)]}>{(x) => <td>{x}</td>}</For></tr>
                  )}</For></tbody>
                </table></div>
              </details>
            </Show>
          );
        }}</Show>
      </Show>

      <h2 class="section-heading">Mue's database statements</h2>
      <p class="muted small">Mue's own statements by execution time, from pg_stat_statements; for those who may read the mue project.</p>
      <Show when={db.error}><p class="muted small">{refusal(db.error)}</p></Show>
      <Show when={loaded(db)}>{(r) => (
        <Show when={r().available} fallback={<p class="muted small" role="status">Unavailable: pg_stat_statements is not loaded in Mue's database.</p>}>
          <Show when={r().statements.length} fallback={<p class="muted small">No statements in this window.</p>}>
            <div class="db-grid-wrap"><table class="db-grid" aria-label="Statements by total time">
              <thead><tr><th scope="col">Statement</th><th scope="col">Calls</th><th scope="col">Total ms</th><th scope="col">Mean ms</th></tr></thead>
              <tbody><For each={r().statements}>{(x) => <tr><td title={x.query ?? x.queryid}>{x.query ?? `query ${x.queryid}`}</td><td>{x.calls}</td><td>{num(x.ms)}</td><td>{num(x.mean_ms)}</td></tr>}</For></tbody>
            </table></div>
          </Show>
        </Show>
      )}</Show>
    </div>
  );
}
