// Analytics (plan telemetry-p2 step 8, web parity with `mue analytics`): a telemetry project's preset queries: events
// by volume, daily active actors with the week's, an event's count over time and adoption by release, a 2–5 step funnel,
// and the raw events. Event and release names and properties are the reporting app's: rendered as text only. Bars are plain CSS widths, no chart library.
import { A } from "@solidjs/router";
import { createMemo, createResource, createSignal, For, Index, Show } from "solid-js";
import { api } from "../api.ts";
import { mergeColumns } from "../columns.ts";
import { loaded } from "../resource.ts";
import { Empty } from "./common.tsx";
import { ProjectSelect, refusal, TelemetryNav, useTelemetryProject } from "./errors.tsx";

const DAYS = ["1", "7", "30", "90"] as const;
const pct = (x: number) => `${Math.round(x * 1000) / 10} %`;
/** A bar's width as a share of the largest, at least a sliver when there is anything. */
const width = (n: number, max: number) => `${max > 0 ? Math.max(n > 0 ? 1 : 0, (n / max) * 100) : 0}%`;

function Bar(props: { n: number; max: number }) {
  return <span class="tel-bar" aria-hidden="true"><span style={{ width: width(props.n, props.max) }} /></span>;
}

/** One value of an event's series; `value` is null for the events without one and for `other`, the values past the largest ten. */
interface Series { value: string | null; other?: boolean; events: number; points: { at: string; events: number }[] }
const seriesName = (s: Series) => (s.other ? "(other)" : s.value ?? "(none)");
const RAW_FILTERS = [["event", "Event"], ["release", "Release"], ["environment", "Environment"], ["session", "Session"], ["trace", "Trace ID"], ["actor", "Actor (hash)"]] as const;

/** A point's time, UTC as the server cuts it: the day, or the day and time. */
export const pointTime = (at: string, interval: string) => (interval === "day" ? at.slice(0, 10) : at.slice(0, 16).replace("T", " "));

/** Past this many columns the gaps between them would take most of a card's width: they are drawn without. */
const GAPS_UP_TO = 100;

/**
 * A series as columns under a shared `max`, each column's time and value (as `show` writes it) in its title; a long one
 * is merged, and a column of several points says the times it covers and that its value is their peak. `max` is read
 * once per column: pass a memo's value.
 */
export function Columns(props: { label: string; max: number; points: { time: string; n: number | null }[]; show?: (n: number | null) => string; low?: boolean }) {
  const columns = createMemo(() => mergeColumns(props.points));
  const value = (n: number | null) => (props.show ? props.show(n) : String(n));
  return (
    <div class="tel-columns" classList={{ low: props.low, dense: columns().length > GAPS_UP_TO }} role="img" aria-label={props.label}>
      <For each={columns()}>{(c) => <span title={c.from === c.to ? `${c.from}: ${value(c.n)}` : `${c.from} to ${c.to}, peak: ${value(c.n)}`} style={{ height: width(c.n ?? 0, props.max) }} />}</For>
    </div>
  );
}

