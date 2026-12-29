// Chat connectors (ADR 0016): the platform-neutral core, in-process in mue-server. A platform adapter (step 3:
// src/connectors/<platform>/) only translates. It hands each outside message to `inbound` and carries out the outcome
// it gets back (a reaction, a reference link, a private link prompt, fetching the thread's history), and it sends what
// the outbox gives it. Every decision is made here, with the members' own rights:
// - a linked outside user posts as their member (`via` the connector), so ADR 0009's trust rule decides whether the
//   lead takes it as direction; anyone else's text is fenced untrusted context and never directs a lead;
// - an app is bound to one lead: a kind starts one instance per outside thread (1:1, until concluded), and with `dm`
//   one per person's direct messages (ADR 0026); a standing project takes its home channel, and a linked member's
//   mention anywhere else, into its one lead conversation;
// - the lead conversation goes back out (to the instance's outside thread, or the standing lead's home channel),
//   never what came in from outside.
import { adminInOwnSession, can, ownAgentOf, refuse, type Actor } from "../domain/access.ts";
import { hostedOn, type Channel, type Connector, type ConnectorApp, type Snapshot } from "../domain/config.ts";
import { sha256 } from "../domain/ids.ts";
import { invalid, notFound, Problem } from "../domain/problem.ts";
import { active } from "./config.ts";
import { linkCode } from "./connector-links.ts";
import { concludeProject, createProject, kindLane, leadMessage, storedProject, ownAgentKind } from "./content.ts";
import type { Ctx } from "./context.ts";
import type { Sql } from "./db.ts";
import { headCursor, tail, type Tailer } from "./events.ts";
import { slidingWindow } from "./ratelimit.ts";
import { setupPrompt } from "./install.ts";
import { ownAgentNeeds, setupUrl } from "./own-agents.ts";
import { postOutsideContext, talksToLead } from "./work.ts";

/** One outside message, in its platform's IDs. */
export interface InboundMessage {
  app: string;
  workspace: string;
  channel: string;
  /** The outside thread: its root message's ID (the message's own for a top-level one). A DM's is its channel. */
  thread: string;
  /** This message's ID, unique in its channel. */
  id: string;
  user: string;
  user_name?: string | null;
  text: string;
  /** The message names the app (an @-mention). */
  mention: boolean;
  /** The message starts a thread (it is not a reply). */
  top_level: boolean;
  /** A direct message to the app: the whole DM, its threads included, is one conversation (ADR 0026). */
  dm?: boolean;
  /** Where people open this message (its permalink): a standing lead's forwarded mention carries it. */
  link?: string | null;
  /** When asked for (`need_history`): the thread's earlier messages, oldest first, taken in as fenced context. */
  history?: { id: string; user: string; user_name?: string | null; text: string }[];
}

/** What the adapter does with an outside message's answer: the core performs nothing on the platform itself. */
export type InboundAnswer =
  | { action: "ignored" | "duplicate" }
  | { action: "posted"; project: string }
  /** `repeat`: the message that started it, sent again (the adapter already said so). */
  | { action: "started"; project: string; title: string; url: string; repeat?: true;
      /** The sender's own agent leads it (ADR 0027) and does not run yet: its machine is not connected (`setup`), or they have not chosen what it runs (`run`). */
      own_agent?: { handle: string; needs: "setup" | "run"; url: string; setup_prompt: string; /** It can run in the cloud instead, where they ask for it at `url`. */ hosting: boolean } }
  /** A standing lead took a mention from outside its home channel: react with `react` on it, and post a one-line
   * reference to it in `home_channel` (the lead's reply lands there). */
  | { action: "forwarded"; project: string; react: string; home_channel: string }
  /** Send the message again with `history`: it starts something in a thread that already has messages. */
  | { action: "need_history" }
  /** The user is not linked: show them, privately, the link to link their account. */
  | { action: "needs_link"; url: string }
  /** Show the user, privately, why nothing happened. */
  | { action: "refused"; text: string };

/** A lead conversation's post to send out: to an instance's outside thread, or (`thread` null) a home channel or a DM. */
export interface OutboxItem {
  message_id: string;
  app: string;
  workspace: string | null;
  channel: string;
  thread: string | null;
  author: string | null;
  author_name: string | null;
  /** Written by the project's lead. */
  lead: boolean;
  /** A system notice (ADR 0026): Mue's own words, `author` null. */
  notice: boolean;
  text: string;
}

/**
 * What an adapter's `send` throws for an item the platform can never take: its outside thread deleted, its channel
 * archived, the app removed from it, a text over the platform's limit. The item is recorded as failed and the outbox
 * moves past it. Any other failure is taken as passing and retried, from that item on.
 */
export class Undeliverable extends Error {}

/**
 * What an adapter's `send` throws when the item's channel must wait (a rate limit, or an answer it does not know yet,
 * backing off): that channel is held, later items to it wait so it keeps its order, other channels go on, and the
 * outbox comes back in `ms`. With a `reason`, the wait is a failure, shown to admins with the item it holds.
 */
export class Later extends Error {
  constructor(readonly ms: number, readonly reason?: string) {
    super(reason ?? `asked to wait ${Math.ceil(ms / 1000)}s`);
  }
}

/** A platform adapter, run in this process. */
export interface Adapter {
  /**
   * Post one item; the platform's ID of the message it became. A failure is retried, from that item on (the whole
   * connector waits: for the network or the platform being down), unless it is `Undeliverable` (the item is recorded
   * as failed and skipped) or `Later` (its channel waits, the others go on).
   */
  send(item: OutboxItem): Promise<string>;
  /** Where a browser signs in to the platform (OIDC) to finish a link through `app`; `state` comes back to `callback`. */
  signInUrl(app: string, state: string, callback: string): Promise<string>;
  /** The account that signed in, from the platform's request to `callback`; null when none did. */
  signedIn(app: string, query: Record<string, string>, callback: string): Promise<{ workspace: string; user: string } | null>;
  /** How far each app's setup is, for admins (`mue connectors`, Ops): the steps left, in order. */
  setup?(app: string): AppSetup | null;
}

