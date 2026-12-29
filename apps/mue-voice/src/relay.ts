// The relay: the voice agent's tools as webhooks, acting in Mue as the member. The agent talks; the relay decides
// what may happen. Every call gets a session the LLM never sees (a `secret__` dynamic variable, sent back as a tool
// header): an outbound call to the member's number starts trusted; an inbound one needs their caller ID and then their
// spoken PIN; nothing else runs. Wrong PINs add up across calls and restarts: after PIN_TRIES, calls in are off.
// The phone line is optional (config.ts): without it, every call and tool webhook is refused.
import { randomBytes } from "node:crypto";
import { SECRET_HEADER, SESSION_HEADER, SIGNATURE_HEADER, sameSecret, signatureOf, signedBy } from "./auth.ts";
import { readText } from "./body.ts";
import type { Config, PhoneLine } from "./config.ts";
import { type AskRefusal, type Hub, matchOption } from "./hub.ts";
import { type Me, MueError, type Preview } from "./mue.ts";
import { type Item, markHeard } from "./news.ts";
import { callEvent, type CallEvent } from "./provider/elevenlabs.ts";
import { affirmative, brief, speakable } from "./speak.ts";

/** The tag on every spoken post, so a lead knows it may be misheard and asks back. */
export const SPOKEN_TAG = "_(Spoken by phone and transcribed; it may be misheard.)_";
/** How long a read-back's nonce lives. */
export const NONCE_MS = 2 * 60_000;
/** Items per briefing page: the agent reads them, then asks for the next page, which marks these heard. */
export const PAGE = 3;
/** The dynamic variable holding the call's session; `secret__` keeps it away from the LLM. */
export const SESSION_VAR = "secret__mue_session";
/** Wrong PINs within PIN_WINDOW_MS, over any number of calls, that turn calls in off until `bun run unlock`. */
export const PIN_TRIES = 3;
export const PIN_WINDOW_MS = 24 * 3_600_000;
/** The largest tool or call-start webhook taken: a few arguments, the longest a spoken message. */
export const TOOL_MAX_BYTES = 256 * 1024;
/**
 * The largest post-call webhook taken: a 30-minute call's transcript with its tool results. Its signature covers the
 * body, so anyone can make the hub read this much; nobody more.
 */
export const EVENT_MAX_BYTES = 4 * 1024 * 1024;

type CallState = "pin" | "ok" | "refused";
interface Session {
  token: string;
  direction: "inbound" | "outbound";
  state: CallState;
  startedAt: number;
  /** The briefing page read out last, committed when the agent asks for the next one with its token. */
  page: { token: string; items: Item[] } | null;
  /**
   * On a call Mue placed: pages read out, held back from the cursor until the post-call webhook shows the member spoke
   * in the call (`settle`). A tool request alone proves nothing: the agent may be reading to voicemail.
   */
  held: Item[];
}
interface Nonce { session: string; server: string; askId: string; answer: string; question: string; expires: number; used: boolean }

export interface RelayHooks {
  /** The member got through on an inbound call. */
  calledIn?(): void;
  /** A post-call webhook. */
  callEvent?(e: CallEvent): void;
  /** The walk window changed. */
  walkChanged?(): void;
}

type Args = Record<string, unknown>;
type Reply = { ok: boolean; say: string; end_call?: boolean } & Record<string, unknown>;

const token = () => randomBytes(18).toString("base64url");
const str = (a: Args, k: string) => (typeof a[k] === "string" ? (a[k] as string).trim() : "");
const refuse = (say: string, end_call = false): Reply => ({ ok: false, say, ...(end_call ? { end_call: true } : {}) });
const askRefused = (why: AskRefusal, before = "isn't open for you any more."): Reply =>
  refuse(why === "action" ? "That ask can't be decided by phone. Offer to message the lead about it instead." : `That ask ${before}`);

