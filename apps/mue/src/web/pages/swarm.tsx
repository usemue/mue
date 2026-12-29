import { A } from "@solidjs/router";
import { children, createEffect, createMemo, createResource, createSignal, For, Index, on, Show, type JSX } from "solid-js";
import { createStore } from "solid-js/store";
import { ago, api, ApiError, changes, problemText } from "../api.ts";
import { kept } from "../resource.ts";
import { markdown } from "../markdown.ts";
import { Icon } from "../icons.tsx";
import { Avatar, previewText } from "./common.tsx";
import { DEFAULT_MAX_RUNNING, STATUSES, type BoardView, type Brief, type ItemDetail, type ItemStatus, type SeatView, type SwarmView, writeBackLine, writeBacks } from "../../domain/swarm.ts";
import { BRIEF_FIELDS, boardGroups, briefBody, digestIds, itemCan, limitField, mappingBody, mappingRows, overRemedy, ROSTER_FOLD, rosterSeats, seatLabel, seatState, spendLine, spendText } from "../swarm-board.ts";

// The huddle (ADR 0017): a thread's swarm card and roster above the conversation, the board beside it, and the post
// box under the composer. Plain L1 controls; every change goes through its route and refetches.

const notFound = (e: unknown) => e instanceof ApiError && (e.status === 404 || e.problem["code"] === "not_found");
const words = (s: string) => s.replace(/_/g, " ");
const statusTitle = (key: string) => STATUSES.find((s) => s.key === key)?.title ?? key;

export type Huddle = ReturnType<typeof createHuddle>;

/** The swarm, board, open item and digest filter for one thread, refetched on the thread's sync invalidation. */
export function createHuddle(thread: () => string) {
  const [res, { refetch }] = createResource(thread, (id) => api<SwarmView>("swarm.show", { id }).catch((e) => { if (notFound(e)) return null; throw e; }));
  const swarm = kept(res, thread);
  const boardKey = () => (swarm() ? thread() : null);
  const [boardRes, { refetch: refetchBoard }] = createResource(boardKey, (id) => api<BoardView>("board.show", { id }));
  const board = kept(boardRes, boardKey);
  const [digests, setDigests] = createSignal(false);
  const digestKey = () => (digests() && swarm() ? thread() : null);
  const [digestRes, { refetch: refetchDigests }] = createResource(digestKey, (id) => api<SwarmView>("swarm.show", { id }, undefined, { digests: "1" }));
  const digestList = kept(digestRes, digestKey);
  const [item, setItem] = createSignal<string | null>(null);
  const [itemRes, { refetch: refetchItem }] = createResource(item, (id) => api<ItemDetail>("board.item", { item: id }));
  const detail = kept(itemRes, item);
  /** The drawer under 1100 px; at 1100 px and wider the board is always a column (style.css). */
  const [boardOpen, setBoardOpen] = createSignal(false);
  const [startOpen, setStartOpen] = createSignal(false);
  const [notice, setNotice] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const refresh = () => Promise.allSettled([refetch(), ...(boardKey() ? [refetchBoard()] : []), ...(digestKey() ? [refetchDigests()] : []), ...(item() ? [refetchItem()] : [])]);
  createEffect(on(changes, (c) => {
    if (!c.n) return;
    if (c.all || c.threads.includes(thread())) void refresh();
    // Spend going up changes the swarm card only: the board and the open item stay.
    else if (c.spend.includes(thread())) void refetch();
  }, { defer: true }));
  createEffect(on(thread, () => { setItem(null); setDigests(false); setStartOpen(false); setNotice(""); }, { defer: true }));
  /** Runs one change and refetches; null on success, else the server's refusal as text. */
  const act = async (fn: () => Promise<unknown>, done?: string): Promise<string | null> => {
    setBusy(true);
    setNotice("");
    try {
      await fn();
      await refresh();
      if (done) setNotice(done);
      return null;
    } catch (e) {
      return problemText(e);
    } finally {
      setBusy(false);
    }
  };
  const digestSet = createMemo(() => digestIds(swarm()?.posts ?? []));
  const seats = (): SeatView[] => swarm()?.seats ?? [];
  const live = () => { const s = swarm()?.state; return s === "active" || s === "paused"; };
  const readOnly = () => !!board()?.swarm.read_only || !live();
  const member = () => !!swarm()?.can.member || !!swarm()?.can.manage;
  return { thread, swarm, swarmError: () => res.error, board, boardError: () => boardRes.error, digests, setDigests, digestList, item, setItem, detail, itemError: () => itemRes.error,
    boardOpen, setBoardOpen, startOpen, setStartOpen, notice, busy, act, digestSet, seats, live, readOnly, member };
}

/** A form's own refusal line: `run` performs a change through the huddle and keeps its error here. */
function runner(h: Huddle) {
  const [error, setError] = createSignal("");
  const run = async (fn: () => Promise<unknown>, done?: string) => { setError(""); const e = await h.act(fn, done); setError(e ?? ""); return !e; };
  return { run, error, setError, Error: () => <Show when={error()}><div class="error" role="alert">{error()}</div></Show> };
}