export function AnalyticsPage() {
  const { projects, slug, setSlug } = useTelemetryProject();
  const [days, setDays] = createSignal<string>("30");
  const src = () => (slug() ? { project: slug(), days: days() } : null);
  const [events] = createResource(src, (s) => api<{ events: { event: string; events: number; releases: number }[] }>("analytics.events", {}, undefined, s));
  const [dau] = createResource(src, (s) => api<{ dau: { day: string; dau: number }[] }>("analytics.dau", {}, undefined, s));
  // WAU on its own (P4 C7): its distinct count is the slow read, and the day counts never wait for it.
  const [wau] = createResource(() => (slug() ? { project: slug() } : null), (s) => api<{ wau: number }>("analytics.wau", {}, undefined, s));
  const [event, setEvent] = createSignal("");
  const [adoption] = createResource(() => (slug() && event() ? { project: slug(), days: days(), event: event(), by: "release" } : null),
    (s) => api<{ releases: { release: string; events: number; share: number; actors: number }[] }>("analytics.adoption", {}, undefined, s));
  const [steps, setSteps] = createSignal<string[]>(["", ""]);
  const [funnelFor, setFunnelFor] = createSignal<string[] | null>(null);
  const [funnel] = createResource(() => (slug() && funnelFor() ? { project: slug(), days: String(Math.min(Number(days()), 90)), steps: funnelFor()!.join(",") } : null),
    (s) => api<{ steps: { event: string; actors: number; of_first: number }[] }>("analytics.funnel", {}, undefined, s));
  const [every, setEvery] = createSignal("day");
  // 90 days by the hour is past the 1,500 points a series may have: by the day then, whatever was picked.
  const hourly = () => days() !== "90";
  const interval = () => (hourly() ? every() : "day");
  const [split, setSplit] = createSignal("");
  const [prop, setProp] = createSignal("");
  const by = () => (split() === "prop" ? (prop() ? `prop:${prop()}` : "") : split());
  const [series] = createResource(() => (slug() && event() ? { project: slug(), days: days(), event: event(), interval: interval(), by: by() } : null),
    (s) => api<{ event: string; interval: string; by: string | null; series: Series[] }>("analytics.series", {}, undefined, s));
  const [filters, setFilters] = createSignal<Record<string, string>>({});
  const [raw, { refetch: refetchRaw }] = createResource(() => (slug() ? { project: slug(), since: `${days()}d`, ...filters() } : null),
    (s) => api<{ since: string; more: boolean; events: any[] }>("analytics.list", {}, undefined, s));
  const eventNames = () => loaded(events)?.events.map((e) => e.event) ?? [];
  const setStep = (i: number, v: string) => setSteps((cur) => cur.map((x, j) => (j === i ? v : x)));
  return (
    <div class="page analytics-page">
      <div class="page-head"><div>
        <h1>Analytics</h1>
        <p class="page-intro">What the apps' users do, from the events their SDK sends: by volume, daily active actors, an event over time and by release, funnels, and the raw events. Actors are counted by a hashed id; an anonymous and an identified id are two actors.</p>
      </div></div>
      <TelemetryNav />
      <div class="errors-filters">
        <ProjectSelect projects={() => loaded(projects)?.projects} slug={slug()} onChange={setSlug} />
        <label class="small">Last <select value={days()} onChange={(e) => setDays(e.currentTarget.value)} aria-label="Days">
          <For each={DAYS}>{(d) => <option value={d}>{d === "1" ? "day" : `${d} days`}</option>}</For>
        </select></label>
      </div>
      <Show when={projects.error}><p class="error" role="alert">{refusal(projects.error)}</p></Show>
      <Show when={loaded(projects) && !slug()}><Empty text="No telemetry project you may read" /></Show>

      <Show when={slug()}>
        <div class="tel-cards">
          <section class="card" aria-labelledby="an-events">
            <h2 id="an-events" class="ops-subhead">Events by volume</h2>
            <Show when={events.error}><p class="error">{refusal(events.error)}</p></Show>
            <Show when={loaded(events)}>{(r) => (
              <Show when={r().events.length} fallback={<p class="muted small">No events in this period.</p>}>
                <table class="tel-table" aria-label="Events by volume">
                  <thead><tr><th scope="col">Event</th><th scope="col">Events</th><th scope="col">Releases</th></tr></thead>
                  <tbody><For each={r().events}>{(e) => (
                    <tr>
                      <td><button class="link tel-name" title="Over time and by release" onClick={() => setEvent(e.event)}>{e.event}</button></td>
                      <td class="tel-num"><Bar n={e.events} max={r().events[0]!.events} /> {e.events}</td>
                      <td class="tel-num">{e.releases}</td>
                    </tr>
                  )}</For></tbody>
                </table>
              </Show>
            )}</Show>
          </section>

          <section class="card" aria-labelledby="an-dau">
            <h2 id="an-dau" class="ops-subhead">Daily active actors</h2>
            <Show when={dau.error}><p class="error">{refusal(dau.error)}</p></Show>
            <Show when={loaded(dau)}>{(r) => {
              const max = createMemo(() => Math.max(0, ...r().dau.map((d) => d.dau)));
              return (
                <>
                  <div class="meta-grid">
                    <div class="fact"><span class="fact-label">Latest day</span><span>{r().dau.at(-1) ? `${r().dau.at(-1)!.dau} (${r().dau.at(-1)!.day})` : "0"}</span></div>
                    <div class="fact"><span class="fact-label">Last 7 days (WAU)</span><span>{wau.error ? "—" : loaded(wau)?.wau ?? "…"}</span></div>
                  </div>
                  <Show when={r().dau.length} fallback={<p class="muted small">No active actors in this period.</p>}>
                    <Columns label={`Daily active actors, ${r().dau[0]!.day} to ${r().dau.at(-1)!.day}, at most ${max()}`} max={max()} points={r().dau.map((d) => ({ time: d.day, n: d.dau }))} />
                    <details class="small"><summary>As a table</summary>
                      <table class="tel-table"><thead><tr><th scope="col">Day</th><th scope="col">Actors</th></tr></thead>
                        <tbody><For each={[...r().dau].reverse()}>{(d) => <tr><td>{d.day}</td><td class="tel-num">{d.dau}</td></tr>}</For></tbody></table>
                    </details>
                  </Show>
                </>
              );
            }}</Show>
          </section>

          <section class="card" aria-labelledby="an-adoption">
            <h2 id="an-adoption" class="ops-subhead">Adoption by release</h2>
            <form class="inline-form" onSubmit={(e) => { e.preventDefault(); setEvent(new FormData(e.currentTarget).get("event")?.toString().trim() ?? ""); }}>
              <input name="event" value={event()} placeholder="Event name" aria-label="Event" list="an-event-names" maxLength={200} />
              <datalist id="an-event-names"><For each={eventNames()}>{(n) => <option value={n} />}</For></datalist>
              <button class="btn small" type="submit">Show</button>
            </form>
            <Show when={adoption.error}><p class="error">{refusal(adoption.error)}</p></Show>
            <Show when={event() && loaded(adoption)}>
                <Show when={loaded(adoption)!.releases.length} fallback={<p class="muted small">No “{event()}” events in this period.</p>}>
                  <table class="tel-table" aria-label={`Adoption of ${event()} by release`}>
                    <thead><tr><th scope="col">Release</th><th scope="col">Share</th><th scope="col">Events</th><th scope="col">Actors first seen</th></tr></thead>
                    <tbody><For each={loaded(adoption)!.releases}>{(x) => (
                      <tr><td>{x.release}</td><td class="tel-num"><Bar n={x.share} max={1} /> {pct(x.share)}</td><td class="tel-num">{x.events}</td><td class="tel-num">{x.actors}</td></tr>
                    )}</For></tbody>
                  </table>
                </Show>
            </Show>
            <Show when={!event()}><p class="muted small">Pick an event above, or type its name.</p></Show>
          </section>

          <section class="card" aria-labelledby="an-series">
            <h2 id="an-series" class="ops-subhead">Over time</h2>
            <div class="errors-filters">
              <label class="small">By the <select value={interval()} onChange={(e) => setEvery(e.currentTarget.value)} aria-label="Interval">
                <option value="day">day</option><option value="hour" disabled={!hourly()}>hour</option>
              </select></label>
              <label class="small">Split by <select value={split()} onChange={(e) => setSplit(e.currentTarget.value)} aria-label="Split by">
                <option value="">nothing</option><option value="release">release</option><option value="environment">environment</option><option value="prop">a property</option>
              </select></label>
              <Show when={split() === "prop"}><input value={prop()} onChange={(e) => setProp(e.currentTarget.value.trim())} placeholder="Property key" aria-label="Property key" maxLength={200} /></Show>
            </div>
            <Show when={series.error}><p class="error">{refusal(series.error)}</p></Show>
            <Show when={!event()}><p class="muted small">Pick an event above, or type its name under Adoption by release.</p></Show>
            <Show when={event() ? loaded(series) : undefined}>{(r) => {
              const max = createMemo(() => Math.max(0, ...r().series.flatMap((s) => s.points.map((p) => p.events))));
              return (
                <Show when={r().series.length} fallback={<p class="muted small">No “{r().event}” events in this period.</p>}>
                  <For each={r().series}>{(s) => (
                    <>
                      <p class="small"><span class="strong tel-name">{r().by ? seriesName(s) : r().event}</span> <span class="muted">{s.events} events</span></p>
                      <Columns low={r().series.length > 1} label={`${r().by ? seriesName(s) : r().event} by the ${r().interval}: ${s.events} events`} max={max()} points={s.points.map((p) => ({ time: pointTime(p.at, r().interval), n: p.events }))} />
                    </>
                  )}</For>
                  <details class="small"><summary>As a table</summary>
                    <div class="db-grid-wrap"><table class="tel-table" aria-label={`${r().event} over time`}>
                      <thead><tr><th scope="col">Time (UTC)</th><For each={r().series}>{(s) => <th scope="col">{r().by ? seriesName(s) : "Events"}</th>}</For></tr></thead>
                      <tbody><For each={r().series[0]!.points.map((p, i) => ({ at: p.at, n: r().series.map((s) => s.points[i]!.events) })).filter((x) => x.n.some((n) => n > 0)).reverse()}>{(x) => (
                        <tr><td class="nowrap">{pointTime(x.at, r().interval)}</td><For each={x.n}>{(n) => <td class="tel-num">{n}</td>}</For></tr>
                      )}</For></tbody>
                    </table></div>
                  </details>
                </Show>
              );
            }}</Show>
          </section>

          <section class="card" aria-labelledby="an-funnel">
            <h2 id="an-funnel" class="ops-subhead">Funnel</h2>
            <p class="muted small">Actors who did each step after the previous one, within the period (at most 90 days).</p>
            <form class="tel-funnel-form" onSubmit={(e) => { e.preventDefault(); setFunnelFor(steps().map((x) => x.trim()).filter(Boolean)); }}>
              <ol>
                <Index each={steps()}>{(step, i) => (
                  <li>
                    <input value={step()} onInput={(e) => setStep(i, e.currentTarget.value)} placeholder={`Step ${i + 1} event`} aria-label={`Step ${i + 1}`} list="an-event-names" maxLength={200} />
                    <Show when={steps().length > 2}><button type="button" class="btn ghost small" aria-label={`Remove step ${i + 1}`} onClick={() => setSteps((cur) => cur.filter((_, j) => j !== i))}>Remove</button></Show>
                  </li>
                )}</Index>
              </ol>
              <div class="actions">
                <Show when={steps().length < 5}><button type="button" class="btn ghost small" onClick={() => setSteps((cur) => [...cur, ""])}>Add a step</button></Show>
                <button class="btn small" type="submit" disabled={steps().filter((x) => x.trim()).length < 2}>Count</button>
              </div>
            </form>
            <Show when={funnel.error}><p class="error">{refusal(funnel.error)}</p></Show>
            <Show when={funnelFor() && loaded(funnel)}>
              <table class="tel-table" aria-label="Funnel steps">
                <thead><tr><th scope="col">Step</th><th scope="col">Actors</th><th scope="col">Of the first</th></tr></thead>
                <tbody><For each={loaded(funnel)!.steps}>{(x, i) => (
                  <tr><td>{i() + 1}. {x.event}</td><td class="tel-num">{x.actors}</td><td class="tel-num"><Bar n={x.of_first} max={1} /> {pct(x.of_first)}</td></tr>
                )}</For></tbody>
              </table>
            </Show>
          </section>
        </div>

        <h2 class="section-heading">Raw events</h2>
        <p class="muted small">Newest received first, 50 at most, within the period above.</p>
        <form aria-label="Filter raw events" onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          setFilters(Object.fromEntries(RAW_FILTERS.map(([k]) => [k, String(form.get(k) ?? "").trim()])));
        }}>
          <div class="flag-fields">
            <For each={RAW_FILTERS}>{([k, label]) => <label class="small">{label} <input name={k} value={filters()[k] ?? ""} maxLength={200} {...(k === "event" ? { list: "an-event-names" } : {})} /></label>}</For>
          </div>
          <div class="errors-filters"><button class="btn small" type="submit">Show</button><button class="btn ghost small" type="button" onClick={() => void refetchRaw()}>Refresh</button></div>
        </form>
        <Show when={raw.error}><p class="error">{refusal(raw.error)}</p></Show>
        <Show when={loaded(raw)}>{(r) => (
          <Show when={r().events.length} fallback={<p class="muted small">No event matches in this period.</p>}>
            <div class="db-grid-wrap"><table class="tel-table" aria-label="Raw events">
              <thead><tr><th scope="col">Received (UTC)</th><th scope="col">Event</th><th scope="col">Release</th><th scope="col">Environment</th><th scope="col">Session</th><th scope="col">Actor</th><th scope="col">Trace</th></tr></thead>
              <tbody><For each={r().events}>{(e) => (
                <tr>
                  <td class="nowrap">{e.received_at.slice(0, 19).replace("T", " ")}</td>
                  <td><details><summary class="tel-name">{e.event}</summary><pre class="untrusted">{JSON.stringify({ uuid: e.uuid, occurred_at: e.occurred_at, props: e.props, flags: e.flags }, null, 2)}</pre></details></td>
                  <td>{e.release ?? "–"}</td><td>{e.environment ?? "–"}</td><td class="mono">{e.session_id ?? "–"}</td>
                  <td class="mono"><Show when={e.actor} fallback="–"><button class="link nowrap" title={`${e.actor}: only this actor's events`} onClick={() => setFilters({ ...filters(), actor: e.actor })}>{e.actor.slice(0, 12)}…</button></Show></td>
                  <td class="mono"><Show when={e.trace_id} fallback="–"><A href={`/errors/trace/${e.trace_id}`}>{e.trace_id}</A></Show></td>
                </tr>
              )}</For></tbody>
            </table></div>
            <Show when={r().more}><p class="muted small">Older events match too: narrow the filters to reach them.</p></Show>
          </Show>
        )}</Show>
      </Show>
    </div>
  );
}