export class Relay {
  readonly sessions = new Map<string, Session>();
  readonly nonces = new Map<string, Nonce>();
  hooks: RelayHooks = {};
  log: (line: string) => void = () => {};
  readonly store;
  readonly now;

  constructor(readonly cfg: Config, readonly hub: Hub) {
    this.store = hub.store;
    this.now = hub.now;
  }

  /** The member on the first server (the one that gets the PIN alert). */
  me(): Promise<Me> {
    return this.hub.servers[0]!.me();
  }

  /** The phone line's settings; only reached once a webhook passed its secret, so the line is on. */
  private get line(): PhoneLine {
    if (!this.cfg.phone) throw new Error("the phone line is off");
    return this.cfg.phone;
  }

  /** Forget calls past the call cap and spent or expired nonces. */
  private prune(): void {
    const now = this.now();
    for (const [k, s] of this.sessions) if (now - s.startedAt > this.cfg.maxCallMs * 2) this.sessions.delete(k);
    for (const [k, n] of this.nonces) if (n.used || now > n.expires) this.nonces.delete(k);
  }

  /** A session for a call the relay places itself: only ever to the member's number, so it starts trusted. */
  outboundSession(): string {
    this.prune();
    const t = token();
    this.sessions.set(t, { token: t, direction: "outbound", state: "ok", startedAt: this.now(), page: null, held: [] });
    return t;
  }

  /** The call-start webhook of an inbound call: the member's caller ID gets a PIN prompt, any other number nothing. */
  inbound(callerId: string): Record<string, string> {
    this.prune();
    void this.flushPinAlert();
    const t = token();
    const known = callerId === this.line.memberNumber;
    const locked = this.store.state.pin.lockedAt !== null;
    this.sessions.set(t, { token: t, direction: "inbound", state: known && !locked ? "pin" : "refused", startedAt: this.now(), page: null, held: [] });
    return {
      [SESSION_VAR]: t,
      call_direction: "inbound",
      caller_known: known && !locked ? "yes" : "no",
      greeting: !known ? "Sorry, this line is private. Goodbye." : locked ? "Calls in are switched off after wrong PINs. Goodbye." : "Mue here. What's your PIN?",
    };
  }

  /**
   * The end of a call Mue placed: answered (the member spoke in it), its pages read out move the cursor; otherwise
   * (voicemail, nobody, no webhook) they are dropped and stay news for the next call.
   */
  settle(session: string, answered: boolean): void {
    const s = this.sessions.get(session);
    if (!s || s.direction !== "outbound") return;
    if (answered && s.held.length) {
      markHeard(this.store.state, s.held);
      this.store.save();
    }
    s.held = [];
    s.page = null;
    if (!answered) s.state = "refused";
  }

  /** Count a wrong PIN; the PIN_TRIES-th within the window turns calls in off and tells the member in Mue. */
  private async wrongPin(): Promise<void> {
    const now = this.now();
    const pin = this.store.state.pin;
    pin.failures = [...pin.failures.filter((t) => now - t < PIN_WINDOW_MS), now];
    const lock = pin.failures.length >= PIN_TRIES && pin.lockedAt === null;
    if (lock) {
      // The lock and its pending alert are saved together: the alert is retried until Mue has it.
      pin.lockedAt = now;
      pin.alertPending = `mue-voice-pin-lock-${token()}`;
    }
    this.store.save();
    if (!lock) return;
    this.log(`${PIN_TRIES} wrong PINs within ${PIN_WINDOW_MS / 3_600_000} h: calls in are off until \`bun run unlock\``);
    await this.flushPinAlert();
  }

  private alerting: Promise<void> | null = null;

