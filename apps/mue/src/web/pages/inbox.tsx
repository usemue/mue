import { A, useLocation } from "@solidjs/router";
import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js";
import { ago, api, changes, problemText, reconciled, until } from "../api.ts";
import { retryBody } from "../select-mode.ts";
import { markdown } from "../markdown.ts";
import { Icon } from "../icons.tsx";
import { failReason } from "../../domain/fail-reason.ts";
import { protectDraft } from "../unsaved.ts";
import { refetchFailed } from "../store.ts";
import { avatarStyle, Empty } from "./common.tsx";
import { FollowUpDueCard, ReopenedCard, SendEmailCard, WaitingOnEmail, type FollowUpItem, type ReopenedItem, type SendItem } from "./email-inbox.tsx";
import { SignupCard, type Signup } from "../signups.tsx";
import { createProposals, RolodexSection } from "./rolodex-proposals.tsx";

interface Item {
  id: string;
  thread_id: string | null;
  title: string | null;
  body: string;
  pattern: string;
  options: string[] | null;
  deadline: string | null;
  created_at?: string;
  channel_path: string | null;
  action: { type?: string; draft_id?: string } | null;
  /** On a thread page: the addressee's handle when the ask is to a member (threads.get's `to_handle`). */
  to_handle?: string | null;
  to_id?: string | null;
}

/** A failed thread as `threads.failed` lists it (ADR 0010). */
export interface FailedRow {
  id: string;
  title: string;
  channel_path: string;
  exit: string | null;
  fail_reason: string | null;
  failed_at: string;
  last: { author: { handle: string }; body: string; at: string | null } | null;
  can_retry: boolean;
  repin: boolean;
  why_not: string | null;
  can_cancel: boolean;
}

const firstLine = (body: string) => body.split("\n").find((l) => l.trim())?.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/^#+\s*/, "") ?? "";

/** One failed thread: what happened, when, the last reply, and Retry or Cancel for whoever may (ADR 0010). */
export function FailedCard(props: { t: FailedRow; onDone: (notice: string) => unknown }) {
  const [busy, setBusy] = createSignal<"" | "retry" | "cancel">("");
  const [err, setErr] = createSignal("");
  const why = () => failReason(props.t);
  const run = async (kind: "retry" | "cancel", call: () => Promise<unknown>, notice: string) => {
    if (busy()) return;
    setBusy(kind);
    setErr("");
    try {
      await call();
      await props.onDone(notice);
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy("");
    }
  };
  const retry = () => run("retry", () => api("threads.retry", { id: props.t.id }, retryBody(props.t.repin)), `Retried ${props.t.title}: it is ready again.`);
  const cancel = () => confirm(`Cancel "${props.t.title}"? It leaves the failed list and cannot be retried; it can still be reworked.`)
    && run("cancel", () => api("threads.cancel", { id: props.t.id }, {}), `Cancelled ${props.t.title}.`);
  return (
    <div class="card failed-card" role="region" aria-label={`Failed: ${props.t.title}`} aria-busy={!!busy()}>
      <div class="card-head"><A href={`/t/${props.t.id}`} class="ask-title" title="Open the thread">{props.t.title}<Icon name="arrow" /></A></div>
      <div class="ask-meta muted small">
        <span class="ask-kind st-failed"><Icon name="alert" />Failed</span>
        <span class="ask-channel"><Icon name="hash" />{props.t.channel_path}</span>
        <time dateTime={props.t.failed_at} title={new Date(props.t.failed_at).toLocaleString()}>{ago(props.t.failed_at) === "now" ? "just now" : `${ago(props.t.failed_at)} ago`}</time>
      </div>
      <p class="fail-why"><span class="strong">{why().label}</span> <code>{why().code}</code></p>
      <Show when={why().detail}><p class="fail-detail small">{why().detail}</p></Show>
      <Show when={props.t.last}>{(l) => <p class="fail-last muted small"><span class="preview-author">Last reply, @{l().author.handle}{l().at ? (ago(l().at) === "now" ? " just now" : ` ${ago(l().at)} ago`) : ""}:</span> {firstLine(l().body)}</p>}</Show>
      <div class="fail-actions">
        <Show when={props.t.can_retry} fallback={<span class="muted small">{props.t.why_not}</span>}>
          <button class="btn primary" disabled={!!busy()} onClick={retry} aria-label={`Retry ${props.t.title}`}>{busy() === "retry" ? "Retrying…" : "Retry"}</button>
          <span class="muted small">{props.t.repin ? "Goes back to ready on the current configuration." : "Goes back to ready."}</span>
        </Show>
        <Show when={props.t.can_cancel}>
          <button class="btn ghost" disabled={!!busy()} onClick={cancel} aria-label={`Cancel ${props.t.title}`} title="Nothing more to do: take it off the failed list">{busy() === "cancel" ? "Cancelling…" : "Cancel"}</button>
        </Show>
      </div>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
    </div>
  );
}

