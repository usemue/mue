import { A } from "@solidjs/router";
import { createSignal, ErrorBoundary, onCleanup, onMount, Show, type JSX } from "solid-js";
import { ago, problemText } from "../api.ts";
import { dayText } from "../email.ts";
import { initials } from "../../domain/rolodex.ts";
import { Icon } from "../icons.tsx";

export function closeDisclosure(target: EventTarget | null, root?: HTMLElement): boolean {
  const details = target instanceof Element ? target.closest<HTMLDetailsElement>("details[open]") : null;
  if (!details || !root?.contains(details)) return false;
  details.open = false;
  details.querySelector<HTMLElement>("summary")?.focus();
  return true;
}

/** `trigger`: a labelled button in place of the ⋯ icon (select mode's Apply… and tab menus); `onOpen` runs as it opens. */
export function ActionMenu(props: { label: string; children: JSX.Element; trigger?: { content: JSX.Element; class: string; disabled?: boolean }; bodyClass?: string; class?: string; onOpen?: (body: HTMLDivElement) => void }) {
  let menu!: HTMLDetailsElement;
  let trigger!: HTMLElement;
  let body!: HTMLDivElement;
  let pointerInside = false;
  const close = (restoreFocus = false) => {
    menu.open = false;
    if (restoreFocus) trigger.focus();
  };
  const outside = (e: PointerEvent) => {
    // Static menu text can move focus to main; do not close it during that click.
    pointerInside = e.target instanceof Node && menu.contains(e.target);
    if (menu.open && !pointerInside) close();
  };
  const endPointer = () => { pointerInside = false; };
  const position = () => {
    if (!menu.open) return;
    // The body is position: fixed, so a scrolling or overflow-hidden container (a .list) cannot clip it.
    const viewportWidth = document.documentElement.clientWidth;
    body.style.maxWidth = `${Math.max(0, viewportWidth - 32)}px`;
    const rect = trigger.getBoundingClientRect();
    const above = rect.top - 16, below = innerHeight - rect.bottom - 16;
    const up = below < Math.min(body.scrollHeight, 240) && above > below;
    body.style.maxHeight = `${Math.max(0, Math.min(innerHeight - 16, up ? above : below))}px`;
    const { width, height } = body.getBoundingClientRect();
    const left = Math.max(16, Math.min(viewportWidth - width - 16, rect.right - width));
    const top = Math.max(8, Math.min(innerHeight - height - 8, up ? rect.top - height - 8 : rect.bottom + 8));
    body.style.left = `${left}px`;
    body.style.right = "auto";
    body.style.top = `${top}px`;
  };
  onMount(() => {
    document.addEventListener("pointerdown", outside);
    document.addEventListener("pointerup", endPointer);
    document.addEventListener("pointercancel", endPointer);
  });
  onCleanup(() => {
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("pointerup", endPointer);
    document.removeEventListener("pointercancel", endPointer);
  });
  onMount(() => { window.addEventListener("resize", position); window.addEventListener("scroll", position, true); });
  onCleanup(() => { window.removeEventListener("resize", position); window.removeEventListener("scroll", position, true); });
  return (
    <details ref={menu} class={`menu ${props.class ?? ""}`} onToggle={() => { position(); if (menu.open) props.onOpen?.(body); }} onFocusOut={(e) => { if (!pointerInside && e.relatedTarget instanceof Node && !menu.contains(e.relatedTarget)) close(); }} onKeyDown={(e) => { if (e.key === "Escape" && menu.open) { e.preventDefault(); close(true); } }} onClick={(e) => { if (e.target instanceof Element && e.target.closest("button, a")) close(true); }}>
      <Show when={props.trigger} fallback={<summary ref={trigger} class="btn ghost icon-btn" aria-label={props.label}><Icon name="more" /></summary>}>
        {(t) => <summary ref={trigger} class={t().class} aria-label={props.label} aria-disabled={t().disabled ? "true" : undefined} tabIndex={t().disabled ? -1 : undefined} onClick={(e) => { if (t().disabled) e.preventDefault(); }}>{t().content}</summary>}
      </Show>
      <div ref={body} class={`menu-body ${props.bodyClass ?? ""}`}>{props.children}</div>
    </details>
  );
}

const STATE_LABELS: Record<string, string> = { settled: "Completed", claimed: "In progress", migrated: "Moved" };
const STATE_ICONS = { ready: "ready", claimed: "active", waiting: "clock", failed: "alert", settled: "done", cancelled: "stop", migrated: "arrow", blocked: "lock" } as const;
export const stateLabel = (state: string) => STATE_LABELS[state] ?? state.charAt(0).toUpperCase() + state.slice(1);

/** The icon a channel exit shows everywhere: what kind of ending it is, whether it splits work into the same channel, or drops it. */
export function exitIcon(kind: string, splits: boolean, drops: boolean): "alert" | "clock" | "split" | "stop" | "done" {
  return kind === "fail" ? "alert" : kind === "wait" ? "clock" : splits ? "split" : drops ? "stop" : "done";
}