/** One app's setup on its platform, as the adapter sees it. */
export interface AppSetup {
  state: string;
  error?: string;
  steps: { step: string; done: boolean; detail: string; url?: string }[];
  /** The app's manifest, while an admin has to create the app by hand from it. */
  manifest?: unknown;
}

const MAX_TEXT = 16_000;
const MAX_HISTORY = 50;
/** Instances one member may start from a chat tool in an hour, across the connector's kinds. */
const INSTANCES_PER_HOUR = 10;
/** Context one outside person may add to one conversation in an hour (this node): past it, more is dropped quietly. */
const CONTEXT_PER_HOUR = 30;
/** Outside messages handled at once on this node (each holds a database connection for its thread's lock). */
const INBOUND_AT_ONCE = 2;
const QUEUE_MAX = 200;
/** How long a message may wait for a slot and its thread's lock together before it is answered 503 (sent again). */
const WAIT_MS = 25_000;
/** How long one send may take before it counts as failed (and is retried). */
const SEND_MS = 30_000;
const RETRY_MS = 30_000;

const busy = (text: string) => new Problem(503, "busy", text);

/**
 * `fn` while holding the advisory lock `key` on a reserved connection's session: no transaction, so no idle or
 * statement timeout of the pool ends the hold part-way (the work writes on other connections). The lock waits up to
 * `waitMs` (its own session timeouts, reset before the connection goes back to the pool); `waitMs` 0 tries once and
 * answers null when it is held elsewhere.
 */
export async function sessionLock<T>(ctx: Ctx, key: string, waitMs: number, fn: () => Promise<T>): Promise<T | null> {
  const lease = await ctx.sql.reserve();
  try {
    if (waitMs <= 0) {
      const [r] = await lease<{ ok: boolean }[]>`select pg_try_advisory_lock(hashtext(${key})) ok`;
      if (!r?.ok) return null;
    } else {
      await lease`select set_config('lock_timeout', ${String(waitMs)}, false), set_config('statement_timeout', ${String(waitMs + 1000)}, false)`;
      await lease`select pg_advisory_lock(hashtext(${key}))`.catch((e: { code?: string }) => {
        throw e.code === "55P03" || e.code === "57014" ? busy("this thread is busy; send it again shortly") : e;
      });
    }
    return await fn();
  } finally {
    await lease.unsafe("select pg_advisory_unlock_all(); reset lock_timeout; reset statement_timeout").catch(() => {});
    lease.release();
  }
}

let inboundBusy = 0;
const inboundQueue: (() => void)[] = [];
/** At most INBOUND_AT_ONCE at a time; one still waiting at its deadline, or arriving to a full line, is answered 503. */
export async function inboundSlot<T>(deadline: number, fn: () => Promise<T>): Promise<T> {
  const late = () => busy("waited too long; send it again shortly");
  if (Date.now() > deadline) throw late();
  if (inboundBusy >= INBOUND_AT_ONCE) {
    if (inboundQueue.length >= QUEUE_MAX) throw busy("too many outside messages waiting; send it again shortly");
    await new Promise<void>((go, fail) => {
      const waiter = () => { clearTimeout(timer); go(); };
      const timer = setTimeout(() => { inboundQueue.splice(inboundQueue.indexOf(waiter), 1); fail(late()); }, deadline - Date.now());
      inboundQueue.push(waiter);
    });
  } else inboundBusy++;
  try {
    return await fn();
  } finally {
    // A finished one hands its slot straight to the next in line.
    const next = inboundQueue.shift();
    if (next) next();
    else inboundBusy--;
  }
}

/**
 * One outside message through connector `name`. Messages of one outside thread are taken one at a time, on any node
 * (`sessionLock`), and each once per app (`connector_messages`), recorded only once something was written for it.
 */
export async function inbound(ctx: Ctx, name: string, m: InboundMessage, waitMs = WAIT_MS): Promise<InboundAnswer> {
  for (const k of ["app", "workspace", "channel", "thread", "id", "user"] as const) {
    if (typeof m[k] !== "string" || !m[k] || m[k].length > 200) throw invalid("bad_field", `${k} is required text of at most 200 characters`, { invalid: [{ path: k, message: "1-200 characters" }] });
  }
  for (const k of ["user_name", "link"] as const) {
    const v = m[k];
    if (v !== undefined && v !== null && (typeof v !== "string" || v.length > 200)) throw invalid("bad_field", `${k} is text of at most 200 characters`, { invalid: [{ path: k, message: "at most 200 characters" }] });
  }
  if (typeof m.text !== "string" || typeof m.mention !== "boolean" || typeof m.top_level !== "boolean" || (m.dm !== undefined && typeof m.dm !== "boolean")) throw invalid("bad_field", "text is text; mention, top_level and dm are true or false");
  if (m.history !== undefined && (!Array.isArray(m.history) || m.history.length > MAX_HISTORY * 2)) throw invalid("bad_field", "history is a list of at most 100 messages");
  const app = (await active(ctx)).connectors.get(name)?.apps.get(m.app);
  if (!app) throw notFound("connector app");
  // A DM is one conversation, whatever thread in it a message is in; only a `dm` app takes DMs.
  if (m.dm) m = { ...m, thread: m.channel };
  if (m.dm && !app.dm) return { action: "ignored" };
  // Most channel messages start nothing and reach no lead: answered here, with a redelivery, without a slot or a lock.
  if (await taken(ctx.sql, name, m.app, m, m.id)) return again(ctx, name, app, m);
  if (!m.mention && !m.dm && (app.kind ? !(await linked(ctx.sql, name, m)) && !(m.top_level && app.new_threads[m.channel]) : m.channel !== app.home_channel)) return { action: "ignored" };
  const deadline = Date.now() + waitMs;
  const key = m.dm ? dmKey(name, m.app, m) : `connector:${name}:${m.app}:${m.workspace}:${m.channel}:${m.thread}`;
  return inboundSlot(deadline, async () => (await sessionLock(ctx, key, Math.max(1, deadline - Date.now()), () => take(ctx, name, app, m)))!);
}

