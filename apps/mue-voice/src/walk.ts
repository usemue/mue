// The walk API: what the phone app calls in walk mode (README: "The walk API"). A playlist of spoken items merged
// across the Mue servers, "heard" reports, audio clips the hub transcribes itself, replies to leads, and answering
// asks through the read-back + nonce gate, confirmed only by a clip of the member's own yes that reached the hub after
// it, uploaded with that read-back's nonce. Every /walk/* route needs a paired device's token; `POST /pair` is how a device gets one.
import { randomBytes } from "node:crypto";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { readCapped, readText } from "./body.ts";
import type { Config } from "./config.ts";
import type { Device, Devices } from "./devices.ts";
import { type AskRefusal, type Hub, matchOption } from "./hub.ts";
import { MueError, MueUnreachable } from "./mue.ts";
import type { Item } from "./news.ts";
import { NONCE_MS, SPOKEN_TAG } from "./relay.ts";
import { affirmative, brief, speakable } from "./speak.ts";
import { cursorOf } from "./state.ts";
import type { Transcriber } from "./transcriber.ts";

/** How long an uploaded clip's transcript can be used (the app may queue clips while offline, then send them). */
export const CLIP_MS = 60 * 60_000;
/** The largest clip taken: a minute of compressed speech is far smaller. */
export const CLIP_MAX_BYTES = 10 * 1024 * 1024;
/** The largest JSON body taken, `/pair`'s from anyone included: a few IDs and names. */
export const ARGS_MAX_BYTES = 16 * 1024;

/**
 * `at` is when the hub received the clip's request, before reading or transcribing it; `nonce` is the read-back the
 * app recorded it as a yes to (`?nonce=`), null for any other clip; `sending` while its reply is in flight.
 */
interface Clip { device: string; transcript: string; at: number; nonce: string | null; used: boolean; sending: boolean; reply: Record<string, unknown> | null }
interface WalkNonce { device: string; server: string; askId: string; answer: string; issued: number; expires: number; used: boolean }
type SocketData = { device: string };
type Args = Record<string, unknown>;

const id = (prefix: string) => `${prefix}_${randomBytes(12).toString("base64url")}`;
const str = (a: Args, k: string) => (typeof a[k] === "string" ? (a[k] as string).trim() : "");
const json = (body: unknown, status = 200) => Response.json(body, { status });
/** A refusal the app reads out (`say`); nothing happened. */
const refuse = (say: string, status = 422) => json({ ok: false, say }, status);
const askRefused = (why: AskRefusal) =>
  refuse(why === "action" ? "That ask can't be decided by voice. Ask its lead about it instead." : "That ask isn't open for you any more.");

/** An item ID the hub gave out (news.ts keys): an ask, or a lead post in a lead thread, on a server. */
export type ItemRef = { server: string; kind: "ask"; askId: string } | { server: string; kind: "msg"; thread: string; message: string };
export function parseItemId(itemId: string): ItemRef | null {
  const ask = /^([a-z0-9-]+)\/ask:([A-Za-z0-9_]+)$/.exec(itemId);
  if (ask) return { server: ask[1]!, kind: "ask", askId: ask[2]! };
  const msg = /^([a-z0-9-]+)\/msg:([A-Za-z0-9_]+):([A-Za-z0-9_]+)$/.exec(itemId);
  if (msg) return { server: msg[1]!, kind: "msg", thread: msg[2]!, message: msg[3]! };
  return null;
}

export class Walk {
  readonly clips = new Map<string, Clip>();
  readonly nonces = new Map<string, WalkNonce>();
  readonly sockets = new Set<ServerWebSocket<SocketData>>();
  log: (line: string) => void = () => {};
  /** The playlist's item IDs last told to the sockets; null until a socket is open. */
  private shown: string | null = null;
  private poking: Promise<void> | null = null;
  private again = false;

  constructor(readonly cfg: Config, readonly hub: Hub, readonly devices: Devices, readonly transcriber: Transcriber | null) {}

  private get now() {
    return this.hub.now();
  }

  private prune(): void {
    const now = this.now;
    for (const [k, c] of this.clips) if (now - c.at > CLIP_MS) this.clips.delete(k);
    // A spent or expired nonce is kept one more lifetime, so a late confirm hears why it was refused.
    for (const [k, n] of this.nonces) if (now > n.expires + NONCE_MS) this.nonces.delete(k);
  }

  /** A clip of this device's that has not been used yet (and is not being sent as a reply); or a refusal. */
  private freshClip(device: Device, clipId: string): Clip | Response {
    const c = this.clips.get(clipId);
    if (!c || c.device !== device.id || this.now - c.at > CLIP_MS) return refuse("I don't have that recording. Record it again.");
    if (c.used) return refuse("That recording was already used. Record it again.");
    if (c.sending) return refuse("That recording is still being sent. Try again in a moment.", 409);
    return c;
  }

