// Needs me's Email section (ADR 0019, P2a; mue inbox, mue email send|reject|follow-up|dismiss): drafts asked to be sent
// that you may send (Send email), follow-ups you set that came due without a reply (Follow-up due), and threads mail
// reopened that you own (Reopened by email). A thread waiting on a follow-up is not here: "Waiting on email" says when
// the next one is due.
import { A, useNavigate } from "@solidjs/router";
import { createSignal, For, Show } from "solid-js";
import { ago, api, problemText } from "../api.ts";
import { dayText, whenText } from "../email.ts";
import { Icon } from "../icons.tsx";
import { markdown } from "../markdown.ts";

export interface SendItem {
  draft_id: string; thread_id: string; title: string; channel_path: string; from: string; to: string[]; cc: string[]; bcc: string[]; new_recipients: string[];
  suppressed: { address: string; reason: string }[]; subject: string; files: string[]; snippet: string; revision: number; drafted_by: string; drafted_untrusted: boolean;
  requested_by: string | null; follow_up: string | null; at: string;
}
export interface FollowUpItem { draft_id: string; thread_id: string; title: string; channel_path: string; thread_state: string; to: string[]; cc: string[]; subject: string; snippet: string; sent_at: string | null; due_at: string; reply_ends: boolean }
export interface ReopenedItem { receipt: string; thread_id: string; title: string; channel_path: string; thread_state: string; from: string; subject: string; reopened: boolean; refused: string | null; text: string; at: string }

function useAct(onDone: (notice: string) => Promise<void>) {
  const [busy, setBusy] = createSignal("");
  const [err, setErr] = createSignal("");
  const act = async (what: string, fn: () => Promise<unknown>, notice: string) => {
    if (busy()) return;
    setBusy(what);
    setErr("");
    try {
      await fn();
      await onDone(notice);
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy("");
    }
  };
  return { busy, err, act };
}

const Rcpt = (props: { a: string; fresh: boolean }) => <span class="mail-rcpt" classList={{ "is-new": props.fresh }}>{props.a}<Show when={props.fresh}><span class="chip st-waiting">new</span></Show></span>;