export function StateChip(props: { state: string }) {
  return <span class={`chip state-chip st-${props.state}`}><Show when={STATE_ICONS[props.state as keyof typeof STATE_ICONS]}>{(name) => <Icon name={name()} />}</Show>{stateLabel(props.state)}</span>;
}

/** The state as a coloured glyph: shape and colour differ per state, the label is its accessible name. */
export function StateIcon(props: { state: string }) {
  return <span class={`state-icon st-${props.state}`} role="img" aria-label={stateLabel(props.state)} title={stateLabel(props.state)}><Icon name={STATE_ICONS[props.state as keyof typeof STATE_ICONS] ?? "ring"} /></span>;
}

export interface ThreadSummary {
  id: string;
  title: string;
  state: string;
  channel_path: string;
  eff_prio: number;
  priority: number | null;
  exit: string | null;
  updated_at: string;
  author?: { handle: string; kind: string };
  claim?: { member: { handle: string; kind: string }; status: string } | null;
  replies?: number;
  last?: { author: { handle: string; name?: string; kind: string }; body: string } | null;
  /** Email on the row (ADR 0019, P2a): unsent drafts, a follow-up waiting or due, a reopen by mail. */
  email?: { drafts: number; follow_up: { state: string; at: string } | null; reopened: boolean };
  snippet?: string;
  unread?: boolean;
}

/** A stable, readable colour pair per handle, so people are told apart at a glance. */
export function avatarStyle(handle: string): Record<string, string> {
  let h = 0;
  for (const c of handle) h = (h * 31 + c.charCodeAt(0)) % 360;
  return { background: `hsl(${h} 38% 27%)`, color: `hsl(${h} 90% 86%)` };
}

/** A member's avatar: a robot for agents, coloured initials for people. Someone outside Mue (`contact`) has the initials Rolodex gives them. */
export function Avatar(props: { m: { handle: string; kind: string; name?: string }; small?: boolean }) {
  return (
    <Show when={props.m.kind !== "contact"} fallback={<span class="avatar mail-avatar" classList={{ "avatar-small": !!props.small }} aria-hidden="true">{initials({ name: props.m.name ?? "", address: props.m.handle })}</span>}>
      <span class={`avatar avatar-${props.m.kind} ${props.small ? "avatar-small" : ""}`} style={props.m.kind === "agent" ? undefined : avatarStyle(props.m.handle)} aria-hidden="true">{props.m.kind === "agent" ? <Icon name="bot" /> : props.m.handle.slice(0, 2).toUpperCase()}</span>
    </Show>
  );
}