/** The lock of a DM's one conversation: its messages and `/mue new` take turns. */
const dmKey = (name: string, app: string, m: { workspace: string; channel: string }) => `connector:${name}:${app}:${m.workspace}:${m.channel}:${m.channel}`;

/** A message taken in already, sent again: the one that started its thread's instance is answered as it was. */
async function again(ctx: Ctx, name: string, app: ConnectorApp, m: InboundMessage): Promise<InboundAnswer> {
  const link = app.kind ? await linkOf(ctx.sql, name, app, m) : null;
  return link?.startedBy === m.id ? { ...started(ctx, link), repeat: true } : { action: "duplicate" };
}

const started = (ctx: Ctx, p: { slug: string; title: string }) =>
  ({ action: "started", project: p.slug, title: p.title, url: `${ctx.publicUrl}/projects?p=${encodeURIComponent(p.slug)}` }) as const;

/** `started`, saying what the sender must still do when their own agent leads it (ADR 0027). */
async function startedFor(ctx: Ctx, app: ConnectorApp & { kind: string }, actor: Actor, p: { slug: string; title: string }) {
  const snap = await active(ctx);
  const agent = ownAgentKind(snap, app.kind) ? ownAgentOf(snap, actor.memberId) : undefined;
  const needs = agent ? await ownAgentNeeds(ctx, agent.id) : null;
  return { ...started(ctx, p), ...(agent && needs ? { own_agent: { handle: agent.handle, needs, url: setupUrl(ctx), setup_prompt: setupPrompt(ctx.publicUrl), hosting: !!hostedOn(snap) } } : {}) };
}

/** A linked outside user acting as their member through connector `name`: at member rank, `via` it. */
const connectorActor = (memberId: string, name: string): Actor => ({ memberId, sessionKind: "connector", via: name });

/** An answer, and whether anything was written for it: then the message counts as taken in. */
type Taken = InboundAnswer & { wrote?: boolean };

/** Under the thread's lock: what the message does, recorded as taken once anything was written for it. */
async function take(ctx: Ctx, name: string, app: ConnectorApp, m: InboundMessage): Promise<InboundAnswer> {
  if (await taken(ctx.sql, name, app.name, m, m.id)) return again(ctx, name, app, m);
  const member = await linkedMember(ctx.sql, name, m.workspace, m.user);
  const actor = member ? connectorActor(member, name) : null;
  const { wrote, ...answer } = app.kind !== undefined ? await toKind(ctx, name, app, m, actor) : await toStanding(ctx, name, app, m, actor);
  if (wrote) await ctx.sql`insert into connector_messages (connector, app, workspace, channel, external_id, direction) values (${name}, ${app.name}, ${m.workspace}, ${m.channel}, ${m.id}, 'in') on conflict do nothing`;
  // A refusal is said only to a message that names the app (a DM always does); other chat is answered with silence.
  return answer.action === "refused" && !m.mention && !m.dm ? { action: "ignored" } : answer;
}

/** A kind's app: a linked thread is its instance's conversation; a mention elsewhere (or a watched new thread) starts one. */
async function toKind(ctx: Ctx, name: string, app: ConnectorApp & { kind: string }, m: InboundMessage, actor: Actor | null): Promise<Taken> {
  const text = m.text.slice(0, MAX_TEXT);
  if (m.dm) return toDm(ctx, name, app, m, actor, text);
  const link = await linkOf(ctx.sql, name, app, m);
  if (link) {
    // Concluded or retired: kept, and its thread takes nothing more (a new outside thread starts a new instance).
    if (link.paused) return { action: "refused", text: "This conversation's project has ended in Mue: start a new thread to start a new one." };
    // The message that started this instance, not recorded yet: its start was cut short after the link; it resumes.
    if (link.startedBy === m.id && actor) {
      if (!m.top_level && m.history === undefined) return { action: "need_history" };
      await takeHistory(ctx, name, link.slug, m);
      return { ...(await startedFor(ctx, app, actor, link)), wrote: true };
    }
    const out = await post(ctx, name, link.slug, actor, m, text);
    return !actor && m.mention ? { ...(await offerLink(ctx, name, m)), wrote: !!out.wrote } : out;
  }
  // A mention starts one, or a new thread in a channel the app watches for them; only a linked member's. An unlinked
  // one who asked is shown how to link, privately.
  if (!m.mention && !(m.top_level && app.new_threads[m.channel])) return { action: "ignored" };
  if (!actor) return m.mention ? offerLink(ctx, name, m) : { action: "ignored" };
  const refusal = await mayStart(ctx, actor, app.kind);
  if (refusal) return { action: "refused", text: refusal };
  if (!m.top_level && m.history === undefined) return { action: "need_history" };
  return startInstance(ctx, name, app, m, actor, text);
}

/**
 * A direct message to a `dm` kind app (ADR 0026): it goes to the sender's own live instance of the kind, the one linked
 * to this DM. The first DM starts it (no history to take in), and so does the first after it ended (concluded, retired,
 * or another member's since the account was linked again): the DM is then linked to the new one, the old link kept.
 */
async function toDm(ctx: Ctx, name: string, app: ConnectorApp & { kind: string }, m: InboundMessage, actor: Actor | null, text: string): Promise<Taken> {
  if (!actor) return offerLink(ctx, name, m);
  const link = await linkOf(ctx.sql, name, app, m);
  if (link && !link.paused && link.owner === actor.memberId) {
    // The message that started it, not recorded yet: its start was cut short after the link; it resumes.
    if (link.startedBy === m.id) return { ...(await startedFor(ctx, app, actor, link)), wrote: true };
    return post(ctx, name, link.slug, actor, m, text);
  }
  const refusal = await mayStart(ctx, actor, app.kind);
  if (refusal) return { action: "refused", text: refusal };
  return startInstance(ctx, name, app, m, actor, text);
}