/** Send email: read it here, then Approve & send (the revision shown, the yes to new recipients ticked), Reject… or Open draft. */
export function SendEmailCard(props: { s: SendItem; onDone: (notice: string) => Promise<void> }) {
  const { busy, err, act } = useAct(props.onDone);
  const [allow, setAllow] = createSignal(false);
  const [rejecting, setRejecting] = createSignal(false);
  const [reason, setReason] = createSignal("");
  const ok = () => (!props.s.new_recipients.length || allow()) && !props.s.suppressed.length && !busy();
  const approve = () => void act("approve", () => api("email.drafts.send", { id: props.s.draft_id }, { revision: props.s.revision, allow_new_recipients: allow() }),
    `Approved: “${props.s.subject}” goes out now to ${[...props.s.to, ...props.s.cc].join(", ")}; the thread shows it once sent.`);
  const reject = (e: Event) => {
    e.preventDefault();
    if (!reason().trim()) return;
    void act("reject", () => api("email.drafts.reject", { id: props.s.draft_id }, { reason: reason(), revision: props.s.revision }), `Rejected: @${props.s.drafted_by}'s draft is a draft again, with your reason on the thread. Nothing was sent.`);
  };
  return (
    <div class="card ask-card mail-request" role="region" aria-label={`Send email: ${props.s.subject}`} aria-busy={!!busy()}>
      <div class="ask-meta muted small"><span class="ask-kind"><Icon name="send" />Send email</span><span>{props.s.requested_by ? `asked by @${props.s.requested_by} · ` : ""}{ago(props.s.at)}</span><span class="chip">not sent</span></div>
      <A class="ask-title mail-request-title" href={`/t/${props.s.thread_id}`}>{props.s.title}</A> <span class="muted small">#{props.s.channel_path}</span>
      <dl class="email-fields small">
        <dt>From</dt><dd>{props.s.from}</dd>
        <dt>To</dt><dd><For each={props.s.to} fallback="(nobody)">{(a) => <Rcpt a={a} fresh={props.s.new_recipients.includes(a)} />}</For></dd>
        <Show when={props.s.cc.length}><dt>Cc</dt><dd><For each={props.s.cc}>{(a) => <Rcpt a={a} fresh={props.s.new_recipients.includes(a)} />}</For></dd></Show>
        <Show when={props.s.bcc.length}><dt>Bcc</dt><dd><For each={props.s.bcc}>{(a) => <Rcpt a={a} fresh={props.s.new_recipients.includes(a)} />}</For></dd></Show>
        <dt>Subject</dt><dd>{props.s.subject || "(no subject)"}</dd>
        <Show when={props.s.files.length}><dt>Files</dt><dd>{props.s.files.join(", ")}</dd></Show>
      </dl>
      <div class="mail-snippet small">{props.s.snippet}</div>
      <p class="muted small">Drafted by @{props.s.drafted_by} · revision {props.s.revision}. Read the whole draft before it goes.</p>
      <Show when={props.s.drafted_untrusted}><p class="email-warn small"><Icon name="alert" /><span>It was drafted by an untrusted run.</span></p></Show>
      <Show when={props.s.suppressed.length}><p class="error small">Suppressed, so it cannot be sent: {props.s.suppressed.map((x) => x.address).join(", ")}. Open the draft to change it.</p></Show>
      <Show when={props.s.new_recipients.length}>
        <label class="check small mail-allow"><input type="checkbox" checked={allow()} disabled={!!busy()} onChange={(e) => setAllow(e.currentTarget.checked)} /> Yes, mail {props.s.new_recipients.join(", ")}: the thread has never mailed {props.s.new_recipients.length === 1 ? "this address" : "these addresses"}.</label>
      </Show>
      <Show when={rejecting()} fallback={
        <>
          <div class="options mail-request-actions">
            <button class="btn primary" disabled={!ok()} onClick={approve}><Icon name="send" />{busy() === "approve" ? "Sending…" : "Approve & send"}</button>
            <button class="btn" disabled={!!busy()} onClick={() => setRejecting(true)}>Reject…</button>
            <A class="btn ghost" href={`/t/${props.s.thread_id}#mail-${props.s.draft_id}`}>Open draft<Icon name="arrow" /></A>
          </div>
          <Show when={props.s.new_recipients.length && !allow()}><p class="muted small">Approve & send needs the yes above.</p></Show>
        </>
      }>
        <form class="inline-form mail-reject" onSubmit={reject}>
          <label>Why reject it? <span class="muted small">posted on the thread for @{props.s.drafted_by}</span>
            <textarea rows={2} readOnly={!!busy()} value={reason()} placeholder="What to change before it goes…" onInput={(e) => setReason(e.currentTarget.value)} ref={(el) => queueMicrotask(() => el.focus())} /></label>
          <div class="options"><button class="btn danger" disabled={!reason().trim() || !!busy()}>{busy() === "reject" ? "Rejecting…" : "Reject"}</button><button type="button" class="btn ghost" disabled={!!busy()} onClick={() => { setRejecting(false); setReason(""); }}>Cancel</button></div>
        </form>
      </Show>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
    </div>
  );
}

/** Follow-up due: no reply by the date; the thread is ready again. Chase by email, Wait 3 more days, or Clear. */
export function FollowUpDueCard(props: { f: FollowUpItem; onDone: (notice: string) => Promise<void> }) {
  const { busy, err, act } = useAct(props.onDone);
  const nav = useNavigate();
  const chase = () => void act("chase", async () => {
    const d = await api<{ id: string }>("email.followup.chase", { id: props.f.draft_id }, {});
    nav(`/t/${props.f.thread_id}#mail-${d.id}`);
  }, "A nudge is drafted on the thread with a new 3-day follow-up: read it, then send it.");
  return (
    <div class="card ask-card mail-request mail-followup-card" role="region" aria-label={`Follow-up due: ${props.f.title}`} aria-busy={!!busy()}>
      <div class="ask-meta muted small"><span class="ask-kind"><Icon name="clock" />Follow-up due</span><span>set by you · due {whenText(props.f.due_at)} ({ago(props.f.due_at)} ago)</span><span class="chip st-failed">no reply</span></div>
      <A class="ask-title mail-request-title" href={`/t/${props.f.thread_id}#mail-fu-${props.f.draft_id}`}>{props.f.title}</A> <span class="muted small">#{props.f.channel_path}</span>
      <p class="small">No reply from <strong>{props.f.to.join(", ")}</strong> to your mail{props.f.sent_at ? ` of ${dayText(props.f.sent_at)}` : ""}. The thread is {props.f.thread_state === "ready" ? "ready again" : props.f.thread_state}.</p>
      <div class="mail-snippet mail-snippet-out small"><span class="muted">{props.f.subject}</span>{"\n"}{props.f.snippet}</div>
      <div class="options mail-request-actions">
        <button class="btn primary" disabled={!!busy()} onClick={chase}><Icon name="reply" />Chase by email</button>
        <button class="btn" disabled={!!busy()} onClick={() => void act("wait", () => api("email.followup.wait", { id: props.f.draft_id }, { for: "3d" }), `Waiting 3 more days: “${props.f.title}” is out of Needs me until then.`)}>Wait 3 more days</button>
        <button class="btn ghost" disabled={!!busy()} onClick={() => void act("clear", () => api("email.followup.clear", { id: props.f.draft_id }), `Follow-up cleared: “${props.f.title}” stays in #${props.f.channel_path}.`)}>Clear follow-up</button>
      </div>
      <p class="muted small">Chase by email drafts a nudge to {props.f.to.join(", ")} on the thread, with a new 3-day follow-up. Clear follow-up keeps the thread as it is and takes it off this page.</p>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
    </div>
  );
}