  /** A fresh clip, now spent; or a refusal. */
  private takeClip(device: Device, clipId: string): Clip | Response {
    const c = this.freshClip(device, clipId);
    if (!(c instanceof Response)) c.used = true;
    return c;
  }

  // ---- the playlist ----------------------------------------------------------------------------

  private onServer(server: string): string {
    return this.hub.servers.length > 1 ? ` on ${server}` : "";
  }

  /** One playlist item as the app speaks it: a header, the body's first paragraph, and the rest as `more`. */
  private spoken(i: Item) {
    const on = this.onServer(i.server);
    if (i.kind === "lead_post") {
      const b = brief(i.body);
      return { id: i.key, server: i.server, kind: i.kind, ask: false, header: `From the ${i.project.title} lead${on}.`, body: b.summary, more: b.more, project: i.project.slug, from: i.from, at: i.at };
    }
    const b = brief(i.ask.body);
    const title = i.ask.title ? `: ${speakable(i.ask.title)}` : "";
    const header = i.kind === "decision" ? `Decision needed${on}${title}.` : `For your information${on}${title}.`;
    return { id: i.key, server: i.server, kind: i.kind, ask: i.kind === "decision", header, body: b.summary, more: b.more, ask_id: i.ask.id, options: i.ask.options ?? [], at: i.ask.created_at };
  }

  private async items() {
    const all = await this.hub.news();
    this.hub.store.save();
    return all.unread.map((i) => this.spoken(i));
  }

  /** Mue changed somewhere: if the playlist's items changed, tell every paired device's socket. */
  poke(): Promise<void> {
    if (this.poking) {
      this.again = true;
      return this.poking;
    }
    this.poking = (async () => {
      try {
        do {
          this.again = false;
          if (!this.sockets.size) {
            this.shown = null;
            return;
          }
          const ids = (await this.items()).map((i) => i.id).join("\n");
          if (this.shown !== null && ids !== this.shown) this.broadcast({ type: "changed" });
          this.shown = ids;
        } while (this.again);
      } finally {
        this.poking = null;
      }
    })();
    return this.poking;
  }

  private broadcast(msg: unknown): void {
    this.sweep();
    for (const ws of this.sockets) ws.send(JSON.stringify(msg));
  }

  /** Close the sockets of devices revoked since they connected (devices.json is read again). */
  sweep(): void {
    for (const ws of this.sockets) {
      if (!this.devices.has(ws.data.device)) {
        this.sockets.delete(ws);
        ws.close(4401, "device revoked");
      }
    }
  }

  readonly websocket: WebSocketHandler<SocketData> = {
    open: (ws) => {
      this.sockets.add(ws);
      // The first socket sets the baseline the next change is measured against.
      if (this.shown === null) void this.poke().catch((e) => this.log(`walk socket: ${e instanceof Error ? e.message : e}`));
    },
    close: (ws) => {
      this.sockets.delete(ws);
    },
    message: () => {},
  };

  // ---- HTTP --------------------------------------------------------------------------------------

  /** `/pair` and `/walk/*`; `server` is needed only to open the socket. */
  readonly fetch = async (req: Request, server?: Server<SocketData>): Promise<Response> => {
    const url = new URL(req.url);
    const route = `${req.method} ${url.pathname}`;
    try {
      if (url.pathname === "/pair" && req.method === "POST") {
        const a = await args(req);
        const made = this.devices.redeem(str(a, "code"), str(a, "name"));
        if (!made) return json({ ok: false, say: "That pairing code is unknown, used or expired. Run `bun run pair` again." }, 401);
        this.log(`paired device ${made.device.id} (${made.device.name})`);
        return json({ ok: true, device_id: made.device.id, token: made.token });
      }
      const bearer = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      const device = this.devices.verify(bearer);
      if (!device) return json({ ok: false, say: "This phone isn't paired with the hub." }, 401);
      this.prune();
      switch (route) {
        case "GET /walk/socket":
          if (server?.upgrade(req, { data: { device: device.id } })) return new Response(null);
          return json({ ok: false, say: "Expected a WebSocket upgrade." }, 400);
        case "GET /walk/items":
          return json({ ok: true, items: await this.items() });
        case "POST /walk/heard":
          return await this.heard(await args(req));
        case "POST /walk/clips":
          return await this.clip(device, req);
        case "POST /walk/reply":
          return await this.reply(device, await args(req));
        case "POST /walk/propose":
          return await this.propose(device, await args(req));
        case "POST /walk/confirm":
          return await this.confirm(device, await args(req));
        default:
          return json({ ok: false, say: "No such walk route." }, 404);
      }
    } catch (e) {
      if (e instanceof TooLarge) return json({ ok: false, say: "That request is too large." }, 413);
      // Only a sentence goes back to the phone; the detail goes to the log.
      if (e instanceof MueError) return refuse(`Mue said: ${e.message}`, 502);
      this.log(`walk ${route}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      if (e instanceof MueUnreachable) {
        const name = this.hub.servers.find((s) => s.mue.server === e.url)?.name;
        return refuse(`I couldn't reach ${name ?? "a Mue server"}.`, 502);
      }
      return refuse("Something went wrong on the hub. Try again.", 500);
    }
  };