/** The first line of a Markdown message as plain text, for one-line previews. */
export function previewText(body: string): string {
  const line = body.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return line.replace(/^(#+|[-*]|\d+[.)])\s+/, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\*([^*]+)\*/g, "$1").replace(/`([^`]+)`/g, "$1");
}

/**
 * A thread in a list: a link to it, or in a channel's select mode (`select`) a label for its checkbox, which takes the
 * state icon's slot; the whole row toggles it (Shift for a range). `refused` marks a row the last batch could not change. `onClick` on the
 * link lets Shift+click enter select mode.
 */
export function ThreadRow(props: { t: ThreadSummary; showChannel?: boolean; onClick?: (e: MouseEvent) => void; select?: { on: boolean; disabled?: boolean; refused?: string | undefined; toggle: (shift: boolean) => void } | undefined }) {
  const replies = () => props.t.replies ?? 0;
  // Shift on the click that toggles the checkbox (the label's click comes before the box's change), for ranges.
  let shift = false;
  const content = () => (
    <div class="thread-row-content">
      <div class="thread-row-top">
        <span class={`row-title ${props.t.unread ? "strong" : ""}`}><Show when={props.t.unread}><span class="sr-only">Unread: </span></Show>{props.t.title}</span>
        <span class="row-end">
          <Show when={replies()}><span class="thread-row-replies muted small" aria-label={`${replies()} ${replies() === 1 ? "reply" : "replies"}`} title={`${replies()} ${replies() === 1 ? "reply" : "replies"}`}><Icon name="reply" />{replies()}</span></Show>
          <span class="muted small time">{ago(props.t.updated_at)}</span>
        </span>
      </div>
      <div class="thread-row-meta muted small">
        <span class={`row-state st-${props.t.state}`}>{stateLabel(props.t.state)}</span>
        <Show when={props.t.claim}>{(c) => <span class={`row-holder ${c().status}`} title={c().status === "stale" ? "The worker stopped reporting; the claim lapsed" : undefined}><Avatar m={c().member} small />@{c().member.handle}<Show when={c().status === "stale"}><span class="holder-note">· stalled</span></Show></span>}</Show>
        <Show when={props.t.exit && !(props.t.state === "settled" && props.t.exit === "done") && ["settled", "failed", "cancelled", "migrated"].includes(props.t.state)}><span class="chip exit">Outcome: {props.t.exit!.replace(/_/g, " ")}</span></Show>
        <Show when={props.t.priority !== null}><span class="chip prio" title="priority override">p{props.t.eff_prio}</span></Show>
        <Show when={props.t.email}>{(e) => <>
          <Show when={e().drafts}><span class="chip st-waiting">Email · {e().drafts} unsent draft{e().drafts === 1 ? "" : "s"}</span></Show>
          <Show when={e().follow_up}>{(f) => <span class={`chip ${f().state === "due" ? "st-failed" : "st-waiting"}`}>{f().state === "due" ? "Follow-up due" : `Follow-up ${dayText(f().at)}`}</span>}</Show>
          <Show when={e().reopened}><span class="chip st-ready">Email · reopened by mail</span></Show>
        </>}</Show>
        <Show when={props.showChannel}><span class="nowrap">#{props.t.channel_path}</span></Show>
        <Show when={props.t.last} fallback={<Show when={props.t.author}>{(a) => <span>Started by @{a().handle}</span>}</Show>}>{(l) => <span class="thread-row-preview"><Avatar m={l().author} small /><span class="preview-author" title={l().author.kind === "contact" ? l().author.handle : undefined}>{l().author.kind === "contact" ? l().author.name : `@${l().author.handle}`}</span> {previewText(l().body)}</span>}</Show>
      </div>
      <Show when={props.select?.refused}>{(why) => <span class="chip sel-refused">Refused: {why()}</span>}</Show>
      <Show when={props.t.snippet}>{(sn) => <div class="snippet small muted" innerHTML={highlight(sn())} />}</Show>
    </div>
  );
  return (
    <Show when={props.select} fallback={
      <A href={`/t/${props.t.id}`} class="row thread-row" classList={{ unread: !!props.t.unread }} title={props.t.title} on:click={(e) => props.onClick?.(e)}>
        <StateIcon state={props.t.state} />
        {content()}
      </A>
    }>
      {(sel) => (
        <label class="row thread-row sel-row" classList={{ unread: !!props.t.unread, selected: sel().on }} onClick={(e) => { shift = e.shiftKey; }}>
          <span class="sel-box"><input type="checkbox" data-sel-id={props.t.id} checked={sel().on} disabled={sel().disabled} aria-label={`${props.t.title} (${stateLabel(props.t.state)})`} onChange={() => { sel().toggle(shift); shift = false; }} /></span>
          {content()}
        </label>
      )}
    </Show>
  );
}

/** Search snippets come back as plain text with [[[ ]]] markers: escape, then highlight. */
function highlight(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\[\[\[/g, "<b>").replace(/\]\]\]/g, "</b>");
}

/** A wrapper's free disk (People, Operations Health): plain text, a warning chip once it is low; exact figures on hover. */
export function DiskFree(props: { f: { text: string; title: string; low: boolean } }) {
  return (
    <Show when={props.f.low} fallback={<span class="muted small disk-free" title={props.f.title}>{props.f.text}</span>}>
      <span class="chip st-waiting wrapper-chip disk-free" title={props.f.title}><Icon name="alert" />{props.f.text} (low)</span>
    </Show>
  );
}

export function Empty(props: { text: string; detail?: string }) {
  return <div class="empty muted"><div>{props.text}</div><Show when={props.detail}><p>{props.detail}</p></Show></div>;
}

/** A failed fetch, shown beside the data the page kept; Retry refetches what failed. */
export function LoadError(props: { errors: unknown[]; retry: () => Promise<unknown> }) {
  const [busy, setBusy] = createSignal(false);
  const failed = () => props.errors.filter((e) => e !== undefined && e !== null);
  return (
    <Show when={failed().length}>
      <div class="error load-error" role="alert">
        <span>Couldn’t refresh this page: {problemText(failed()[0])}. What you see may be out of date.</span>
        <button class="btn ghost small" disabled={busy()} onClick={async () => { setBusy(true); try { await props.retry(); } finally { setBusy(false); } }}>Retry</button>
      </div>
    </Show>
  );
}

/**
 * A page's backstop for a render error: the page body (its data and drafts) lives outside it, so Retry refetches what
 * the view reads, waits for it, then remounts the view; drafts come back from the store.
 */
export function Backstop(props: { retry: () => Promise<unknown>; children: JSX.Element }) {
  return (
    <ErrorBoundary fallback={(err, reset) => {
      const [busy, setBusy] = createSignal(false);
      const retry = async () => {
        setBusy(true);
        try { await props.retry(); } catch { /* the reset shows whatever still fails */ } finally { setBusy(false); }
        reset();
      };
      return (
        <div class="card backstop" role="alert">
          <p class="strong">This part of the page couldn’t be shown.</p>
          <p class="muted small">{problemText(err)}. Your unsaved changes are kept.</p>
          <button class="btn primary" disabled={busy()} onClick={retry}>Retry</button>
        </div>
      );
    }}>{props.children}</ErrorBoundary>
  );
}