  /**
   * Post the lock alert if it is still pending: after the lock, at start, on every watcher tick and every call in.
   * One alert per lock: the pending key clears only once Mue has it, and it is the post's idempotency key, so a
   * repeat after a crash between the post and the save returns the same thread instead of a second one.
   */
  flushPinAlert(): Promise<void> {
    this.alerting ??= (async () => {
      const pin = this.store.state.pin;
      const key = pin.alertPending;
      if (key === null || pin.lockedAt === null || !this.cfg.phone) return;
      try {
        await this.hub.servers[0]!.mue.post(this.line.alertChannel, "Call Mue: calls in switched off after wrong PINs",
          `Someone calling from your number gave a wrong PIN ${PIN_TRIES} times within ${PIN_WINDOW_MS / 3_600_000} hours, so the relay now refuses every call in. ` +
          "Caller ID can be spoofed: if it was not you, change `MUE_VOICE_PIN`. To turn calls in back on, stop the relay, run `bun run unlock` on its host and start it again. Mue's calls to you are not affected.",
          key);
        pin.alertPending = null;
        this.store.save();
      } catch (e) {
        this.log(`could not post the PIN alert to Mue, will retry: ${e instanceof Error ? e.message : e}`);
      }
    })().finally(() => (this.alerting = null));
    return this.alerting;
  }

  // ---- tools ---------------------------------------------------------------------------------