  /** The item was played to its end: move that server's cursor past it, and no other server's. */
  private async heard(a: Args): Promise<Response> {
    const ref = parseItemId(str(a, "item_id"));
    if (!ref || !this.hub.server(ref.server)) return json({ ok: false, say: "I need an item_id from /walk/items." }, 400);
    const cursor = cursorOf(this.hub.store.state, ref.server);
    if (ref.kind === "ask") {
      if (!cursor.asks.includes(ref.askId)) cursor.asks.push(ref.askId);
      if (cursor.asks.length > 500) cursor.asks.splice(0, cursor.asks.length - 500);
    } else if (ref.message > (cursor.threads[ref.thread] ?? "")) {
      cursor.threads[ref.thread] = ref.message;
    }
    this.hub.store.save();
    void this.poke().catch(() => {});
    return json({ ok: true, server: ref.server });
  }

  /**
   * An audio clip, transcribed now by the hub's own transcriber; the audio itself is not kept. Its time is when the
   * request reached the hub, before the upload and the transcription: the hub can't know when the phone recorded it.
   * A yes to a read-back carries that read-back's nonce (`?nonce=`); it is only stored here, and checked by confirm.
   */
  private async clip(device: Device, req: Request): Promise<Response> {
    const at = this.now;
    const nonce = new URL(req.url).searchParams.get("nonce")?.trim() || null;
    if (!this.transcriber) return refuse("Speech to text isn't set up on the hub (ELEVENLABS_API_KEY).", 503);
    const audio = await readCapped(req, CLIP_MAX_BYTES);
    if (!audio) return refuse("That recording is too long.", 413);
    if (!audio.length) return json({ ok: false, say: "The recording is empty." }, 400);
    let transcript: string;
    try {
      transcript = await this.transcriber.transcribe(audio, req.headers.get("content-type") ?? "");
    } catch (e) {
      this.log(`speech to text failed: ${e instanceof Error ? e.message : String(e)}`);
      return refuse("I couldn't transcribe that recording. Send it again.", 503);
    }
    const clipId = id("clip");
    this.clips.set(clipId, { device: device.id, transcript, at, nonce, used: false, sending: false, reply: null });
    return json({ ok: true, clip_id: clipId, transcript });
  }

  /**
   * The member's spoken reply, posted to a lead as them with the spoken tag: to the lead of the item's project (a lead post,
   * or an ask raised in a lead thread), or to `project` on `server`. The text is the hub's transcript of the clip.
   * Sending the same clip again returns the first result and posts nothing more. The clip is spent only once Mue has
   * the post: a failed send can be retried with the same clip (the idempotency key keeps it to one post).
   */
  private async reply(device: Device, a: Args): Promise<Response> {
    const clipId = str(a, "clip_id");
    const sent = this.clips.get(clipId);
    if (sent?.device === device.id && sent.reply) return json(sent.reply);
    const clip = this.freshClip(device, clipId);
    if (clip instanceof Response) return clip;
    if (!clip.transcript) return refuse("I didn't hear anything in that recording.");
    let target: { server: string; project: string } | null = null;
    const itemId = str(a, "item_id");
    if (itemId) {
      const ref = parseItemId(itemId);
      const s = ref && this.hub.server(ref.server);
      if (!ref || !s) return json({ ok: false, say: "I need an item_id from /walk/items." }, 400);
      let thread = ref.kind === "msg" ? ref.thread : null;
      if (ref.kind === "ask") thread = (await this.hub.openAsk(ref.askId, ref.server))?.ask.thread_id ?? null;
      const p = thread ? (await this.hub.projects()).find((x) => x.server === ref.server && x.project.lead_thread === thread) : undefined;
      if (!p) return refuse("That item isn't in a lead's thread. Say which project the reply is for.");
      target = { server: p.server, project: p.project.slug };
    } else {
      const found = await this.hub.findProject(str(a, "project"), str(a, "server"));
      if ("refuse" in found) return refuse(found.refuse);
      target = { server: found.server, project: found.project.slug };
    }
    // Checked again: the lookups above awaited, and the clip may have been used meanwhile.
    const again = this.freshClip(device, clipId);
    if (again instanceof Response) return again;
    clip.sending = true;
    try {
      await this.hub.server(target.server)!.mue.lead(target.project, `${clip.transcript}\n\n${SPOKEN_TAG}`, `walk-reply-${clipId}`);
    } finally {
      clip.sending = false;
    }
    clip.used = true;
    clip.reply = { ok: true, say: "Sent.", server: target.server, project: target.project, text: clip.transcript };
    return json(clip.reply);
  }