/** How long `/mue new` waits for the DM's lock: a chat tool wants its answer in 3 s. */
const COMMAND_MS = 2_000;
const NO_DM = "`/mue new` ends your conversation in a direct message to an assistant app, and your next message there starts a new one. You have none running here.";

/**
 * `/mue new` in a DM to a `dm` kind app (ADR 0026): the sender's own live instance there is concluded, so the next DM
 * starts a new one. Under the DM's lock, like its messages. The DM says whose conversation it is, not the app that got
 * the command: Slack hands `/mue` to whichever app was installed last. The answer is said privately.
 */
export async function newDmConversation(ctx: Ctx, name: string, c: { workspace: string; channel: string; user: string }): Promise<string> {
  const member = await linkedMember(ctx.sql, name, c.workspace, c.user);
  if (!member) return "Link your account first: `/mue link`.";
  const [at] = await ctx.sql<{ app: string }[]>`
    select app from connector_threads where connector = ${name} and workspace = ${c.workspace} and channel = ${c.channel} and dm_user = ${c.user}
    order by created_at desc limit 1`;
  const app = at && (await active(ctx)).connectors.get(name)?.apps.get(at.app);
  if (!app?.kind || !app.dm) return NO_DM;
  const deadline = Date.now() + COMMAND_MS;
  try {
    return (await inboundSlot(deadline, () => sessionLock(ctx, dmKey(name, app.name, c), Math.max(1, deadline - Date.now()), async () => {
      const link = await linkOf(ctx.sql, name, app, { workspace: c.workspace, channel: c.channel, thread: c.channel, dm: true });
      if (!link || link.paused || link.owner !== member) return NO_DM;
      // The one conclusion a chat tool asks for (a message never concludes): the member's own (`ownerOnly`), in their own
      // DM, by a command the platform signed. Recorded `via` the connector, so it is not sent back.
      await concludeProject(ctx, { memberId: member, sessionKind: "system", via: name }, link.slug, { ownerOnly: true });
      return `Concluded ${link.title}. Your next message here starts a new conversation.`;
    })))!;
  } catch (e) {
    if (!(e instanceof Problem)) throw e;
    if (e.code === "busy") return "I am still taking in your last message: send `/mue new` again in a moment.";
    return e.status === 403 || e.code === "already_concluded" ? NO_DM : "Mue could not end this conversation: ask in Mue, or an admin.";
  }
}

/**
 * A standing project's app. In its home channel every message mirrors into the lead conversation (a linked member's as
 * theirs, anyone else's as context). Elsewhere only a linked member's mention reaches the lead: forwarded, with the
 * thread's earlier messages as context; the adapter reacts on it and posts a reference to it in the home channel.
 */
async function toStanding(ctx: Ctx, name: string, app: ConnectorApp & { project: string }, m: InboundMessage, actor: Actor | null): Promise<Taken> {
  const text = m.text.slice(0, MAX_TEXT);
  const p = await storedProject(ctx.sql, app.project);
  if (!p || p.kind || p.kind_of || p.retired || p.concluded_at) return { action: "refused", text: `This app's project (${app.project}) is not running in Mue.` };
  if (m.channel === app.home_channel) {
    const out = await post(ctx, name, app.project, actor, m, text);
    return !actor && m.mention ? { ...(await offerLink(ctx, name, m)), wrote: !!out.wrote } : out;
  }
  if (!m.mention) return { action: "ignored" };
  // Nothing reaches the lead or the home channel for an unlinked user: only the private link prompt.
  if (!actor) return offerLink(ctx, name, m);
  const refusal = await mayDirect(ctx, actor, app.project);
  if (refusal) return { action: "refused", text: refusal };
  if (!m.top_level && m.history === undefined) return { action: "need_history" };
  await takeHistory(ctx, name, app.project, m);
  const asked = `\n\n_Asked ${m.link ? `in ${m.link}` : `in channel ${m.channel}`}._`;
  const out = await post(ctx, name, app.project, actor, m, text.slice(0, MAX_TEXT - asked.length) + asked);
  return out.action === "posted" ? { action: "forwarded", project: app.project, react: app.reaction_emoji, home_channel: app.home_channel, wrote: true } : out;
}

/** Why `actor` may not talk to a project's lead (ADR 0009: read and post in its lead thread's channel), or null. */
async function mayDirect(ctx: Ctx, actor: Actor, slug: string): Promise<string | null> {
  const snap = await active(ctx);
  const [p] = await ctx.sql<{ channel_id: string | null }[]>`
    select t.channel_id from projects p join threads t on t.id = p.lead_thread_id where p.repo = 'workspace' and p.slug = ${slug}`;
  return directIn(snap, actor, p?.channel_id ? snap.channels.get(p.channel_id) : undefined);
}

/** Why `actor` may not start an instance of a kind: they may not talk where its instances' lead does, or null. */
async function mayStart(ctx: Ctx, actor: Actor, kind: string): Promise<string | null> {
  const snap = await active(ctx);
  const { lane, lost } = await kindLane(ctx, snap, kind);
  if (lost) return "The channel in Mue where these conversations go is not available any more: an admin must choose another for this app's kind.";
  return directIn(snap, actor, lane);
}