interface Activity {
  thread_id: string;
  title: string;
  body: string;
  created_at: string;
  channel_path: string;
  author: { handle: string };
  mention: boolean;
}

/** What an ask of no thread is about. */
const askTitle = (q: Item) => (q.action?.type === "config.merge" ? "Configuration change" : q.action?.type === "own_agent.host" ? "Hosted assistant" : "Request");

/**
 * An open ask. `readOnly` (the thread page, for a viewer who may not answer it: can_answer false) shows what was asked,
 * of whom and its options as text, with no Answer, option or Dismiss controls, since asks.answer would refuse them.
 */
export function AskCard(props: { q: Item; onDone: () => unknown; readOnly?: { mine: boolean } | undefined }) {
  let card: HTMLDivElement | undefined;
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal("");
  const [text, setText] = createSignal("");
  protectDraft(() => !!text(), (to, from) => to.pathname !== from.pathname);
  const answer = async (a: string) => {
    if (busy()) return;
    setBusy(true);
    setErr("");
    const page = card?.closest(".page");
    const index = [...(page?.querySelectorAll(".ask-card") ?? [])].indexOf(card!);
    try {
      await api("asks.answer", { id: props.q.id }, { answer: a });
      setText("");
      await props.onDone();
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body && !card?.contains(document.activeElement)) return;
        const remaining = page?.querySelectorAll<HTMLElement>(".ask-card");
        (remaining?.[Math.max(0, Math.min(index, remaining.length - 1))] ?? page?.querySelector<HTMLElement>("h1"))?.focus();
      });
    } catch (e) {
      setErr(problemText(e));
    } finally {
      setBusy(false);
    }
  };
  const kind = () => props.q.pattern === "approval" || props.q.pattern === "review" ? { icon: "review" as const, label: "Review" }
    : props.q.pattern === "fyi" ? { icon: "info" as const, label: "Update" } : { icon: "question" as const, label: "Question" };
  const AnswerForm = () => (
    <form class="inline-form ask-answer-form" onSubmit={(e) => { e.preventDefault(); if (text().trim()) void answer(text()); }}>
      <textarea rows={2} aria-label={`Answer for ${props.q.title ?? "this request"}`} aria-describedby={`ask-${props.q.id}-body`} readOnly={busy()} value={text()} onInput={(e) => setText(e.currentTarget.value)} placeholder={props.q.pattern === "review" || props.q.pattern === "approval" ? "Write your review…" : "Write an answer…"}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
      <button class="btn primary" disabled={busy() || !text().trim()} aria-keyshortcuts="Control+Enter" title="Send (Ctrl+Enter)">Send</button>
    </form>
  );
  return (
    <div ref={card} class={`card ask-card ask-${props.q.pattern}`} tabIndex={-1} role="region" aria-busy={busy()} aria-label={props.q.title ?? askTitle(props.q)}>
      <Show when={props.q.thread_id} fallback={<Show when={props.q.title !== ""}><div class="card-head"><span class="ask-title">{props.q.title ?? askTitle(props.q)}</span></div></Show>}>
        <div class="card-head"><A href={`/t/${props.q.thread_id}`} class="ask-title" title="Open the thread">{props.q.title}<Icon name="arrow" /></A></div>
      </Show>
      {/* One line of facts: what kind of request, where, when, and when it answers itself. */}
      <div class="ask-meta muted small">
        <span class="ask-kind"><Icon name={kind().icon} />{kind().label}</span>
        <Show when={props.q.channel_path}><span class="ask-channel"><Icon name="hash" />{props.q.channel_path}</span></Show>
        <Show when={props.q.created_at}><span>Asked {ago(props.q.created_at!) === "now" ? "just now" : `${ago(props.q.created_at!)} ago`}</span></Show>
        <Show when={props.q.deadline}><span class="ask-deadline" classList={{ soon: new Date(props.q.deadline!).getTime() - Date.now() < 6 * 3600_000 }} title={`If nobody answers, the thread takes its default exit at ${new Date(props.q.deadline!).toLocaleString()}`}><Icon name="clock" />{until(props.q.deadline) === "due" ? "Auto-answers any moment" : `Auto-answers in ${until(props.q.deadline)}`}</span></Show>
      </div>
      <div id={`ask-${props.q.id}-body`} class="md" innerHTML={markdown(props.q.body)} />
      <Show when={props.q.action?.type === "config.merge"}>
        <A href={`/config?draft=${props.q.action!.draft_id}`} class="small">See the diff</A>
      </Show>
      <Show when={props.readOnly}>{(ro) => (
        <p class="muted small ask-readonly">
          Asked of {ro().mine ? "you" : props.q.to_handle ? `@${props.q.to_handle}` : props.q.to_id === "owner" ? "the owner" : props.q.to_id === "lead" ? "a project lead or owner" : props.q.to_id?.startsWith("lead:") ? `the ${props.q.to_id.split(":")[1]} lead or owner` : "the admins"}.
          <Show when={props.q.options?.length}> Options: {props.q.options!.join(" · ")}.</Show>
          <Show when={ro().mine}> You may read this thread but not reply on it, so you can't respond here.</Show>
        </p>
      )}</Show>
      <Show when={!props.readOnly}>
      <Show when={props.q.pattern !== "fyi"} fallback={<button class="btn" disabled={busy()} onClick={() => answer("seen")}>Dismiss</button>}>
        <Show when={props.q.options?.length}>
        <div class="options" role="group" aria-label={`Send a response for ${props.q.title ?? "this request"}`} aria-describedby={`ask-${props.q.id}-options-help`}>
          {/* A question's answers weigh the same: the asker made no recommendation. Approvals keep their polarity. */}
          <For each={props.q.options ?? []}>{(o, i) => <button class={`btn choice ${props.q.pattern === "approval" && o === "reject" ? "danger" : props.q.pattern === "question" || i() ? "secondary" : ""}`} disabled={busy()} onClick={() => answer(o)}>{props.q.pattern === "approval" && (o === "approve" || o === "reject") ? o.charAt(0).toUpperCase() + o.slice(1) : o}</button>}</For>
        </div>
        <p id={`ask-${props.q.id}-options-help`} class="muted small options-help">{props.q.pattern === "question" ? "Choosing an answer sends it right away." : "Choosing an option sends your response right away."}</p>
        </Show>
        <Show when={!props.q.options?.length || props.q.pattern === "question"}>
          <Show when={props.q.options?.length} fallback={<AnswerForm />}>
            <details class="ask-custom-answer"><summary class="btn ghost small"><Icon name="reply" />Write your own answer</summary><AnswerForm /></details>
          </Show>
        </Show>
      </Show>
      </Show>
      <Show when={err()}><div class="error" role="alert">{err()}</div></Show>
    </div>
  );
}