  /**
   * The read-back. The answer is the hub's transcript of the clip, matched to the ask's options; nothing is decided.
   * The nonce is bound to (server, ask, answer, this device) and lives NONCE_MS. The clip is spent only once the ask
   * was found: a lookup that failed upstream can be retried with the same clip.
   */
  private async propose(device: Device, a: Args): Promise<Response> {
    const ref = parseItemId(str(a, "item_id"));
    const server = ref?.server ?? str(a, "server");
    const askId = ref?.kind === "ask" ? ref.askId : str(a, "ask_id");
    if (!askId || !server || !this.hub.server(server)) return json({ ok: false, say: "I need an ask's item_id, or its server and ask_id." }, 400);
    const clipId = str(a, "clip_id");
    const fresh = this.freshClip(device, clipId);
    if (fresh instanceof Response) return fresh;
    const found = await this.hub.proposable(askId, server);
    // Checked again: the lookup awaited, and the clip may have been used meanwhile.
    const clip = this.takeClip(device, clipId);
    if (clip instanceof Response) return clip;
    if (found === "closed" || found === "action") return askRefused(found);
    const q = found.ask;
    const answer = matchOption(q, clip.transcript);
    if (!answer) return refuse(`I heard "${clip.transcript}". The answer has to be one of: ${(q.options ?? []).join(", ")}.`);
    const nonce = id("nonce");
    const expires = this.now + NONCE_MS;
    this.nonces.set(nonce, { device: device.id, server, askId, answer, issued: this.now, expires, used: false });
    const question = brief(q.body).summary;
    return json({
      ok: true,
      say: `To confirm${this.onServer(server)}: on ${q.title ?? "this ask"}, "${question}", your answer is "${answer}". Say yes to send it.`,
      nonce, server, ask_id: askId, answer, expires_at: new Date(expires).toISOString(),
    });
  }

  /**
   * Answer the ask once: a fresh nonce from this device, spent by any attempt, and a clip uploaded with that same
   * nonce, which the hub received after the read-back (when its request arrived, not when its transcript was ready),
   * whose transcript is a plain yes to that answer (speak.ts `affirmative`). A yes without the nonce (a queued clip,
   * a reply that was just "yes") or with another read-back's is refused. Asks with an action are refused again.
   */
  private async confirm(device: Device, a: Args): Promise<Response> {
    const nonceId = str(a, "nonce");
    const n = this.nonces.get(nonceId);
    if (!n || n.device !== device.id) return refuse("There's nothing to confirm. Propose the answer again.");
    if (n.used) return refuse("That confirmation was already used. Propose the answer again.");
    n.used = true;
    if (this.now > n.expires) return refuse("That took too long. Propose the answer again.");
    const clip = this.takeClip(device, str(a, "clip_id"));
    if (clip instanceof Response) return clip;
    // A yes that reached the hub before (or as) the read-back was issued is not an answer to it.
    if (clip.at <= n.issued) return refuse("That recording reached me before the read-back. Propose the answer again.");
    if (clip.nonce !== nonceId) return refuse("That recording wasn't a reply to this read-back. Propose the answer again.");
    if (!affirmative(clip.transcript, n.answer)) return refuse(`I heard "${clip.transcript}", which isn't a clear yes, so I didn't answer. Propose it again if you want.`);
    const done = await this.hub.answer(n.server, n.askId, n.answer, `walk-${nonceId}`);
    if (done === "action") return askRefused(done);
    if (done === "closed") return refuse("That ask was already answered or closed.");
    void this.poke().catch(() => {});
    return json({ ok: true, say: `Done: answered "${n.answer}".`, server: n.server, ask_id: n.askId, answer: n.answer });
  }
}

class TooLarge extends Error {}

async function args(req: Request): Promise<Args> {
  const body = await readText(req, ARGS_MAX_BYTES);
  if (body === null) throw new TooLarge();
  try {
    const v = JSON.parse(body) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Args) : {};
  } catch {
    return {};
  }
}