  readonly tools: Record<string, (s: Session, a: Args) => Promise<Reply>> = {
    verify_pin: async (s, a) => {
      if (s.state === "ok") return { ok: true, say: "You're already verified." };
      if (s.state !== "pin" || this.store.state.pin.lockedAt !== null) {
        s.state = "refused";
        return refuse("This call can't go on. Say goodbye and end the call.", true);
      }
      const pin = str(a, "pin").replace(/\D/g, "");
      // No digits, or not a PIN's length (6 to 8): a transcription glitch or an early call, not a guess. It is
      // asked again and never counts toward the lock, so malformed input can't switch calls in off.
      if (!/^\d{6,8}$/.test(pin)) return refuse("Say the digits of your PIN.");
      if (!sameSecret(pin, this.line.pin)) {
        s.state = "refused";
        await this.wrongPin();
        return refuse("That PIN is wrong. Say goodbye and end the call.", true);
      }
      s.state = "ok";
      this.hooks.calledIn?.();
      return { ok: true, say: "PIN accepted." };
    },

    projects: async () => {
      const list = (await this.hub.projects()).map((x) => ({ server: x.server, name: x.name, slug: x.project.slug, title: x.project.title, lead: x.project.lead }));
      return { ok: true, say: list.length ? `${list.length} projects with a lead.` : "No projects with a lead.", projects: list };
    },

    briefing: async (s, a) => {
      const heard = str(a, "heard");
      if (heard && s.page?.token === heard) {
        if (s.direction === "outbound") s.held.push(...s.page.items);
        else markHeard(this.store.state, s.page.items);
        s.page = null;
      }
      const all = await this.hub.news();
      this.store.save();
      const held = new Set(s.held.map((i) => i.key));
      const unread = all.unread.filter((i) => !held.has(i.key));
      const heardAsk = (server: string, id: string) => this.hub.heardAsk(server, id) || held.has(`${server}/ask:${id}`);
      const items = unread.slice(0, PAGE);
      // The same page asked for again keeps its token: the agent may still hold it.
      const same = s.page && s.page.items.map((i) => i.key).join() === items.map((i) => i.key).join();
      s.page = items.length ? { token: same ? s.page!.token : token(), items } : null;
      const readItems = new Set(items.map((i) => i.key));
      const still = all.open.filter((q) => heardAsk(q.server, q.ask.id) && !readItems.has(`${q.server}/ask:${q.ask.id}`));
      return {
        ok: true,
        say: items.length ? `${unread.length} new item${unread.length === 1 ? "" : "s"}.` : "Nothing new.",
        items: items.map(spoken),
        remaining: unread.length - items.length,
        heard_token: s.page?.token ?? null,
        open_decisions: still.map(({ server, ask: q }) => ({ server, ask_id: q.id, on: q.title ?? "", question: brief(q.body).summary, options: q.options ?? [] })),
      };
    },

    message_lead: async (_s, a) => {
      const project = str(a, "project");
      const text = str(a, "text");
      if (!project || !text) return refuse("I need a project and a message.");
      const found = await this.hub.findProject(project, str(a, "server"));
      if ("refuse" in found) return refuse(found.refuse);
      const p = found.project;
      await this.hub.server(found.server)!.mue.lead(p.slug, `${text}\n\n${SPOKEN_TAG}`);
      return { ok: true, say: `Sent to the ${p.title} lead.`, server: found.server, project: p.slug };
    },

    list_previews: async () => {
      const list = await this.hub.previews();
      return {
        ok: true,
        say: list.length ? `${list.length} preview${list.length === 1 ? "" : "s"} to open.` : "No previews to open.",
        previews: list.map(({ server, preview: p }) => ({ server, preview: p.id, name: previewName(p), agent: p.agent, notes: p.notes_md ? brief(p.notes_md).summary : null })),
      };
    },

    // A call can't show a link, and a link is no use read out: the walk app lists the same previews, so this says which to tap.
    open_preview: async (_s, a) => {
      const found = (await this.hub.previews()).find((x) => x.preview.id === str(a, "preview"));
      if (!found) return refuse("That preview isn't open any more. Look at the list again.");
      return { ok: true, say: `It's in the walk app, on Chats, under Previews: tap ${previewName(found.preview)} to open it in your browser.`, server: found.server };
    },

    propose_answer: async (s, a) => {
      const askId = str(a, "ask_id");
      let answer = str(a, "answer");
      if (!askId || !answer) return refuse("I need the ask and the answer.");
      // An answer that does more than record itself (a configuration merge, or any later action) is not for the phone.
      const found = await this.hub.proposable(askId, str(a, "server"));
      if (found === "closed" || found === "action") return askRefused(found);
      const q = found.ask;
      const match = matchOption(q, answer);
      if (!match) return refuse(`The answer has to be one of: ${(q.options ?? []).join(", ")}.`);
      answer = match;
      const nonce = token();
      const question = brief(q.body).summary;
      this.nonces.set(nonce, { session: s.token, server: found.server, askId, answer, question, expires: this.now() + NONCE_MS, used: false });
      return {
        ok: true,
        say: `To confirm: on ${q.title ?? "this ask"}, "${question}", your answer is "${answer}". Is that right?`,
        nonce,
      };
    },

    confirm: async (s, a) => {
      const n = this.nonces.get(str(a, "nonce"));
      if (!n || n.session !== s.token) return refuse("There's nothing to confirm. Propose the answer again.");
      if (n.used) return refuse("That confirmation was already used. Propose the answer again.");
      n.used = true;
      if (this.now() > n.expires) return refuse("That took too long. Propose the answer again.");
      if (!affirmative(str(a, "member_said"), n.answer)) return refuse("That wasn't a clear yes, so I didn't answer. Propose it again if you want.");
      // Checked again at the moment of answering: the ask must still be open to them and carry no action.
      const done = await this.hub.answer(n.server, n.askId, n.answer, `voice-${str(a, "nonce")}`);
      if (done !== "ok") return askRefused(done, "was already answered or closed.");
      return { ok: true, say: `Done: answered "${n.answer}".`, server: n.server };
    },

    walk: async (_s, a) => {
      const hours = Number(a["hours"]);
      if (!Number.isFinite(hours) || hours < 0) return refuse("How many hours?");
      const st = this.store.state;
      if (hours === 0) {
        st.walkUntil = null;
        st.watcher.retryAt = null;
        st.watcher.pendingSince = null;
        this.store.save();
        this.hooks.walkChanged?.();
        return { ok: true, say: "Walk over. I won't call until you start another." };
      }
      const until = this.now() + Math.min(hours * 3_600_000, this.cfg.maxWalkMs);
      st.walkUntil = until;
      st.watcher.gaveUp = false;
      st.watcher.missed = 0;
      this.store.save();
      this.hooks.walkChanged?.();
      const at = new Intl.DateTimeFormat("en-CA", { hour: "numeric", minute: "2-digit", timeZone: this.cfg.callHours.timeZone }).format(until);
      return { ok: true, say: `Got it. I'll call you when something's ready, until ${at.replace(/\.$/, "")}.` };
    },
  };

