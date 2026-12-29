// Live previews (ADR 0022) as the thread page and Operations show them: when one ends, and Open, Share, Revoke and Stop
// for whoever may.
import { Show } from "solid-js";
import { END_REASONS, isEndReason, type EndReason } from "../../domain/previews.ts";
import { agoText, api, until } from "../api.ts";
import { markdown } from "../markdown.ts";

/** "live", "starting" or "stopping". */
export const PreviewState = (props: { p: any }) => <span class={`chip ${props.p.state === "live" ? "st-claimed" : "st-waiting"}`}>{props.p.state}</span>;

/** When it ends, or why it is ending. */
export function previewTimes(p: any): string {
  if (p.state === "stopping") return isEndReason(p.ended_reason) ? `ending: ${END_REASONS[p.ended_reason as EndReason]}` : "ending";
  return `started ${agoText(p.started_at)} · ${until(p.idle_expires_at) === "due" ? "ends any moment" : `ends in ${until(p.idle_expires_at)} if unused, in ${until(p.expires_at)} at most`}`;
}

/** What the viewer may do with a preview (`mue preview share, revoke, stop`). `act` runs a call, shows its error and reads the list again. */
export function PreviewActions(props: { p: any; act: (call: () => Promise<unknown>) => unknown }) {
  const p = () => props.p;
  const named = () => (p().title ? `"${p().title}"` : `preview ${p().id}`);
  const revoke = () => {
    if (confirm(`Revoke access to ${named()}? Everyone who has it open is signed out of it, and it is no longer shared. It keeps running.`)) void props.act(() => api("previews.revoke", { id: p().id }));
  };
  const stop = () => {
    if (confirm(`Stop ${named()} (@${p().agent})? Its server process ends and what it held in memory is lost.`)) void props.act(() => api("previews.stop", { id: p().id }));
  };
  return (
    <>
      <Show when={p().can_open}><a class="btn primary small" href={`/v1/previews/${p().id}/open`} target="_blank" rel="noopener" aria-label={`Open preview ${p().title ?? p().id} in a new tab`}>Open</a></Show>
      <Show when={p().can_share}><button class="btn ghost small" aria-label={`${p().shared ? "Stop sharing" : "Share"} preview ${p().title ?? p().id}`} title={p().shared ? "Only its default viewers may open it then" : "Let everyone who reads its thread open it"} onClick={() => void props.act(() => api("previews.share", { id: p().id }, { undo: p().shared }))}>{p().shared ? "Unshare" : "Share"}</button></Show>
      <Show when={p().can_revoke}><button class="btn ghost small" aria-label={`Revoke access to preview ${p().title ?? p().id}`} onClick={revoke}>Revoke</button></Show>
      <Show when={p().can_stop}><button class="btn ghost small" aria-label={`Stop preview ${p().title ?? p().id}`} onClick={stop}>Stop</button></Show>
    </>
  );
}

/** A preview on its own thread. */
export function PreviewCard(props: { p: any; act: (call: () => Promise<unknown>) => unknown }) {
  return (
    <div class="card preview-card" role="region" aria-label={`Live preview ${props.p.title ?? props.p.id}`}>
      <div class="card-head"><PreviewState p={props.p} /><span class="strong">{props.p.title ?? "Live preview"}</span></div>
      <div class="muted small">Live preview by @{props.p.agent} · {previewTimes(props.p)}{props.p.shared ? " · shared with this thread's readers" : ""}</div>
      <Show when={props.p.notes_md}><details open><summary class="muted small">Notes</summary><div class="md" innerHTML={markdown(props.p.notes_md)} /></details></Show>
      <div class="actions"><PreviewActions p={props.p} act={props.act} /></div>
    </div>
  );
}