function directIn(snap: Snapshot, actor: Actor, ch: Channel | undefined): string | null {
  if (!ch) return "This lead has no conversation in Mue yet.";
  if (!can(snap, actor, "read", ch) || !talksToLead(snap, actor, ch)) return `You may not talk to this lead in Mue${can(snap, actor, "read", ch) ? ` (#${ch.path})` : ""}: an admin of its channel can let you.`;
  return null;
}

async function offerLink(ctx: Ctx, name: string, m: InboundMessage): Promise<InboundAnswer> {
  const url = await linkCode(ctx, name, m);
  return url ? { action: "needs_link", url } : { action: "refused", text: "You already have links to link your account: use one I sent you, or wait 15 minutes for a new one." };
}

/**
 * A new instance of the app's kind for this outside thread, owned by the member who asked; linked first, then its
 * history. In a DM the instance is the message's own (`thread` is the message that started it): the DM has had others.
 */
async function startInstance(ctx: Ctx, name: string, app: ConnectorApp & { kind: string }, m: InboundMessage, actor: Actor, text: string): Promise<Taken> {
  const [n] = await ctx.sql<{ n: number }[]>`
    select count(*)::int n from connector_threads ct join projects p on p.id = ct.project_id
    where ct.connector = ${name} and p.owner_id = ${actor.memberId} and ct.created_at > now() - interval '1 hour'`;
  if ((n?.n ?? 0) >= INSTANCES_PER_HOUR) return { action: "refused", text: `You started ${INSTANCES_PER_HOUR} of these in the last hour: ${m.dm ? "" : "talk to me in one of those threads, or "}wait a little.` };
  const goal = `${text.trim() || "(no text)"}\n\n_Started from ${name} by ${m.user_name ?? m.user}._`;
  // One outside thread, one slug (from the thread alone): a retry after a start cut short before the link finds the
  // instance it made instead of making a second.
  const thread = m.dm ? m.id : m.thread;
  const slug = `${app.kind.slice(0, 40).replace(/-+$/, "")}-${sha256(`${name}:${app.name}:${m.workspace}:${m.channel}:${thread}`).slice(0, 12)}`;
  let title: string;
  try {
    title = (await createProject(ctx, actor, { kind: app.kind, goal, slug })).title;
  } catch (e) {
    if (!(e instanceof Problem) || e.code !== "project_exists") return refused(e);
    // Only this thread's own earlier attempt: of this kind, this member's, live, linked to no thread. Anyone who
    // guessed the slug and made a project there gets nothing.
    const p = await storedProject(ctx.sql, slug);
    const [other] = p ? await ctx.sql`select 1 from connector_threads where project_id = ${p.id}` : [];
    if (!p || p.kind_of !== app.kind || p.owner_id !== actor.memberId || p.retired || p.concluded_at || other) return refused(e);
    title = p.title;
  }
  await ctx.sql`insert into connector_threads (connector, app, workspace, channel, thread, project_id, started_by, dm_user)
                select ${name}, ${app.name}, ${m.workspace}, ${m.channel}, ${thread}, id, ${m.id}, ${m.dm ? m.user : null} from projects where repo = 'workspace' and slug = ${slug}
                on conflict do nothing`;
  await takeHistory(ctx, name, slug, m);
  return { ...(await startedFor(ctx, app, actor, { slug, title })), wrote: true };
}

/** One message to a lead conversation: a linked member's as theirs, anyone else's as fenced context. */
async function post(ctx: Ctx, name: string, slug: string, actor: Actor | null, m: InboundMessage, text: string): Promise<Taken> {
  if (!text.trim()) return { action: "ignored" };
  const who = m.user_name ?? m.user;
  if (actor) {
    try {
      await leadMessage(ctx, actor, slug, text);
      return { action: "posted", project: slug, wrote: true };
    } catch (e) {
      // A linked member who may not talk to this lead: their words are kept as context, and they are told why.
      if (!(e instanceof Problem) || (e.status !== 403 && e.status !== 404)) return refused(e);
      const wrote = await context(ctx, name, slug, m, `${who} (${name}, linked, may not talk to this lead): ${text}`);
      return { action: "refused", text: e.code === "not_your_agent" ? "This is another person's own assistant: from chat, only they can direct it." : (await mayDirect(ctx, actor, slug)) ?? "You may not talk to this lead in Mue.", wrote };
    }
  }
  return (await context(ctx, name, slug, m, `${who} (${name}, not linked to Mue): ${text}`)) ? { action: "posted", project: slug, wrote: true } : { action: "ignored" };
}

const contextHits = slidingWindow(3_600_000);

/** Fenced untrusted context in a project's lead conversation, at most CONTEXT_PER_HOUR per outside person; false if not. */
async function context(ctx: Ctx, name: string, slug: string, who: { workspace: string; user: string }, text: string, limited = true): Promise<boolean> {
  const p = await storedProject(ctx.sql, slug);
  if (!p?.lead_thread_id) return false;
  const key = `${p.lead_thread_id}:${name}:${who.workspace}:${who.user}`;
  if (limited && contextHits.count(key) >= CONTEXT_PER_HOUR) return false;
  if (limited) contextHits.record(key);
  await postOutsideContext(ctx, p.lead_thread_id, text.slice(0, MAX_TEXT), name);
  return true;
}

/** The thread's earlier messages, not taken in yet, as one fenced context post; each then counts as taken in. */
async function takeHistory(ctx: Ctx, name: string, slug: string, m: InboundMessage): Promise<void> {
  const fresh = [];
  for (const h of (m.history ?? []).slice(-MAX_HISTORY)) {
    if (!h || typeof h.id !== "string" || h.id.length > 200 || typeof h.user !== "string" || h.user.length > 200 || typeof h.text !== "string" || h.id === m.id) continue;
    if (!(await taken(ctx.sql, name, m.app, m, h.id))) fresh.push(h);
  }
  if (!fresh.length) return;
  const lines = fresh.map((h) => `${typeof h.user_name === "string" ? h.user_name.slice(0, 200) : h.user}: ${h.text.slice(0, 2000)}`);
  await context(ctx, name, slug, m, `Earlier in this ${name} thread:\n${lines.join("\n")}`.slice(0, MAX_TEXT), false);
  for (const h of fresh) {
    await ctx.sql`insert into connector_messages (connector, app, workspace, channel, external_id, direction) values (${name}, ${m.app}, ${m.workspace}, ${m.channel}, ${h.id}, 'in') on conflict do nothing`;
  }
}

/** A refusal's text for the outside user: the problem's own wording for a person, never the server's. */
function refused(e: unknown): InboundAnswer {
  if (!(e instanceof Problem)) throw e;
  return { action: "refused", text: typeof e.extra["ui"] === "string" ? e.extra["ui"] : "Ask in Mue, or an admin." };
}

async function taken(q: Sql, name: string, app: string, m: { workspace: string; channel: string }, id: string): Promise<boolean> {
  const [r] = await q`select 1 from connector_messages
                      where connector = ${name} and app = ${app} and workspace = ${m.workspace} and channel = ${m.channel} and external_id = ${id} and direction = 'in'`;
  return !!r;
}

async function linked(q: Sql, name: string, m: InboundMessage): Promise<boolean> {
  const [r] = await q`select 1 from connector_threads where connector = ${name} and app = ${m.app} and workspace = ${m.workspace} and channel = ${m.channel} and thread = ${m.thread}`;
  return !!r;
}

export async function linkedMember(q: Sql, name: string, workspace: string, user: string): Promise<string | null> {
  const [r] = await q<{ member_id: string }[]>`
    select i.member_id from connector_identities i join members m on m.id = i.member_id
    where i.connector = ${name} and i.workspace = ${workspace} and i.external_user = ${user} and m.disabled_at is null`;
  return r?.member_id ?? null;
}

/**
 * The instance an outside thread is linked to for this app; for a DM, its newest link, live or not: an older instance
 * reopened in Mue does not take the DM back. A link to an instance of another kind (the app was bound to another kind
 * since) is dropped: the thread is free to start one of this app's kind.
 */
async function linkOf(q: Sql, name: string, app: ConnectorApp, m: Pick<InboundMessage, "workspace" | "channel" | "thread" | "dm">): Promise<{ slug: string; title: string; paused: boolean; owner: string | null; startedBy: string | null } | null> {
  const [r] = await q<{ thread: string; slug: string; title: string; paused: boolean; owner_id: string | null; kind_of: string | null; started_by: string | null }[]>`
    select ct.thread, p.slug, p.title, p.paused, p.owner_id, p.kind_of, ct.started_by from connector_threads ct join projects p on p.id = ct.project_id
    where ct.connector = ${name} and ct.app = ${app.name} and ct.workspace = ${m.workspace} and ct.channel = ${m.channel}
      and ${m.dm ? q`ct.dm_user is not null` : q`ct.thread = ${m.thread}`}
    order by ct.created_at desc limit 1`;
  if (!r) return null;
  if (r.kind_of !== app.kind) {
    await q`delete from connector_threads where connector = ${name} and app = ${app.name} and workspace = ${m.workspace} and channel = ${m.channel} and thread = ${r.thread}`;
    return null;
  }
  return { slug: r.slug, title: r.title, paused: r.paused, owner: r.owner_id, startedBy: r.started_by };
}

// ---- outbound -------------------------------------------------------------------------------------------------

/** A lead conversation's post, with the linked outside thread its project has (an instance's), if any. */
interface Candidate {
  id: string; author_id: string | null; body: string; slug: string; kind_of: string | null; lead_id: string | null;
  app: string | null; workspace: string | null; channel: string | null; thread: string | null; dm: boolean; notice: boolean;
}

/**
 * What goes out through `name` among `ids`, messages in lead conversations: a member's post (a person's or a lead's) that
 * did not come in through this connector, or a system notice (ADR 0026); not sent already; from a DM's instance only while
 * the account whose DM it is is linked to the instance's owner, and only what was written before the DM went on to a
 * newer instance; and written while the project was running, decided by when
 * the post was written against the project's last conclude/reopen and retire/restore events before it, never by its
 * state when the outbox reads it: the answer does not depend on when, or whether, a poll ran in between (ADR 0016).
 */
async function candidates(q: Sql, name: string, ids: string[]): Promise<Map<string, Candidate>> {
  const last = (kinds: string[]) => q`coalesce((select e.kind from events e where e.kind = any(${kinds}) and e.payload->>'project_id' = p.id
                                       and e.created_at < m.created_at order by e.created_at desc, e.id desc limit 1), '')`;
  const rows = await q<Candidate[]>`
    select m.id, m.author_id, m.body, p.slug, p.kind_of, p.lead_id, ct.app, ct.workspace, ct.channel, ct.thread,
           ct.dm_user is not null dm, m.kind = 'notice' notice
    from messages m join projects p on p.repo = 'workspace' and p.lead_thread_id = m.thread_id
      left join connector_threads ct on ct.project_id = p.id and ct.connector = ${name}
    where m.id = any(${ids}) and ((m.kind = 'post' and m.author_kind = 'member' and m.via is distinct from ${name}) or m.kind = 'notice')
      and (ct.dm_user is null or exists (select 1 from connector_identities i join members o on o.id = i.member_id
             where i.connector = ct.connector and i.workspace = ct.workspace and i.external_user = ct.dm_user and i.member_id = p.owner_id and o.disabled_at is null))
      and (ct.dm_user is null or not exists (select 1 from connector_threads newer
             where newer.connector = ct.connector and newer.app = ct.app and newer.workspace = ct.workspace and newer.channel = ct.channel
               and newer.dm_user is not null and newer.created_at > ct.created_at and newer.created_at < m.created_at))
      and not exists (select 1 from connector_messages o where o.connector = ${name} and o.message_id = m.id and o.direction = 'out')
      and ${last(["project.concluded", "project.reopened"])} <> 'project.concluded'
      and ${last(["project.retired", "project.restored"])} <> 'project.retired'`;
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Where a post or notice goes: an instance's to its linked outside thread (through the app of its kind), or its DM's top
 * level while the app takes DMs; a standing lead's to its home channel.
 */
function route(c: Connector, r: Candidate): Pick<OutboxItem, "app" | "workspace" | "channel" | "thread"> | null {
  const a = r.app ? c.apps.get(r.app) : undefined;
  if (r.dm && !a?.dm) return null;
  if (a?.kind && a.kind === r.kind_of) return { app: a.name, workspace: r.workspace, channel: r.channel!, thread: r.dm ? null : r.thread };
  const s = [...c.apps.values()].find((x) => x.project === r.slug);
  return s?.project ? { app: s.name, workspace: null, channel: s.home_channel, thread: null } : null;
}

const errorText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 200);

const deadline = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_, fail) => setTimeout(() => fail(new Error(`no answer within ${ms / 1000}s`)), ms).unref?.())]);