  /** Run one tool for a call session (from the session header, never the body), enforcing the call's state and age. */
  async tool(name: string, session: string, a: Args): Promise<Reply> {
    const fn = this.tools[name];
    if (!fn) return refuse(`No tool ${name}.`);
    const s = this.sessions.get(session);
    if (!s || s.state === "refused") return refuse("This call can't go on. Say goodbye and end the call.", true);
    if (this.now() - s.startedAt > this.cfg.maxCallMs) {
      s.state = "refused";
      return refuse("We've hit the call limit. Say goodbye and end the call; call back if you need more.", true);
    }
    if (s.state === "pin" && name !== "verify_pin") return refuse("Ask for the PIN first.");
    try {
      return await fn(s, a);
    } catch (e) {
      if (e instanceof MueError) return refuse(`Mue said: ${e.message}`);
      throw e;
    }
  }

  // ---- HTTP ----------------------------------------------------------------------------------

  readonly fetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") return Response.json({ ok: true });
    if (req.method !== "POST") return new Response("not found", { status: 404 });
    const phone = this.cfg.phone;
    // No phone line: nothing a voice platform sends is taken, whatever it carries.
    if (!phone) return new Response("the phone line is off", { status: 403 });
    // Who calls is checked before anything of the body is read, as far as the headers tell.
    if (url.pathname === "/calls/events") {
      const signature = req.headers.get(SIGNATURE_HEADER);
      if (!signatureOf(signature, this.now())) return new Response("bad signature", { status: 401 });
      const body = await readText(req, EVENT_MAX_BYTES);
      if (body === null) return new Response("too large", { status: 413 });
      if (!signedBy(signature, body, phone.webhookSecret, this.now())) return new Response("bad signature", { status: 401 });
      this.hooks.callEvent?.(callEvent(parse(body)));
      return Response.json({ ok: true });
    }
    if (!sameSecret(req.headers.get(SECRET_HEADER), phone.toolSecret)) return new Response("unauthorised", { status: 401 });
    const body = await readText(req, TOOL_MAX_BYTES);
    if (body === null) return new Response("too large", { status: 413 });
    const args = parse(body);
    if (url.pathname === "/calls/inbound") {
      return Response.json({ type: "conversation_initiation_client_data", dynamic_variables: this.inbound(str(args, "caller_id")) });
    }
    const m = /^\/tools\/([a-z_]+)$/.exec(url.pathname);
    if (!m) return new Response("not found", { status: 404 });
    return Response.json(await this.tool(m[1]!, req.headers.get(SESSION_HEADER) ?? "", args));
  };
}

function parse(body: string): Args {
  try {
    const v = JSON.parse(body) as unknown;
    return v && typeof v === "object" ? (v as Args) : {};
  } catch {
    return {};
  }
}

/** What a preview is called aloud, as the walk app's list titles it: its title, else its thread's, else its agent's. */
const previewName = (p: Preview) => speakable(p.title ?? p.thread_title ?? "") || `${p.agent}'s preview`;

/** One briefing item as the agent reads it. */
function spoken(i: Item) {
  if (i.kind === "lead_post") {
    const b = brief(i.body);
    return { kind: i.kind, server: i.server, project: i.project.title, from: i.from, summary: b.summary, more: b.more };
  }
  const b = brief(i.ask.body);
  return { kind: i.kind, server: i.server, ask_id: i.ask.id, on: i.ask.title ?? "", options: i.ask.options ?? [], summary: b.summary, more: b.more };
}
