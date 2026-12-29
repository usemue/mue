// A run's transcript (ADR 0006), rendered as `mue transcript` renders it: a maximum one from T3's
// items (long tool output clipped until "Show full output"), a normal one as stored.
import { A, useParams } from "@solidjs/router";
import { createResource, createSignal, For, Show } from "solid-js";
import { api } from "../api.ts";
import { loaded } from "../resource.ts";
import { missingTranscript, renderTranscript, transcriptNotes } from "../../domain/transcript.ts";

export function TranscriptPage() {
  const params = useParams();
  const [full, setFull] = createSignal(false);
  const [r] = createResource(() => params["claim"], (id) => api("claims.transcript", { id }));
  const text = () => {
    const d = loaded(r);
    if (!d) return "";
    if (d.items) return renderTranscript(d.items, { full: full() });
    return d.transcript ?? "";
  };
  return (
    <div class="page">
      <h1>Run transcript</h1>
      <Show when={r.error}><p class="muted">This transcript isn’t available to you.</p></Show>
      <Show when={loaded(r)}>{(d) => (
        <>
          <p class="page-intro">
            <A href={`/t/${d().thread_id}`}>Back to the thread</A> · level {d().level}{d().bytes ? ` · ${Math.round(d().bytes / 1024)} KB` : ""}{d().model ? ` · ${d().model}` : ""}
          </p>
          <For each={transcriptNotes(d())}>{(n) => <p class="muted small">{n}</p>}</For>
          <Show when={d().items}><label class="small"><input type="checkbox" checked={full()} onChange={(e) => setFull(e.currentTarget.checked)} /> Show full output</label></Show>
          <h2 class="section-heading">Summary</h2>
          <pre>{d().summary}</pre>
          <Show when={text()} fallback={<p class="muted small">{missingTranscript(d())}</p>}>
            <h2 class="section-heading">Transcript</h2>
            <pre>{text()}</pre>
          </Show>
        </>
      )}</Show>
    </div>
  );
}