/** Events one drain reads (20 pages of 500); more behind them are read by the next drain, started at once. */
const PAGE = 500;
const PAGES = 20;

/**
 * The connectors' adapters run in this process, and their outboxes: each reads the event tail past its cursor (from
 * where it first ran: nothing is backfilled) and sends what goes out, one connector at a time on any node. A send that
 * fails leaves the cursor before it, so it is sent again (at least once); a sent one is recorded, so never twice. One
 * the adapter calls `Undeliverable` is recorded with its error and passed, so it never holds back what follows. One
 * it calls `Later` joins its channel's line (`connector_held`) and the cursor moves past it: the line goes out first,
 * in order, once the channel may post again, and the channel's new posts join it until then.
 */
export class ConnectorCore {
  private readonly adapters = new Map<string, Adapter>();
  private readonly draining = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  /** One wake-up per connector, at the earliest time it was asked to come back. */
  private readonly wakes = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly ctx: Ctx) {}

  register(name: string, adapter: Adapter): () => void {
    this.adapters.set(name, adapter);
    void this.drain(name);
    return () => this.adapters.delete(name);
  }

  adapter(name: string): Adapter | undefined {
    return this.adapters.get(name);
  }

  inbound(name: string, m: InboundMessage, waitMs?: number): Promise<InboundAnswer> {
    return inbound(this.ctx, name, m, waitMs);
  }

  /**
   * Drain every adapter's outbox whenever a message is posted anywhere. A connector configured while the server runs
   * starts its cursor at the activation, so the post that first drains it is sent, not skipped. Batches in order: a
   * seed is in place before a later batch drains.
   */
  attach(tailer: Tailer): () => void {
    return tailer.subscribe((events) => {
      this.following = this.following.then(() => this.seed(events)).catch(() => {}).then(() => {
        if (events.some((e) => e.kind === "message.posted")) for (const name of this.adapters.keys()) void this.drain(name);
      });
    });
  }

  private following: Promise<void> = Promise.resolve();

  /** At a configuration's activation: each configured connector with no cursor yet starts from that event. */
  private async seed(events: { kind: string; xid: string; id: number }[]): Promise<void> {
    const at = events.findLast((e) => e.kind === "config.activated");
    if (!at) return;
    const configured = (await active(this.ctx)).connectors;
    for (const name of this.adapters.keys()) {
      if (!configured.has(name)) continue;
      await this.ctx.sql`insert into connectors (name, cursor_xid, cursor_id) values (${name}, ${at.xid}::xid8, ${at.id})
                         on conflict (name) do update set cursor_xid = excluded.cursor_xid, cursor_id = excluded.cursor_id where connectors.cursor_xid is null`;
    }
  }

  /** Send what is due through `name`; a drain asked for while one runs runs again after it. */
  drain(name: string): Promise<void> {
    const running = this.draining.get(name);
    if (running) {
      this.again.add(name);
      return running;
    }
    const run = (async () => {
      do {
        this.again.delete(name);
        const adapter = this.adapters.get(name);
        if (!adapter) return;
        try {
          await sessionLock(this.ctx, `connector-outbox:${name}`, 0, () => this.drainOnce(name, adapter));
        } catch (e) {
          await this.failed(name, e).catch(() => {});
          this.wakeIn(name, RETRY_MS);
          return;
        }
      } while (this.again.has(name));
    })().finally(() => this.draining.delete(name));
    this.draining.set(name, run);
    return run;
  }

  /** Drain `name` again in `ms`, unless a wake-up comes sooner already: never more than one timer per connector. */
  private wakeIn(name: string, ms: number): void {
    const at = Date.now() + ms;
    const w = this.wakes.get(name);
    if (w && w.at <= at) return;
    if (w) clearTimeout(w.timer);
    const timer = setTimeout(() => {
      this.wakes.delete(name);
      void this.drain(name);
    }, ms);
    timer.unref?.();
    this.wakes.set(name, { at, timer });
  }

  private async drainOnce(name: string, adapter: Adapter): Promise<void> {
    const { ctx } = this;
    const c = (await active(ctx)).connectors.get(name);
    if (!c) return;
    await ctx.sql`insert into connectors (name) values (${name}) on conflict do nothing`;
    const [row] = await ctx.sql<{ cursor_xid: string | null; cursor_id: string | null }[]>`select cursor_xid::text, cursor_id from connectors where name = ${name}`;
    let at = row?.cursor_xid ? { xid: row.cursor_xid, id: Number(row.cursor_id) } : await headCursor(ctx.sql);
    const save = () => ctx.sql`update connectors set cursor_xid = ${at.xid}::xid8, cursor_id = ${at.id} where name = ${name}`;
    if (!row?.cursor_xid) await save();
    const snap = await active(ctx);
    let undeliverable = false;
    let wait = Infinity;
    // Lines (`app:channel`) that wait: a channel asked to wait in this drain, or one whose earlier posts still wait.
    const held = new Set<string>();
    const lineOf = (to: { app: string; channel: string }) => `${to.app}:${to.channel}`;
    /** One post sent and recorded (or recorded as failed); false when its channel was asked to wait. */
    const send = async (r: Candidate, to: NonNullable<ReturnType<typeof route>>): Promise<boolean> => {
      const who = r.author_id ? snap.members.get(r.author_id) : undefined;
      const sent = await deadline(adapter.send({ message_id: r.id, ...to, author: who?.handle ?? null, author_name: who?.name ?? who?.handle ?? null, lead: !!r.author_id && r.author_id === r.lead_id, notice: r.notice, text: r.body }), SEND_MS)
        .then((external) => ({ external: String(external), error: null }), (err: unknown) => {
          if (err instanceof Later) return { later: err.ms, reason: err.reason };
          if (!(err instanceof Undeliverable)) throw err;
          return { external: `failed:${r.id}`, error: errorText(err) };
        });
      if ("later" in sent) {
        // A failure that holds this line only: shown with the post it holds, until that post leaves the line.
        if (sent.reason) await this.failed(name, sent.reason, r.id, true);
        held.add(lineOf(to));
        wait = Math.min(wait, sent.later);
        return false;
      }
      await ctx.sql`insert into connector_messages (connector, app, workspace, channel, external_id, message_id, direction, error)
                    values (${name}, ${to.app}, ${to.workspace ?? ""}, ${to.channel}, ${sent.external}, ${r.id}, 'out', ${sent.error}) on conflict do nothing`;
      if (sent.error !== null) {
        undeliverable = true;
        await this.failed(name, sent.error, r.id);
      }
      return true;
    };
    try {
      // The lines first, oldest first. Each post leaves its line once recorded (or no longer due); a line asked to
      // wait keeps the rest of it, in order, for a later drain.
      for (;;) {
        const lines = await ctx.sql<{ message_id: string; app: string; channel: string }[]>`
          select message_id, app, channel from connector_held
          where connector = ${name} and not ((app || ':' || channel) = any(${[...held]}::text[])) order by xid, event_id limit ${PAGE}`;
        if (!lines.length) break;
        const due = await candidates(ctx.sql, name, lines.map((l) => l.message_id));
        for (const l of lines) {
          if (held.has(lineOf(l))) continue;
          const r = due.get(l.message_id);
          const to = r && route(c, r);
          if (r && to && !(await send(r, to))) {
            held.add(lineOf(l));
            continue;
          }
          await ctx.sql`delete from connector_held where connector = ${name} and message_id = ${l.message_id}`;
        }
      }
      // Then the tail past the cursor. A post to a waiting line joins it; the cursor moves past it either way.
      for (let page = 0; page < PAGES; page++) {
        const events = await tail(ctx.sql, at, PAGE);
        if (!events.length) break;
        const ids = events.filter((e) => e.kind === "message.posted").map((e) => String(e.payload?.["message_id"] ?? ""));
        const due = ids.length ? await candidates(ctx.sql, name, ids) : new Map<string, Candidate>();
        for (const e of events) {
          const r = e.kind === "message.posted" ? due.get(String(e.payload?.["message_id"] ?? "")) : undefined;
          const to = r && route(c, r);
          if (r && to && (held.has(lineOf(to)) || !(await send(r, to)))) {
            await ctx.sql`insert into connector_held (connector, message_id, app, channel, xid, event_id)
                          values (${name}, ${r.id}, ${to.app}, ${to.channel}, ${e.xid}::xid8, ${e.id}) on conflict do nothing`;
          }
          at = { xid: e.xid, id: e.id };
        }
        await save();
        if (events.length < PAGE) break;
        // A full window read: the next drain goes on from here at once.
        if (page === PAGES - 1) this.again.add(name);
      }
      // A passing failure is over once a drain gets through, and a line's once its post left the line; an undeliverable
      // post stays shown until the next failure.
      if (!undeliverable) await ctx.sql`update connectors c set status = status - 'last_send_error' where name = ${name} and status->'last_send_error' is not null
        and (status->'last_send_error'->>'message_id' is null or (status->'last_send_error'->>'held' = 'true'
          and not exists (select 1 from connector_held h where h.connector = c.name and h.message_id = c.status->'last_send_error'->>'message_id')))`;
    } finally {
      // Up to the last event handled: a failed send is the next one read.
      await save();
      if (wait < Infinity) this.wakeIn(name, Math.min(Math.max(wait, 1000), 15 * 60_000));
    }
  }

  /** The connector's last failed send, for admins (`mue connectors`, Ops): `message_id` when it was one post's (`held`: its line waits). */
  private async failed(name: string, e: unknown, messageId?: string, held = false): Promise<void> {
    const last_send_error = { at: new Date().toISOString(), error: typeof e === "string" ? e : errorText(e), ...(messageId ? { message_id: messageId } : {}), ...(held ? { held } : {}) };
    await this.ctx.sql`update connectors set status = coalesce(status, '{}'::jsonb) || ${this.ctx.sql.json({ last_send_error })} where name = ${name}`;
  }

  /** Whether `name` has an adapter running here. */
  has(name: string): boolean {
    return this.adapters.has(name);
  }
}