/** A limit field's value for a body: omitted when empty, refused when not a whole number. */
function limitOr(raw: string, setError: (s: string) => void): number | null | false {
  const v = limitField(raw);
  if (v === "bad") { setError(`“${raw}” is not a whole number of weighted tokens (e.g. 50000 or 50k).`); return false; }
  return v;
}
const optNumber = (raw: string): number | null => (raw.trim() === "" ? null : Number(raw));
const handle = (raw: string) => raw.trim().replace(/^@/, "");
const channelPath = (raw: string) => raw.trim().replace(/^#/, "");

/** Asks for a new limit and adjusts it: a seat's, or (no seat) the swarm's own. The server's refusal shows on `r`. */
function adjustLimit(h: Huddle, r: ReturnType<typeof runner>, seat: SeatView | null) {
  const cur = seat ? seat.limit : h.swarm()?.limit ?? null;
  const raw = prompt(`New limit for ${seat ? `@${seat.member.handle}'s seat` : "the swarm"}, in weighted tokens (empty or 0: no limit)`, cur === null ? "" : String(cur));
  if (raw === null) return;
  const limit = limitOr(raw, r.setError);
  if (limit !== false) void r.run(() => api("swarm.budget", { id: h.thread() }, { ...(seat ? { seat: seat.id } : {}), limit }), "Limit adjusted.");
}

// ---- the swarm card ---------------------------------------------------------------------------------

/** Above the conversation: Start a swarm (when asked), or the swarm card with its roster. */
export function SwarmPanel(props: { h: Huddle }) {
  const h = props.h;
  return (
    <>
      <Show when={h.swarmError()}><div class="error" role="alert">Swarm: {problemText(h.swarmError())}</div></Show>
      <Show when={h.swarm() === null && h.startOpen()}><StartForm h={h} /></Show>
      <Show when={h.swarm()}>{(s) => <SwarmCard h={h} s={s()} />}</Show>
    </>
  );
}

function StartForm(props: { h: Huddle }) {
  const r = runner(props.h);
  const [f, setF] = createStore({ goal: "", direction: "", limit: "", max: String(DEFAULT_MAX_RUNNING), pct: "" });
  const submit = (e: Event) => {
    e.preventDefault();
    const limit = limitOr(f.limit, r.setError);
    if (limit === false) return;
    const pct = optNumber(f.pct);
    void r.run(() => api("swarm.start", { id: props.h.thread() }, { goal: f.goal, ...(f.direction.trim() ? { direction: f.direction } : {}), ...(limit ? { limit } : {}), max_running: Number(f.max) || DEFAULT_MAX_RUNNING, ...(pct ? { spend_pct: pct } : {}) }), "Swarm started.").then((ok) => ok && props.h.setStartOpen(false));
  };
  return (
    <form class="card swarm-card" aria-label="Start a swarm" onSubmit={submit}>
      <h2 class="section-heading">Start a swarm</h2>
      <p class="muted small">This thread becomes the huddle: invite people and agents, brief them, and work from a board beside the conversation.</p>
      <label>Goal<textarea rows={2} required value={f.goal} onInput={(e) => setF("goal", e.currentTarget.value)} /></label>
      <label>Direction (optional)<textarea rows={2} value={f.direction} onInput={(e) => setF("direction", e.currentTarget.value)} /></label>
      <div class="swarm-fields">
        <label>Limit (weighted tokens; empty: no limit)<input inputMode="numeric" placeholder="e.g. 2M" value={f.limit} onInput={(e) => setF("limit", e.currentTarget.value)} /></label>
        <label>Max running<input type="number" min="1" value={f.max} onInput={(e) => setF("max", e.currentTarget.value)} /></label>
        <label>Pause at % of limit<input type="number" min="1" max="100" placeholder="none" value={f.pct} onInput={(e) => setF("pct", e.currentTarget.value)} /></label>
      </div>
      <r.Error />
      <div class="actions"><button class="btn primary" disabled={props.h.busy() || !f.goal.trim()}>Start swarm</button><button type="button" class="btn ghost" onClick={() => props.h.setStartOpen(false)}>Cancel</button></div>
    </form>
  );
}

function SwarmCard(props: { h: Huddle; s: SwarmView }) {
  const h = props.h;
  const s = () => props.s;
  const r = runner(h);
  const [editing, setEditing] = createSignal(false);
  const [inviting, setInviting] = createSignal(false);
  const [allSeats, setAllSeats] = createSignal(false);
  const roster = createMemo(() => rosterSeats(s().seats, allSeats()));
  const items = () => h.board()?.items.length ?? 0;
  return (
    <section class="card swarm-card" aria-labelledby="swarm-heading">
      <div class="swarm-card-head">
        <h2 id="swarm-heading" class="section-heading">Swarm</h2>
        <span class={`chip swarm-state sw-${s().state}`}>{s().state}{s().paused_reason === "stop_rule" ? " · stop rule" : ""}</span>
        <span class="muted small">owner @{s().owner.handle} · {s().running}/{s().max_running} running · {s().spend_pct ? `pauses at ${s().spend_pct}% of its limit` : "no stop rule"}</span>
        <div class="actions">
          <button type="button" class="btn small board-toggle" aria-controls="swarm-board" aria-expanded={h.boardOpen()} onClick={() => h.setBoardOpen(!h.boardOpen())}>Board · {items()}</button>
          <button type="button" class="btn small ghost" aria-pressed={h.digests()} onClick={() => h.setDigests(!h.digests())}>Digests only</button>
          <Show when={s().can.manage && h.live()}>
            <Show when={s().state === "paused"} fallback={<button type="button" class="btn small" disabled={h.busy()} onClick={() => r.run(() => api("swarm.pause", { id: h.thread() }, {}), "Swarm paused.")}><Icon name="pause" />Pause</button>}>
              <button type="button" class="btn small" disabled={h.busy()} onClick={() => r.run(() => api("swarm.resume", { id: h.thread() }, {}), "Swarm resumed.")}><Icon name="play" />Resume</button>
            </Show>
            <button type="button" class="btn small" aria-expanded={editing()} onClick={() => setEditing(!editing())}>Edit</button>
            <button type="button" class="btn small" aria-expanded={inviting()} onClick={() => setInviting(!inviting())}>Invite</button>
            <button type="button" class="btn small danger" disabled={h.busy()} onClick={() => confirm("Stop this swarm? Every seat but a fork's is released and its thread cancelled (forks run on); the board turns read-only. The thread stays with its holder.") && r.run(() => api("swarm.stop", { id: h.thread() }, {}), "Swarm stopped.")}>Stop</button>
          </Show>
        </div>
      </div>
      <div class="md swarm-goal" innerHTML={markdown(s().goal)} />
      <Show when={s().direction}><p class="small"><span class="muted">Direction:</span> {s().direction}</p></Show>
      <p class="muted small swarm-spend">
        Spent {spendText(s())}
        <Show when={s().can.budget}> <button type="button" class="link small" aria-label="Adjust the swarm's limit" disabled={h.busy()} onClick={() => adjustLimit(h, r, null)}>Adjust</button></Show>
        {" "}· {spendLine(s().spend_by_role)}
      </p>
      <r.Error />
      <div class="ok" role="status">{h.notice()}</div>
      <Show when={editing()}><EditForm h={h} s={s()} onDone={() => setEditing(false)} /></Show>
      <Show when={inviting()}><InviteForm h={h} owner={s().can.settings} onDone={() => setInviting(false)} /></Show>
      <details class="swarm-section" open>
        <summary class="strong">Roster · {s().seats.length}</summary>
        <div class="list swarm-roster"><For each={roster().shown} fallback={<p class="muted small row">No seats yet. Invite people or agents.</p>}>{(seat) => <SeatRow h={h} seat={seat} />}</For></div>
        <Show when={s().seats.length > ROSTER_FOLD}><button type="button" class="link small swarm-roster-more" aria-expanded={allSeats()} onClick={() => setAllSeats(!allSeats())}>{allSeats() ? "Show fewer seats" : `Show all ${s().seats.length} seats`}</button></Show>
      </details>
    </section>
  );
}

function EditForm(props: { h: Huddle; s: SwarmView; onDone: () => void }) {
  const r = runner(props.h);
  const [f, setF] = createStore({ goal: props.s.goal, direction: props.s.direction, max: String(props.s.max_running), pct: String(props.s.spend_pct ?? "") });
  // max_running and the stop rule are sent only by who may change them (`can.settings`).
  const settings = () => props.s.can.settings;
  const submit = (e: Event) => {
    e.preventDefault();
    void r.run(() => api("swarm.set", { id: props.h.thread() }, {
      goal: f.goal, direction: f.direction,
      ...(settings() ? { max_running: Number(f.max) || DEFAULT_MAX_RUNNING, spend_pct: optNumber(f.pct) } : {}),
    }), "Swarm saved.").then((ok) => ok && props.onDone());
  };
  return (
    <form class="swarm-form" aria-label="Edit the swarm" onSubmit={submit}>
      <label>Goal<textarea rows={2} required value={f.goal} onInput={(e) => setF("goal", e.currentTarget.value)} /></label>
      <label>Direction<textarea rows={2} value={f.direction} onInput={(e) => setF("direction", e.currentTarget.value)} /></label>
      <Show when={settings()}>
        <div class="swarm-fields">
          <label>Max running<input type="number" min="1" value={f.max} onInput={(e) => setF("max", e.currentTarget.value)} /></label>
          <label>Pause at % of limit<input type="number" min="1" max="100" placeholder="none" value={f.pct} onInput={(e) => setF("pct", e.currentTarget.value)} /></label>
        </div>
      </Show>
      <r.Error />
      <div class="actions"><button class="btn primary" disabled={props.h.busy() || !f.goal.trim()}>Save</button><button type="button" class="btn ghost" onClick={props.onDone}>Cancel</button></div>
    </form>
  );
}

function BriefFields(props: { brief: Brief; set: (k: keyof Brief, v: string) => void }) {
  return <For each={BRIEF_FIELDS}>{([k, title]) => <label>{title}<textarea rows={k === "target" ? 1 : 2} value={props.brief[k] ?? ""} onInput={(e) => props.set(k, e.currentTarget.value)} /></label>}</For>;
}

function InviteForm(props: { h: Huddle; owner: boolean; onDone: () => void }) {
  const r = runner(props.h);
  const [f, setF] = createStore({ member: "", role: "worker", limit: "", channel: "", slice: null as boolean | null });
  const [brief, setBrief] = createStore<Brief>({});
  // The cold-start slice: a verifier's by default, an initial worker hunts blind (until the box is ticked or cleared).
  const sliced = () => f.slice ?? f.role === "verifier";
  const submit = (e: Event) => {
    e.preventDefault();
    const limit = limitOr(f.limit, r.setError);
    if (limit === false) return;
    const b = briefBody(brief);
    void r.run(() => api("swarm.invite", { id: props.h.thread() }, {
      member: handle(f.member), role: f.role, ...(Object.keys(b).length ? { brief: b } : {}), ...(limit ? { limit } : {}), ...(channelPath(f.channel) ? { channel: channelPath(f.channel) } : {}),
      context_slice: sliced(),
    }), `Invited @${handle(f.member)}.`).then((ok) => ok && props.onDone());
  };
  return (
    <form class="swarm-form" aria-label="Invite to the swarm" onSubmit={submit}>
      <div class="swarm-fields">
        <label>Handle<input required placeholder="@handle" value={f.member} onInput={(e) => setF("member", e.currentTarget.value)} /></label>
        <label>Role<select value={f.role} onChange={(e) => setF("role", e.currentTarget.value)}><For each={props.owner ? ["worker", "verifier", "lead"] : ["worker", "verifier"]}>{(x) => <option value={x}>{x}</option>}</For></select></label>
        <label>Limit (empty: none)<input placeholder="e.g. 200k" value={f.limit} onInput={(e) => setF("limit", e.currentTarget.value)} /></label>
        <label>Channel (agents)<input placeholder="the seat channel" value={f.channel} onInput={(e) => setF("channel", e.currentTarget.value)} /></label>
      </div>
      <label class="check"><input type="checkbox" checked={sliced()} onChange={(e) => setF("slice", e.currentTarget.checked)} /> Start with the relevant board items (agents; a verifier's default)</label>
      <BriefFields brief={brief} set={(k, v) => setBrief(k, v)} />
      <r.Error />
      <div class="actions"><button class="btn primary" disabled={props.h.busy() || !handle(f.member)}>Invite</button><button type="button" class="btn ghost" onClick={props.onDone}>Cancel</button></div>
    </form>
  );
}

function SeatRow(props: { h: Huddle; seat: SeatView }) {
  const h = props.h;
  const seat = () => props.seat;
  const r = runner(h);
  const [briefing, setBriefing] = createSignal(false);
  const manage = () => !!h.swarm()?.can.manage && h.live();
  // A fork's seat keeps Adjust, pause and resume on a stopped swarm for whoever still manages it (forks run on, L11).
  const control = () => (seat().kind === "fork" ? !!h.swarm()?.can.forks : manage());
  return (
    <div class="row swarm-seat">
      <span class="swarm-seat-head">
        <Avatar m={seat().member} small />
        <span class="strong">@{seat().member.handle}</span>
        <span class="role-tag">{seat().kind === "fork" ? "fork" : seat().role}</span>
        <span class={`chip seat-${seat().state}`}>{seatState(seat())}</span>
        <Show when={seat().target}><span class="muted small">on {seat().target}</span></Show>
        <Show when={seat().thread_id}><A class="small" href={`/t/${seat().thread_id}`}>seat thread</A></Show>
        <Show when={seat().kind}><span class="small">{spendText(seat())}</span></Show>
      </span>
      <span class="actions">
        <Show when={seat().kind && control() && seat().state !== "released"}><button type="button" class="link small" disabled={h.busy()} aria-label={`Adjust @${seat().member.handle}'s limit`} onClick={() => adjustLimit(h, r, seat())}>Adjust</button></Show>
        <Show when={manage()}>
          <Show when={seat().role !== "owner"}><button type="button" class="link small" aria-expanded={briefing()} onClick={() => setBriefing(!briefing())}>Brief</button></Show>
        </Show>
        <Show when={control()}>
          <Show when={seat().state === "paused"} fallback={<Show when={seat().state !== "released"}><button type="button" class="link small" disabled={h.busy()} onClick={() => r.run(() => api("swarm.pause", { id: h.thread() }, { seat: seat().id }), `@${seat().member.handle} paused.`)}>Pause</button></Show>}>
            <button type="button" class="link small" disabled={h.busy()} onClick={() => r.run(() => api("swarm.resume", { id: h.thread() }, { seat: seat().id }), `@${seat().member.handle} resumed.`)}>Resume</button>
          </Show>
        </Show>
      </span>
      <Show when={seat().over}>{(o) => {
        const rem = () => overRemedy(o(), seat().paused?.why === "seat", seat().id, (id) => { const x = h.seats().find((y) => y.id === id); return x ? `@${x.member.handle}` : id; });
        return (
          <p class="small swarm-held" role="note">
            <span class="chip st-failed">{rem().node}</span>
            <Show when={rem().shared}>{(sh) => <span class="muted">{sh()}</span>}</Show>
            <Show when={rem().adjust}><button type="button" class="link small" disabled={h.busy()} onClick={() => adjustLimit(h, r, o().seat ? h.seats().find((x) => x.id === o().seat) ?? seat() : null)}>Adjust</button></Show>
            <span class="muted">{rem().hint}</span>
          </p>
        );
      }}</Show>
      <Show when={seat().brief && Object.keys(seat().brief!).length}>
        <details class="swarm-brief small"><summary>Brief</summary>
          <dl><For each={BRIEF_FIELDS.filter(([k]) => seat().brief?.[k])}>{([k, title]) => <><dt class="muted">{title}</dt><dd>{seat().brief![k]}</dd></>}</For></dl>
        </details>
      </Show>
      <Show when={briefing()}><BriefForm h={h} seat={seat()} onDone={() => setBriefing(false)} /></Show>
      <r.Error />
    </div>
  );
}

function BriefForm(props: { h: Huddle; seat: SeatView; onDone: () => void }) {
  const r = runner(props.h);
  const [brief, setBrief] = createStore<Brief>({ ...(props.seat.brief ?? {}) });
  const [message, setMessage] = createSignal("");
  const submit = (e: Event) => {
    e.preventDefault();
    void r.run(() => api("swarm.brief", { seat: props.seat.id }, { brief: briefBody(brief), ...(message().trim() ? { message: message() } : {}) }), `@${props.seat.member.handle} briefed.`).then((ok) => ok && props.onDone());
  };
  return (
    <form class="swarm-form" aria-label={`Brief @${props.seat.member.handle}`} onSubmit={submit}>
      <BriefFields brief={brief} set={(k, v) => setBrief(k, v)} />
      <label>Message (optional; wakes a waiting agent)<textarea rows={2} value={message()} onInput={(e) => setMessage(e.currentTarget.value)} /></label>
      <r.Error />
      <div class="actions"><button class="btn primary" disabled={props.h.busy()}>Send brief</button><button type="button" class="btn ghost" onClick={props.onDone}>Cancel</button></div>
    </form>
  );
}

// ---- messages and posts -----------------------------------------------------------------------------

/** On a message that is the lead's digest: a small tag. */
export function DigestTag(props: { h: Huddle; id: string }) {
  return <Show when={props.h.digestSet().has(props.id)}><div class="chips swarm-digest-tag"><span class="chip">Digest</span></div></Show>;
}

/** A message's board actions: add an item from it, or link it to the open item. */
export function MessageSwarmTools(props: { h: Huddle; m: { id: string; body: string } }) {
  const h = props.h;
  const [error, setError] = createSignal("");
  const run = async (fn: () => Promise<unknown>, done: string) => { const e = await h.act(fn, done); setError(e ?? ""); };
  const open = () => h.detail()?.item;
  return (
    <Show when={h.swarm() && h.member() && !h.readOnly()}>
      <button type="button" class="link small" onClick={() => { const title = prompt("New board item from this message: its title", previewText(props.m.body).slice(0, 120)); if (title?.trim()) void run(() => api("board.add", { id: h.thread() }, { title, from_message: props.m.id }), "Item added to the board."); }}>Add to board</button>
      <Show when={open()}>{(it) => <>
        <button type="button" class="link small" onClick={() => run(() => api("board.link", { item: it().id }, { message: props.m.id }), `Linked to ${it().title}.`)}>Link to “{it().title}”</button>
        <button type="button" class="link small" onClick={() => run(() => api("board.link", { item: it().id }, { message: props.m.id, evidence: true }), `Linked to ${it().title} as evidence.`)}>as evidence</button>
      </>}</Show>
      <Show when={error()}><span class="error small" role="alert">{error()}</span></Show>
    </Show>
  );
}

/** Under the composer: post into the huddle as your seat; a manager may mark it the digest. */
export function PostBar(props: { h: Huddle; onPosted?: () => void }) {
  const h = props.h;
  const r = runner(h);
  const [text, setText] = createSignal("");
  const [digest, setDigest] = createSignal(false);
  const submit = (e: Event) => {
    e.preventDefault();
    if (!text().trim()) return;
    void r.run(() => api("swarm.post", { id: h.thread() }, { body: text(), ...(digest() ? { digest: true } : {}) })).then((ok) => { if (ok) { setText(""); setDigest(false); props.onPosted?.(); } });
  };
  return (
    <Show when={h.swarm() && h.member() && h.live()}>
      <form class="swarm-post-bar" aria-label="Post to the swarm" onSubmit={submit}>
        <input aria-label="Post" placeholder="Post to the swarm…" value={text()} onInput={(e) => setText(e.currentTarget.value)} />
        <Show when={h.swarm()?.can.manage}><label class="check"><input type="checkbox" checked={digest()} onChange={(e) => setDigest(e.currentTarget.checked)} /> Digest</label></Show>
        <button class="btn small" disabled={h.busy() || !text().trim()}>Post</button>
        <r.Error />
      </form>
    </Show>
  );
}

// ---- layout and board -------------------------------------------------------------------------------

/** The conversation beside the board column (a drawer under 1100 px); with Digests only, the digests in its place. */
export function HuddleLayout(props: { h: Huddle; children: JSX.Element }) {
  const h = props.h;
  const c = children(() => props.children);
  return (
    <div class="huddle" classList={{ "has-board": !!h.swarm(), "board-open": !!h.swarm() && h.boardOpen() }}>
      <div class="huddle-main">
        <Show when={h.swarm() && h.digests()}>
          <section class="swarm-digests" aria-label="Digests">
            <h2 class="section-heading">Digests</h2>
            <For each={h.digestList()?.posts ?? []} fallback={<p class="muted small">{h.digestList() ? "No digests yet." : "Loading digests…"}</p>}>{(p) => (
              <div class="card swarm-digest"><div class="card-head"><span class="strong">@{p.author.handle ?? "swarm"}</span><span class="muted small">{ago(p.created_at)}</span></div><div class="md" innerHTML={markdown(p.body)} /></div>
            )}</For>
          </section>
        </Show>
        <div classList={{ "huddle-hidden": !!h.swarm() && h.digests() }}>{c()}</div>
      </div>
      <Show when={h.swarm()}>
        <aside id="swarm-board" class="swarm-board chat-threads" aria-labelledby="swarm-board-heading">
          <header class="chat-threads-head">
            <h3 id="swarm-board-heading" class="section-heading">{h.item() ? <button type="button" class="link" onClick={() => h.setItem(null)}>← Board</button> : "Board"}</h3>
            <button type="button" class="btn ghost small board-toggle" onClick={() => h.setBoardOpen(false)} aria-label="Close board"><Icon name="close" /></button>
          </header>
          <Show when={h.boardError()}><div class="error" role="alert">{problemText(h.boardError())}</div></Show>
          <Show when={h.item()} fallback={<BoardList h={h} />}><ItemPanel h={h} /></Show>
        </aside>
      </Show>
    </div>
  );
}

function BoardList(props: { h: Huddle }) {
  const h = props.h;
  const [adding, setAdding] = createSignal(false);
  return (
    <Show when={h.board()} fallback={<p class="muted small">Loading board…</p>}>{(b) => (
      <>
        <Show when={b().swarm.read_only}><p class="muted small">The swarm has {b().swarm.state}: the board is read-only.</p></Show>
        <Show when={h.member() && !h.readOnly()}>
          <Show when={adding()} fallback={<button type="button" class="btn small" onClick={() => setAdding(true)}><Icon name="plus" />Add item</button>}><AddItemForm h={h} onDone={() => setAdding(false)} /></Show>
        </Show>
        <For each={boardGroups(b().items)}>{(g) => (
          <section class="board-column" aria-label={`${g.status.title}: ${g.items.length}`}>
            <h4>{g.status.title}<Show when={g.status.confirming}> <Icon name="check" /></Show> <span class="pill">{g.items.length}</span></h4>
            <Show when={g.items.length}>
              <div class="list"><For each={g.items}>{(it) => (
                <button type="button" class="row board-card" onClick={() => h.setItem(it.id)}>
                  <span class="row-title">{it.title}</span>
                  <span class="board-card-meta muted small">
                    <Show when={it.links.some((l) => l.evidence)}><span>{it.links.filter((l) => l.evidence).length} evidence</span></Show>
                    <Show when={it.verifier}><span>verified by {seatLabel(h.seats(), it.verifier)}</span></Show>
                    <Show when={it.fork}><span>forked</span></Show>
                  </span>
                </button>
              )}</For></div>
            </Show>
          </section>
        )}</For>
      </>
    )}</Show>
  );
}

function AddItemForm(props: { h: Huddle; onDone: () => void }) {
  const r = runner(props.h);
  const [f, setF] = createStore({ title: "", summary: "", status: STATUSES[0].key as ItemStatus });
  const submit = (e: Event) => {
    e.preventDefault();
    void r.run(() => api("board.add", { id: props.h.thread() }, { title: f.title, ...(f.summary.trim() ? { summary: f.summary } : {}), status: f.status }), "Item added.").then((ok) => ok && props.onDone());
  };
  return (
    <form class="swarm-form" aria-label="Add a board item" onSubmit={submit}>
      <label>Title<input required value={f.title} onInput={(e) => setF("title", e.currentTarget.value)} /></label>
      <label>Summary<textarea rows={2} value={f.summary} onInput={(e) => setF("summary", e.currentTarget.value)} /></label>
      <label>Status<select value={f.status} onChange={(e) => setF("status", e.currentTarget.value as ItemStatus)}><For each={STATUSES.filter((s) => !s.confirming)}>{(s) => <option value={s.key}>{s.title}</option>}</For></select></label>
      <r.Error />
      <div class="actions"><button class="btn primary small" disabled={props.h.busy() || !f.title.trim()}>Add</button><button type="button" class="btn ghost small" onClick={props.onDone}>Cancel</button></div>
    </form>
  );
}

function ItemPanel(props: { h: Huddle }) {
  const h = props.h;
  return (
    <Show when={h.detail()} fallback={<p class="muted small" role="status">{h.itemError() ? problemText(h.itemError()) : "Loading item…"}</p>}>{(d) => {
      const it = () => d().item;
      const r = runner(h);
      const [editing, setEditing] = createSignal(false);
      const [forking, setForking] = createSignal(false);
      const [to, setTo] = createSignal(it().status);
      createEffect(on(() => it().status, (s) => setTo(s)));
      const [linkId, setLinkId] = createSignal("");
      const [linkEvidence, setLinkEvidence] = createSignal(false);
      const can = () => h.member() && !h.readOnly();
      const allowed = () => itemCan(it().status, !!h.swarm()?.can.manage);
      return (
        <div class="swarm-item">
          <Show when={editing()} fallback={<>
            <h4 class="swarm-item-title">{it().title}</h4>
            <Show when={it().summary}><div class="md small" innerHTML={markdown(it().summary)} /></Show>
          </>}><ItemEdit h={h} it={it()} onDone={() => setEditing(false)} /></Show>
          <p class="muted small">
            {statusTitle(it().status)}
            <Show when={it().added_by}> · added by {seatLabel(h.seats(), it().added_by)}</Show>
            <Show when={it().verifier}> · verified by {seatLabel(h.seats(), it().verifier)}</Show>
          </p>
          <Show when={it().fork}>{(f) => (
            <p class="muted small">
              <Show when={f().thread_id} fallback="Forked">{(id) => <A href={`/t/${id()}`}>Fork thread</A>}</Show>{f().done ? " · written back" : ""} · writes back {writeBackLine(writeBacks(f().mapping))}
            </p>
          )}</Show>
          <Show when={can()}>
            <div class="actions">
              <Show when={allowed().edit}><button type="button" class="btn small" onClick={() => setEditing(!editing())} aria-expanded={editing()}>Edit</button></Show>
              <button type="button" class="btn small" disabled={h.busy()} onClick={() => r.run(() => api("board.ask_verify", { item: it().id }, {}), "Asked the swarm to verify.")}>Ask to verify</button>
              <Show when={!allowed().move.length}><button type="button" class="btn small" disabled={h.busy()} onClick={() => { const reason = prompt("Why is this not confirmed?"); if (reason?.trim()) void r.run(() => api("board.dispute", { item: it().id }, { reason }), "Disputed: back to work."); }}>Dispute</button></Show>
              <Show when={h.swarm()?.can.manage}><button type="button" class="btn small" aria-expanded={forking()} onClick={() => setForking(!forking())}><Icon name="split" />Fork</button></Show>
            </div>
            <Show when={allowed().move.length}>
              <form class="swarm-inline" aria-label="Move the item" onSubmit={(e) => { e.preventDefault(); void r.run(() => api("board.move", { item: it().id }, { status: to() }), "Moved."); }}>
                <select aria-label="Status" value={to()} onChange={(e) => setTo(e.currentTarget.value as ItemStatus)}><For each={allowed().move}>{(s) => <option value={s.key}>{s.title}{s.confirming ? " (confirms)" : ""}</option>}</For></select>
                <button class="btn small" disabled={h.busy() || to() === it().status}>Move</button>
              </form>
            </Show>
          </Show>
          <r.Error />
          <Show when={forking()}><ForkForm h={h} item={it().id} onDone={() => setForking(false)} /></Show>

          <h5>Links · {it().links.length}</h5>
          <For each={it().links} fallback={<p class="muted small">No linked messages. Use “Link to …” on a message, or paste its ID.</p>}>{(l) => (
            <div class="swarm-link small">
              <Show when={l.evidence}><span class="chip st-settled">evidence</span></Show>
              <Show when={l.author_seat}><span class="muted">{seatLabel(h.seats(), l.author_seat)}</span></Show>
              <A href={`/t/${l.thread_id}#${l.message_id}`}>{previewText(l.body) || l.message_id}</A>
            </div>
          )}</For>
          <Show when={can()}>
            <form class="swarm-inline" aria-label="Link a message" onSubmit={(e) => { e.preventDefault(); void r.run(() => api("board.link", { item: it().id }, { message: linkId().trim(), ...(linkEvidence() ? { evidence: true } : {}) }), "Linked.").then((ok) => ok && setLinkId("")); }}>
              <input aria-label="Message ID" placeholder="Message ID" value={linkId()} onInput={(e) => setLinkId(e.currentTarget.value)} />
              <label class="check"><input type="checkbox" checked={linkEvidence()} onChange={(e) => setLinkEvidence(e.currentTarget.checked)} /> Evidence</label>
              <button class="btn small" disabled={h.busy() || !linkId().trim()}>Link</button>
            </form>
          </Show>

          <details class="swarm-history small">
            <summary>History · {d().history.length}</summary>
            <ol><For each={d().history}>{(ev) => <li><span class="strong">{words(ev.kind)}</span> <span class="muted">{seatLabel(h.seats(), ev.seat_id) || ev.actor || "the swarm"} · {ago(ev.at)}</span><Show when={ev.after !== null && ev.after !== undefined}><code class="swarm-change">{ev.kind === "forked" ? forkedChange(ev.after) : change(ev.before, ev.after)}</code></Show></li>}</For></ol>
          </details>
        </div>
      );
    }}</Show>
  );
}

/** A fork in an item's history: its seat and limit, and its mapping as it takes effect (onto confirmed, it asks to verify). */
function forkedChange(after: unknown): string {
  const { mapping, ...rest } = (after ?? {}) as { mapping?: Record<string, ItemStatus> };
  return mapping ? `${change(null, rest)} · writes back ${writeBackLine(writeBacks(mapping))}` : change(null, after);
}

/** A history event's before → after, short. */
function change(before: unknown, after: unknown): string {
  const s = (v: unknown) => (v === null || v === undefined ? "–" : typeof v === "object" ? JSON.stringify(v) : String(v));
  const text = before === null || before === undefined ? s(after) : `${s(before)} → ${s(after)}`;
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

function ItemEdit(props: { h: Huddle; it: { id: string; title: string; summary: string; version: number }; onDone: () => void }) {
  const r = runner(props.h);
  const [f, setF] = createStore({ title: props.it.title, summary: props.it.summary });
  return (
    <form class="swarm-form" aria-label="Edit the item" onSubmit={(e) => { e.preventDefault(); void r.run(() => api("board.edit", { item: props.it.id }, { title: f.title, summary: f.summary, version: props.it.version }), "Item saved.").then((ok) => ok && props.onDone()); }}>
      <label>Title<input required value={f.title} onInput={(e) => setF("title", e.currentTarget.value)} /></label>
      <label>Summary<textarea rows={3} value={f.summary} onInput={(e) => setF("summary", e.currentTarget.value)} /></label>
      <r.Error />
      <div class="actions"><button class="btn primary small" disabled={props.h.busy() || !f.title.trim()}>Save</button><button type="button" class="btn ghost small" onClick={props.onDone}>Cancel</button></div>
    </form>
  );
}

function ForkForm(props: { h: Huddle; item: string; onDone: () => void }) {
  const r = runner(props.h);
  const [f, setF] = createStore({ channel: "", brief: "", agent: "", limit: "" });
  const [rows, setRows] = createStore<{ exit: string; status: ItemStatus | "" }[]>([]);
  // The channel's exits prefill the mapping where a name matches a status; rows stay editable.
  const loadExits = async () => {
    if (!channelPath(f.channel)) return;
    try {
      const res = await api("channels.threads", { id: channelPath(f.channel) }, undefined, { limit: "1" });
      setRows(mappingRows(((res.channel?.exits ?? []) as { name: string }[]).map((x) => x.name)));
    } catch (e) {
      r.setError(problemText(e));
    }
  };
  const submit = (e: Event) => {
    e.preventDefault();
    const limit = limitOr(f.limit, r.setError);
    if (limit === false) return;
    void r.run(() => api("board.fork", { item: props.item }, {
      channel: channelPath(f.channel), brief: f.brief, ...(handle(f.agent) ? { agent: handle(f.agent) } : {}), ...(limit ? { limit } : {}), mapping: mappingBody(rows),
    }), "Forked to its own thread.").then((ok) => ok && props.onDone());
  };
  return (
    <form class="swarm-form" aria-label="Fork the item" onSubmit={submit}>
      <label>Channel<input required placeholder="team/research" value={f.channel} onInput={(e) => setF("channel", e.currentTarget.value)} onChange={() => void loadExits()} /></label>
      <label>Brief<textarea rows={3} required value={f.brief} onInput={(e) => setF("brief", e.currentTarget.value)} /></label>
      <div class="swarm-fields">
        <label>Agent (optional)<input placeholder="@agent" value={f.agent} onInput={(e) => setF("agent", e.currentTarget.value)} /></label>
        <label>Limit (empty: none)<input value={f.limit} onInput={(e) => setF("limit", e.currentTarget.value)} /></label>
      </div>
      <fieldset class="swarm-statuses">
        <legend>When the fork exits, move the item to</legend>
        <Index each={rows} fallback={<p class="muted small">Name the channel to list its exits, or add rows.</p>}>{(row, i) => (
          <div class="swarm-status-row">
            <input aria-label="Exit" placeholder="exit" value={row().exit} onInput={(e) => setRows(i, "exit", e.currentTarget.value)} />
            <select aria-label={`Status for exit ${row().exit}`} value={row().status} onChange={(e) => setRows(i, "status", e.currentTarget.value as ItemStatus | "")}><option value="">no change</option><For each={STATUSES}>{(s) => <option value={s.key}>{s.title}</option>}</For></select>
            <button type="button" class="link small" onClick={() => setRows((x) => x.filter((_, j) => j !== i))}>Remove</button>
          </div>
        )}</Index>
        <button type="button" class="link small" onClick={() => setRows(rows.length, { exit: "", status: "" })}><Icon name="plus" />Add row</button>
        <p class="muted small">Writes back: {writeBackLine(writeBacks(mappingBody(rows)))}</p>
      </fieldset>
      <r.Error />
      <div class="actions"><button class="btn primary small" disabled={props.h.busy() || !channelPath(f.channel) || !f.brief.trim()}>Fork</button><button type="button" class="btn ghost small" onClick={props.onDone}>Cancel</button></div>
    </form>
  );
}
