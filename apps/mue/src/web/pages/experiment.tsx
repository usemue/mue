// An experiment router's report (ADR 0008), the same data as `mue experiment <channel>`: the arms compared on each
// metric, the sample-ratio check, and each arm's lineages linking to their threads and run transcripts.
import { A, useParams } from "@solidjs/router";
import { createResource, createSignal, For, Show } from "solid-js";
import { api, changes, problemText } from "../api.ts";
import { loaded } from "../resource.ts";

const dur = (s: number) => (s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${(s / 86400).toFixed(1)}d`);
const num = (unit: string, v: number) => (unit === "s" ? dur(v) : Number.isInteger(v) ? String(v) : v.toFixed(1));
const OUTCOME: Record<string, string> = { out: "Reached out", open: "Open", escaped: "Escaped", failed: "Failed", cancelled: "Cancelled", ended: "Ended" };

/**
 * Pin a thread's lineage to an arm before it enters (`mue experiment pin`, experiments.pin), for a channel admin of the
 * router or an operator (`can.pin`). Only a lineage with no arm here yet can be pinned; the server says so otherwise.
 */
function PinForm(props: { router: string; arms: string[]; onPinned: () => void }) {
  const [thread, setThread] = createSignal("");
  const [arm, setArm] = createSignal(props.arms[0] ?? "");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const [done, setDone] = createSignal("");
  const submit = async (e: Event) => {
    e.preventDefault();
    if (saving() || !thread().trim() || !arm()) return;
    setSaving(true);
    setError("");
    setDone("");
    try {
      const r = await api<{ arm: string; lineage: string }>("experiments.pin", {}, { thread: thread().trim(), arm: arm(), experiment: props.router });
      setDone(`Pinned to arm ${r.arm}: it takes that arm when it enters.`);
      setThread("");
      props.onPinned();
    } catch (err) {
      setError(problemText(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form class="card pin-panel" aria-label="Pin a thread to an arm" onSubmit={submit}>
      <p class="muted small flush-top">Force a thread's lineage onto an arm before it enters this experiment. Pinned lineages are listed but not compared.</p>
      <div class="run-panel">
        <label>Thread ID<input required readOnly={saving()} placeholder="th_…" value={thread()} onInput={(e) => setThread(e.currentTarget.value)} /></label>
        <label>Arm<select disabled={saving()} value={arm()} onChange={(e) => setArm(e.currentTarget.value)}><For each={props.arms}>{(a) => <option value={a} selected={arm() === a}>{a}</option>}</For></select></label>
        <div class="options"><button class="btn primary small" disabled={saving() || !thread().trim()}>{saving() ? "Pinning…" : "Pin"}</button></div>
      </div>
      <Show when={error()}><div class="error" role="alert">{error()}</div></Show>
      <Show when={done()}><p class="ok" role="status">{done()}</p></Show>
    </form>
  );
}

export function ExperimentPage() {
  const params = useParams();
  const [r, { refetch }] = createResource(() => ({ path: params["path"], n: changes().n }), ({ path }) => api("experiments.get", { id: path ?? "" }));
  return (
    <div class="page">
      <Show when={r.error}><h1>Experiment</h1><p class="muted">This experiment isn’t available to you, or the channel is not an experiment.</p></Show>
      <Show when={loaded(r)}>{(d) => {
        const control = () => d().arms[0];
        const cmp = (arm: string, metric: string) => d().comparisons.find((c: any) => c.arm === arm && c.metric === metric);
        return (
          <>
            <div class="page-head"><div>
              <h1>{d().channel.title}</h1>
              <p class="page-intro">
                Experiment <A href={`/c/${d().channel.path}`}>#{d().channel.path}</A> · {d().status}{d().winner ? `, winner ${d().winner}` : ""}{d().salt ? ` · salt ${d().salt}` : ""}
                {" "}· out → <A href={`/c/${d().to.path}`}>#{d().to.path}</A>
              </p>
            </div></div>

            <Show when={d().srm.warn}>
              <p class="xp-warn" role="alert">
                Sample-ratio mismatch: the split ({d().arms.map((a: any) => `${a.id} ${d().srm.observed[a.id]}`).join(", ")}) is far from the weights
                (expected {d().arms.map((a: any) => `${a.id} ${d().srm.expected[a.id].toFixed(1)}`).join(", ")}; chi-square p = {d().srm.p.toFixed(4)}).
                Check the assignment before reading the results.
              </p>
            </Show>
            <Show when={!d().enough}>
              <p class="muted small">Too few lineages to name a difference: {d().min_n} per arm are needed. The table shows distributions only.</p>
            </Show>
            <p class="muted small">
              Compared: lineages the hash assigned, summed over their segments (router entry to out). Lead time compares only lineages whose every segment
              is closed for you; open ones count with their time so far elsewhere. An arm is named lower on a metric only when each arm has {d().min_n}{" "}
              samples of that metric (lead time has fewer: closed lineages only). Pinned, paused and concluded lineages are listed but not compared. A
              change of weights or salt affects new lineages only. Tokens are not recorded yet: agent run time stands in.
            </p>

            <h2 class="section-heading">Arms</h2>
            <div class="xp-scroll"><table class="xp-table">
              <thead><tr><th>Arm</th><th>Entry</th><th>Weight</th><th>Compared</th><th>All</th><For each={Object.keys(OUTCOME)}>{(k) => <th>{OUTCOME[k]}</th>}</For></tr></thead>
              <tbody><For each={d().arms}>{(a: any) => (
                <tr><td>{a.id}</td><td><A href={`/c/${a.channel.path}`}>#{a.channel.path}</A></td><td>{a.weight}</td><td>{a.n}</td><td>{a.n_all}</td>
                  <For each={Object.keys(OUTCOME)}>{(k) => <td>{a.outcomes[k]}</td>}</For></tr>
              )}</For></tbody>
            </table></div>

            <Show when={d().can?.pin}>
              <h2 class="section-heading">Pin a thread</h2>
              <PinForm router={d().channel.path} arms={d().arms.map((a: any) => a.id)} onPinned={() => void refetch()} />
            </Show>

            <h2 class="section-heading">Comparison</h2>
            <div class="xp-scroll"><table class="xp-table">
              <thead><tr><th>Metric <span class="muted small">median / p90 / mean</span></th><For each={d().arms}>{(a: any) => <th>{a.id}</th>}</For>
                <For each={d().arms.slice(1)}>{(a: any) => <th>p ({a.id} vs {control().id})</th>}</For></tr></thead>
              <tbody>
                <For each={d().metrics}>{(m: any) => (
                  <tr><td>{m.label}</td>
                    <For each={d().arms}>{(a: any) => { const s = a.stats[m.key]; return <td>{s ? `${num(m.unit, s.median)} / ${num(m.unit, s.p90)} / ${num(m.unit, s.mean)}` : "–"}</td>; }}</For>
                    <For each={d().arms.slice(1)}>{(a: any) => { const c = cmp(a.id, m.key); return <td>{c?.p == null ? "–" : c.p.toFixed(3)}{c?.lower ? <strong> · {c.lower} lower</strong> : ""}</td>; }}</For>
                  </tr>
                )}</For>
                <tr><td>Tokens</td><For each={d().arms}>{() => <td class="muted">n/a</td>}</For><For each={d().arms.slice(1)}>{() => <td />}</For></tr>
              </tbody>
            </table></div>

            <For each={d().arms}>{(a: any) => {
              const mine = () => d().lineages.filter((l: any) => l.arm === a.id);
              return (
                <>
                  <h2 class="section-heading">Arm {a.id} · {mine().length} lineages</h2>
                  <Show when={mine().length} fallback={<p class="muted small">None yet.</p>}>
                    <div class="xp-scroll"><table class="xp-table">
                      <thead><tr><th>Lineage</th><th>Outcome</th><th>Segments</th><th>Lead time</th><th>Threads</th><th>Run time</th><th>Questions</th><th>Assigned</th><th>Runs</th></tr></thead>
                      <tbody><For each={mine()}>{(l: any) => (
                        <tr>
                          <td><Show when={l.entered_thread} fallback={l.title}><A href={`/t/${l.entered_thread}`}>{l.title}</A></Show></td>
                          <td>{OUTCOME[l.outcome] ?? l.outcome}</td><td>{l.segments.length}</td><td>{dur(l.stats.lead_s)}</td><td>{l.stats.threads}</td><td>{dur(l.stats.run_s)}</td><td>{l.stats.questions}</td><td>{l.via}</td>
                          <td><For each={l.segments.flatMap((s: any) => s.runs)}>{(x: any, i) => <>{i() ? ", " : ""}<Show when={x.transcript} fallback={<A href={`/t/${x.thread}`}>{x.channel}</A>}><A href={`/runs/${x.claim}/transcript`}>{x.channel}{x.duration_s ? ` ${dur(x.duration_s)}` : ""}</A></Show></>}</For></td>
                        </tr>
                      )}</For></tbody>
                    </table></div>
                  </Show>
                </>
              );
            }}</For>
          </>
        );
      }}</Show>
    </div>
  );
}