/** Reopened by email: mail came back on a completed thread you own; its text stays fenced, as untrusted outside text. */
export function ReopenedCard(props: { r: ReopenedItem; onDone: (notice: string) => Promise<void> }) {
  const { busy, err, act } = useAct(props.onDone);
  return (
    <div class="card ask-card mail-request mail-reopened-card" role="region" aria-label={`${props.r.reopened ? "Reopened by email" : "Mail on a completed thread"}: ${props.r.title}`}>
      <div class="ask-meta muted small">
        <span class="ask-kind"><Icon name={props.r.reopened ? "arrow" : "info"} />{props.r.reopened ? "Reopened by email" : "Mail on a completed thread"}</span>
        <span>{ago(props.r.at)} ago · you own it</span>
        <span class={`chip ${props.r.reopened ? "st-ready" : ""}`}>{props.r.reopened ? "ready again" : "still completed"}</span>
      </div>
      <A class="ask-title mail-request-title" href={`/t/${props.r.thread_id}#mail-reopened`}>{props.r.title}</A> <span class="muted small">#{props.r.channel_path}</span>
      <p class="small"><strong>{props.r.from}</strong> wrote after this thread was completed. {props.r.reopened ? "It reopened, so the whole exchange stays on one thread." : `It stays completed: ${props.r.refused}.`}</p>
      <div class="mail-snippet mail-snippet-in small" aria-label="External email, untrusted">
        <span class="mail-untrusted"><Icon name="alert" />External email · untrusted</span>
        <div class="md" innerHTML={markdown(props.r.text)} />
      </div>
      <div class="options mail-request-actions">
        <A class="btn primary" href={`/t/${props.r.thread_id}#mail-reopened`}>Open thread<Icon name="arrow" /></A>
        <button class="btn ghost" disabled={!!busy()} onClick={() => void act("dismiss", () => api("email.notices.dismiss", { id: props.r.receipt }), `Dismissed: “${props.r.title}” stays in #${props.r.channel_path}.`)}>Dismiss</button>
      </div>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
    </div>
  );
}

/** Waiting on email: sent with a follow-up, out of Needs me until the date (collapsed). */
export function WaitingOnEmail(props: { list: FollowUpItem[] }) {
  const next = () => props.list.reduce((a, b) => (a.due_at < b.due_at ? a : b));
  return (
    <details class="mail-waiting" id="email-waiting">
      <summary class="small"><span class="strong">Waiting on email</span> <span class="muted">{props.list.length} thread{props.list.length === 1 ? "" : "s"} · next follow-up {whenText(next().due_at)}</span></summary>
      <p class="muted small">Sent with a follow-up, so not in Needs me until the date. A reply brings a thread back at once; no reply by its date, and it comes back here as Follow-up due.</p>
      <For each={props.list}>{(w) => (
        <A class="row mail-waiting-row" href={`/t/${w.thread_id}#mail-fu-${w.draft_id}`}><span class="chip st-waiting"><Icon name="clock" />until {dayText(w.due_at)}</span><span class="row-title">{w.title}</span><span class="muted small">waiting for {w.to.join(", ")}{w.sent_at ? ` · sent ${dayText(w.sent_at)}` : ""}</span></A>
      )}</For>
    </details>
  );
}
