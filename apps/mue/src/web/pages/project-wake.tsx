// A project lead's timer (`mue lead-wake`, projects.wake): wake the lead later in the same conversation, with a note.
// One timer per project; setting one replaces it. Shown to whoever may post in the lead thread's channel (`can.wake`).
import { createSignal, Show } from "solid-js";
import { api, problemText } from "../api.ts";

const when = (at: string) => new Date(at).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

export function WakePanel(props: { slug: string; lead: string | null; wake: { at: string; note: string | null } | null; onDone: (message: string) => void; onClose: () => void }) {
  const [mode, setMode] = createSignal<"in" | "at">("in");
  const [inText, setIn] = createSignal("2h");
  const [atText, setAt] = createSignal("");
  const [note, setNote] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal("");
  const send = async (body: Record<string, unknown>, message: (r: any) => string) => {
    if (saving()) return;
    setSaving(true);
    setError("");
    try {
      props.onDone(message(await api("projects.wake", { slug: props.slug }, body)));
    } catch (e) {
      setError(problemText(e));
    } finally {
      setSaving(false);
    }
  };
  const submit = (e: Event) => {
    e.preventDefault();
    // A local date and time from the picker, sent as an instant: the server reads ISO 8601.
    const at = mode() === "at" && atText() ? new Date(atText()) : null;
    if (mode() === "at" && (!at || Number.isNaN(at.getTime()))) return setError("Choose a date and time.");
    void send({ ...(mode() === "in" ? { in: inText().trim() } : { at: at!.toISOString() }), note: note().trim() || undefined }, (r) => `The lead wakes ${when(r.wake_at)}.`);
  };
  const who = () => (props.lead ? `@${props.lead}` : "the lead");
  return (
    <form id="project-wake" class="card wake-panel" aria-label="Lead wake timer" onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape" && !saving()) { e.preventDefault(); props.onClose(); } }}>
      <Show when={props.wake} fallback={<p class="muted small">No timer: {who()} wakes when someone posts or the work moves.</p>}>
        {(w) => <p class="small wake-current"><span class="strong">Wakes {when(w().at)}</span>{w().note ? <> · <span class="muted">{w().note}</span></> : null}</p>}
      </Show>
      <fieldset class="wake-when" disabled={saving()}>
        <legend class="muted small">{props.wake ? "Move the timer" : `Wake ${who()} later`}</legend>
        <label class="check"><input type="radio" name="wake-mode" checked={mode() === "in"} onChange={() => setMode("in")} />In</label>
        <label class="check"><input type="radio" name="wake-mode" checked={mode() === "at"} onChange={() => setMode("at")} />At</label>
        <Show when={mode() === "in"} fallback={<label>Time<input type="datetime-local" required value={atText()} onInput={(e) => setAt(e.currentTarget.value)} /></label>}>
          <label>Duration <span class="muted small">1m to 7d, e.g. 30m, 2h, 1d</span><input required value={inText()} onInput={(e) => setIn(e.currentTarget.value)} /></label>
        </Show>
        <label>Note <span class="muted small">optional, what to look at</span><textarea rows={2} value={note()} onInput={(e) => setNote(e.currentTarget.value)} /></label>
      </fieldset>
      <Show when={error()}><div class="error" role="alert">{error()}</div></Show>
      <div class="options">
        <button class="btn primary small" disabled={saving()}>{saving() ? "Saving…" : props.wake ? "Move timer" : "Set timer"}</button>
        <Show when={props.wake}><button type="button" class="btn ghost small" disabled={saving()} onClick={() => void send({ cancel: true }, () => "Timer cancelled.")}>Cancel timer</button></Show>
        <button type="button" class="btn ghost small" disabled={saving()} onClick={props.onClose}>Close</button>
      </div>
      <p class="muted small">From the CLI: <code>mue lead-wake {props.slug} --in 2h --note "…"</code></p>
    </form>
  );
}