/** Forget what deduplication no longer needs (30 days) and spent link codes. From the ops tick. */
export async function pruneConnectors(ctx: Ctx): Promise<void> {
  await ctx.sql`delete from connector_messages where created_at < now() - interval '30 days'`;
  await ctx.sql`delete from connector_link_codes where expires_at < now() - interval '1 day'`;
}

/** Every configured connector, whether its adapter runs here, its apps and what they are bound to (`mue connectors`): admins. */
export async function listConnectors(ctx: Ctx, actor: Actor, core?: ConnectorCore) {
  const snap = await active(ctx);
  if (!adminInOwnSession(snap, actor)) throw refuse(snap, actor, "admins see connectors, from their own session");
  const rows = await ctx.sql<{ name: string; status: { last_send_error?: { at: string; error: string; message_id?: string; held?: boolean } } | null; links: number; threads: number }[]>`
    select n.name, c.status,
           (select count(*)::int from connector_identities i where i.connector = n.name) links,
           (select count(*)::int from connector_threads t where t.connector = n.name) threads
    from unnest(${[...snap.connectors.keys()]}::text[]) n(name) left join connectors c on c.name = n.name`;
  return [...snap.connectors.values()].map((c) => {
    const r = rows.find((x) => x.name === c.name);
    return {
      name: c.name, adapter: core?.has(c.name) ? "running" : "none", links: r?.links ?? 0, threads: r?.threads ?? 0, last_send_error: r?.status?.last_send_error ?? null,
      apps: [...c.apps.values()].map((a) => ({
        ...(a.kind
          ? { name: a.name, kind: a.kind, dm: a.dm, watched_channels: Object.entries(a.new_threads).map(([channel, new_threads]) => ({ channel, new_threads })) }
          : { name: a.name, project: a.project, home_channel: a.home_channel, reaction_emoji: a.reaction_emoji }),
        setup: core?.adapter(c.name)?.setup?.(a.name) ?? null,
      })),
    };
  });
}