export function InboxPage() {
  let heading: HTMLHeadingElement | undefined;
  let activityHeading: HTMLHeadingElement | undefined;
  const [notice, setNotice] = createSignal("");
  const [res, { refetch }] = createResource(() => api("needs-me"));
  const data = reconciled(res);
  const [failedRes, { refetch: refetchFailedList }] = createResource(() => api<{ total: number; threads: FailedRow[] }>("threads.failed"));
  const failed = reconciled(failedRes);
  const activity = createMemo(() => {
    const groups = new Map<string, Activity[]>();
    for (const event of data()?.activity ?? []) {
      const group = groups.get(event.thread_id);
      if (group) group.push(event);
      else groups.set(event.thread_id, [event]);
    }
    return groups;
  });
  // Email (ADR 0019, P2a): drafts to send, follow-ups that came due, threads mail reopened.
  const emailCount = () => (data()?.send?.length ?? 0) + (data()?.email_follow_ups?.length ?? 0) + (data()?.email_reopened?.length ?? 0);
  const emailDone = async (n: string) => { setNotice(""); await refetch(); setNotice(n); };
  // Rolodex (ADR 0024): what is proposed about people outside Mue.
  const proposals = createProposals(() => data()?.rolodex, () => data()?.rolodex_groups ?? [], refetch, setNotice);
  const sections = [
    { id: "attention-decisions", title: "Decisions", count: () => data()?.decide.length ?? 0 },
    { id: "attention-reviews", title: "Reviews", count: () => data()?.review.length ?? 0 },
    { id: "attention-signups", title: "Requests to join", count: () => data()?.signups?.length ?? 0 },
    { id: "attention-email", title: "Email", count: () => emailCount() },
    { id: "attention-rolodex", title: "Rolodex", count: () => proposals.live().length },
    { id: "attention-failed", title: "Failed", count: () => failed()?.total ?? 0 },
    { id: "attention-updates", title: "Updates", count: () => data()?.fyi.length ?? 0 },
    { id: "attention-stalled", title: "Follow-up", count: () => data()?.stale.length ?? 0 },
    { id: "recent-activity", title: "Activity", count: () => activity().size },
  ];
  const jumpTo = (id: string) => requestAnimationFrame(() => { const target = document.getElementById(id); target?.scrollIntoView({ block: "start" }); target?.focus({ preventScroll: true }); });
  // The sidebar's Failed row and a person's page in Rolodex link here: jump to the section once it is on the page, once
  // per arrival, so a live update or a Retry does not scroll back to it.
  const loc = useLocation();
  let jumped = false;
  createEffect(on([() => loc.hash, () => !!failed()?.threads.length, () => proposals.shown()], ([hash, listed, proposed]) => {
    if (hash !== "#attention-failed" && hash !== "#attention-rolodex") jumped = false;
    else if ((hash === "#attention-failed" ? listed : proposed) && !jumped) { jumped = true; jumpTo(hash.slice(1)); }
  }));
  createEffect(on(changes, (c) => {
    if (c.n && (c.all || c.threads.length)) void refetchFailedList();
    if (!c.n || !(c.all || c.config || c.inbox || c.threads.length)) return;
    const focused = document.activeElement?.closest<HTMLAnchorElement>("a.activity");
    void Promise.resolve(refetch()).then(() => requestAnimationFrame(() => {
      if (focused && document.activeElement === document.body) {
        (focused.isConnected ? focused : activityHeading?.isConnected ? activityHeading : heading)?.focus();
      }
    }));
  }, { defer: true }));
  const section = (title: string, id: string, list: () => Item[] | undefined) => (
    <Show when={list()?.length}>
      <h2 id={id} class="section-heading attention-section" tabIndex={-1}>{title}</h2>
      <For each={list()}>{(q) => <AskCard q={q} onDone={async () => { setNotice(""); await refetch(); setNotice(q.pattern === "fyi" ? "Update dismissed." : "Response sent."); }} />}</For>
    </Show>
  );
  return (
    <div class="page inbox-page">
      <h1 ref={heading} tabIndex={-1}>Needs me</h1>
      <p class="page-intro">Decisions and reviews waiting on you.</p>
      <div class="muted small" role="status" aria-live="polite" aria-atomic="true">{notice()}</div>
      <Show when={data()} fallback={<Empty text="Loading…" />}>
        {(d) => (
          <>
            <Show when={sections.filter((s) => s.count()).length > 1}>
              <nav class="attention-sections" aria-label="Jump to section"><span class="eyebrow-text jump-label" aria-hidden="true">On this page</span><For each={sections}>{(s) => <Show when={s.count()}><a class="jump" href={`#${s.id}`} onClick={() => jumpTo(s.id)}>{s.title} <span class="jump-count">{s.count()}</span><Show when={s.id === "recent-activity"}><span class="sr-only">{s.count() === 1 ? " conversation" : " conversations"}</span></Show></a></Show>}</For></nav>
            </Show>
            <Show when={!d().decide.length && !d().review.length && !d().signups?.length && !emailCount() && !proposals.shown() && !d().fyi.length && !d().stale.length && !failed()?.total}><div class="caught-up"><Icon name="check" /><div><div class="strong">You're all caught up</div><p>Nothing needs your attention. Explore a channel or check the <A href="/queue">work queue</A>.</p></div></div></Show>
            {section("Decisions", "attention-decisions", () => d().decide)}
            {section("Reviews", "attention-reviews", () => d().review)}
            <Show when={d().signups?.length}>
              <h2 id="attention-signups" class="section-heading attention-section" tabIndex={-1}>Requests to join</h2>
              <For each={d().signups}>{(s: Signup) => <SignupCard s={s} teams={d().signup_teams} onDone={async (n) => { setNotice(""); await refetch(); setNotice(n); heading?.focus(); }} />}</For>
            </Show>
            <Show when={emailCount()}>
              {/* Email (ADR 0019, P2a; mue email send|reject|follow-up|dismiss): Send email, Follow-up due, Reopened by email. */}
              <h2 id="attention-email" class="section-heading attention-section" tabIndex={-1}>Email</h2>
              <p class="muted small">Drafts waiting for a person who holds send, follow-ups that came due without a reply, and threads that mail reopened.</p>
              <For each={d().send}>{(s: SendItem) => <SendEmailCard s={s} onDone={emailDone} />}</For>
              <For each={d().email_follow_ups}>{(f: FollowUpItem) => <FollowUpDueCard f={f} onDone={emailDone} />}</For>
              <For each={d().email_reopened}>{(r: ReopenedItem) => <ReopenedCard r={r} onDone={emailDone} />}</For>
            </Show>
            <Show when={d().email_waiting?.length}><WaitingOnEmail list={d().email_waiting} /></Show>
            <RolodexSection of={proposals} />
            <Show when={failed()?.threads.length}>
              <h2 id="attention-failed" class="section-heading attention-section" tabIndex={-1}>Failed</h2>
              <p class="muted small">Every failed thread in the channels you can see. Retry puts one back to work; Cancel clears one that needs nothing more.</p>
              <For each={failed()!.threads}>{(t) => <FailedCard t={t} onDone={async (n) => { setNotice(""); await Promise.all([refetchFailedList(), refetchFailed()]); setNotice(n); }} />}</For>
              <Show when={failed()!.total > failed()!.threads.length}><p class="muted small">Showing the latest {failed()!.threads.length} of {failed()!.total}.</p></Show>
            </Show>
            {section("Updates", "attention-updates", () => d().fyi)}
            <Show when={d().stale.length}>
              <h2 id="attention-stalled" class="section-heading attention-section" tabIndex={-1}>Needs follow-up</h2>
              <For each={d().stale}>{(s: any) => (
                <A href={`/t/${s.thread_id}`} class="row"><span class="chip st-failed">{s.status}</span><span class="row-title">{s.title}</span><span class="chip claim">@{s.member.handle}</span><span class="muted small">{ago(s.since)}</span></A>
              )}</For>
            </Show>
            <Show when={d().activity.length}>
              <h2 ref={activityHeading} id="recent-activity" class="section-heading attention-section" tabIndex={-1}>Recent activity</h2>
              <div class="list"><For each={[...activity().keys()]}>{(threadId) => {
                const events = () => activity().get(threadId)!;
                const latest = () => events()[0]!;
                return (
                  <A href={`/t/${threadId}`} class="row activity" title={latest().title}>
                    <span class="avatar" style={avatarStyle(latest().author.handle)} aria-hidden="true">{latest().author.handle.slice(0, 2).toUpperCase()}</span>
                    <span class="activity-content"><span class="activity-heading"><span class="strong">{latest().title}</span></span><span class="activity-preview"><span class="preview-author">@{latest().author.handle}</span> {latest().body.split("\n")[0]!.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/^Exit done \(settled\)$/, "Completed")}</span>
                      <span class="activity-meta muted small"><span class="ask-channel"><Icon name="hash" />{latest().channel_path}</span><Show when={events().length > 1}><span>{events().length} recent updates</span></Show><time dateTime={latest().created_at} title={new Date(latest().created_at).toLocaleString()}>{ago(latest().created_at)}</time><Show when={events().some((a) => a.mention)}><span class="chip">Mentions you</span></Show></span>
                    </span>
                  </A>
                );
              }}</For></div>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}
