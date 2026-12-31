// The preview gateway (ADR 0022): a listener of its own that serves nothing of Mue's. It turns a host name into a
// preview, keeps previews apart from each other, checks the viewer on every request, and only then opens a stream to the
// wrapper that runs it. Everything a preview answers is whatever an agent wrote.
import { STATUS_CODES } from "node:http";
import { createServer, type Socket } from "node:net";
import { bunTooOld, previewOf, previewOrigin, VIEWER_S } from "../domain/previews.ts";
import { Tunnel, type Stream, type Wire } from "../domain/tunnel.ts";
import type { Ctx } from "./context.ts";
import { cutsSessions, type Tailer } from "./events.ts";
import { redeemTicket, usedPreview, viewing } from "./previews.ts";
import { Viewer, type VIEWER_WAITS } from "./preview-viewer.ts";
import { chunk, head, LAST_CHUNK, readAnswer, readRequest, type Answer, type ViewerRequest } from "./preview-wire.ts";

/** Open viewer connections are checked again this often (a request is checked when it comes). */
const RECHECK_MS = 30_000;
/** How long a viewer has to say what it wants. */
const HEAD_MS = 30_000;
/** An app that takes nothing of what its viewer sends for this long is given up: until it does, a viewer that left is not noticed. */
const STALL_MS = 60_000;
/** A viewer that says nothing for this long in the middle of its request's body is cut off. */
const IDLE_MS = 255_000;
export const VIEWER_COOKIE = "__Host-mue_preview";

/** The wrappers connected now, by their `hosts` row. A preview is reached only through its own wrapper's tunnel. */
export class Tunnels {
  readonly #by = new Map<string, { tunnel: Tunnel; wire: Wire }>();

  /** A wrapper's socket opened: its frames go to `receive`, its end to `gone`. A second socket replaces the first. */
  attach(hostId: string, wire: Wire): { receive: (data: unknown) => void; gone: () => void } {
    const was = this.#by.get(hostId);
    let me: { tunnel: Tunnel; wire: Wire };
    const gone = () => {
      me.tunnel.shut();
      if (this.#by.get(hostId) === me) this.#by.delete(hostId);
    };
    const own: Wire = { send: (f) => wire.send(f), buffered: () => wire.buffered(), close: (why) => (wire.close(why), gone()) };
    me = { tunnel: new Tunnel(own), wire: own };
    this.#by.set(hostId, me);
    was?.wire.close("replaced by a newer connection");
    return { receive: (data) => me.tunnel.receive(data), gone };
  }

  /** A stream to a preview on that wrapper: null when it is not connected or carries too many already. */
  open(hostId: string, previewId: string): Stream | null {
    return this.#by.get(hostId)?.tunnel.open(previewId) ?? null;
  }
}

/** Headers about one connection, never passed on. */
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);
/** What the gateway says itself, or a proxy in front of it said about the viewer. */
const OURS = /^(host|origin|cookie|content-length|expect|forwarded|x-real-ip|x-forwarded-.*|sec-websocket-.*)$/;

/** A request as the rules below read it. */
interface Asked { method: string; headers: Headers }
const askedBy = (r: ViewerRequest): Asked => {
  const headers = new Headers(r.headers.filter(([k]) => k !== "cookie"));
  const cookies = r.headers.filter(([k]) => k === "cookie").map(([, v]) => v);
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  return { method: r.method, headers };
};
const cookiesOf = (req: Asked) => (req.headers.get("cookie") ?? "").split(";").map((c) => c.trim()).filter(Boolean);
const isOurs = (cookie: string) => cookie.split("=")[0]!.trim() === VIEWER_COOKIE;

/** Why a request is refused before anyone looks at who sent it: another site's, or another preview's (previews are same-site). */
function foreign(req: Asked, origin: string): string | null {
  const from = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  const visit = req.headers.get("sec-fetch-mode") === "navigate" && req.headers.get("sec-fetch-dest") === "document";
  if (from !== null && from !== origin) return "This request came from another site.";
  // A browser names the origin on each of these, so one without it is not this preview's page.
  if (from === null && (!["GET", "HEAD"].includes(req.method) || req.headers.has("upgrade"))) return "This request does not say which site it came from.";
  if (site !== null && !["same-origin", "none"].includes(site) && !visit) return "Another site cannot load parts of a preview.";
  return null;
}

/** An answer of the gateway's own: plain text, so nothing in it runs. */
interface Said { status: number; text: string; headers: Record<string, string> }
const say = (status: number, text: string, headers: Record<string, string> = {}): Said =>
  ({ status, text: `${text}\n`, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", ...headers } });
const unreadable = (e: unknown) => say(400, `This request cannot be read: ${e instanceof Error ? e.message : e}.`);
const go = (to: string, headers: Record<string, string> = {}) => say(303, "", { location: to, ...headers });
const answerHead = (status: number, headers: [string, string][]) => head(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}`, headers);

/** The request's headers as the app gets them: it believes it is visited at localhost on its own port. */
function toApp(req: Asked, origin: string, port: number): [string, string][] {
  const dropped = new Set((req.headers.get("connection") ?? "").toLowerCase().split(",").map((s) => s.trim()));
  const outer = new URL(origin);
  const kept = cookiesOf(req).filter((c) => !isOurs(c));
  return [
    ["host", `localhost:${port}`],
    ...[...req.headers].filter(([k]) => !HOP.has(k) && !OURS.test(k) && !dropped.has(k)),
    ...(req.headers.has("origin") ? [["origin", `http://localhost:${port}`] as [string, string]] : []),
    ...(kept.length ? [["cookie", kept.join("; ")] as [string, string]] : []),
    ["x-forwarded-host", outer.host],
    ["x-forwarded-proto", outer.protocol.slice(0, -1)],
  ];
}

/** The headers of the app's answer as the viewer gets them, but for those that say where the body ends. */
function toViewer(a: Answer, port: number): [string, string][] {
  const headers: [string, string][] = [];
  const dropped = new Set(a.headers.filter(([k]) => k === "connection").flatMap(([, v]) => v.toLowerCase().split(",").map((x) => x.trim())));
  for (const [k, v] of a.headers) {
    // `Clear-Site-Data` would clear the cookies of the whole domain: the viewer's sessions with every other preview.
    if (HOP.has(k) || dropped.has(k) || k === "content-length" || k === "clear-site-data") continue;
    if (k === "set-cookie") {
      // A cookie for the whole domain would reach every other preview; ours is not the app's to set.
      if (!isOurs(v)) headers.push([k, v.split(";").filter((part, i) => i === 0 || !/^\s*domain\s*=/i.test(part)).join(";")]);
    } else if (k === "location") headers.push([k, v.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1):${port}(?=[/?#]|$)`, "i"), "") || "/"]);
    else headers.push([k, v]);
  }
  return headers;
}

/** Rejects when it cannot listen, or on too old a Bun (`bun`: this one, unless a test says otherwise), and then leaves nothing running. */
export async function previewGateway(ctx: Ctx, tunnels: Tunnels, o: { port: number; tailer?: Tailer; recheck?: number; stall?: number; head?: number; idle?: number; waits?: typeof VIEWER_WAITS; bun?: string }) {
  const old = bunTooOld(o.bun ?? Bun.version);
  if (old) throw new Error(old);
  const domain = ctx.previewDomain!;
  const mine = (id: string) => previewOrigin(id, domain, ctx.previewPort ?? o.port);

  /** What viewers have open now: a stream, and whose. */
  const open = new Set<{ id: string; token: string; end: () => void }>();
  /** End what its viewer may no longer see: access changed, it was revoked, or the preview ended. */
  const recheck = async (only?: Set<string>): Promise<void> => {
    const asked = new Map<string, Promise<unknown>>();
    await Promise.all([...open].filter((v) => !only || only.has(v.id)).map(async (v) => {
      const key = `${v.id} ${v.token}`;
      if (!asked.has(key)) asked.set(key, viewing(ctx, v.id, v.token));
      if (!(await asked.get(key))) v.end();
    }));
  };
  const complain = (e: unknown) => console.error("preview gateway", e instanceof Error ? e.message : e);

  /** The ticket's end of signing in. Without a ticket, it checks that the browser kept the cookie, so a refused one does not go round forever. */
  const auth = async (req: Asked, url: URL, id: string): Promise<Said> => {
    if (req.method !== "GET") return say(405, "Only a visit signs in.");
    const ticket = url.searchParams.get("t");
    if (ticket === null) return cookiesOf(req).some(isOurs) ? go("/") : say(400, "Your browser did not keep this preview's cookie. A preview needs HTTPS, and cookies allowed.");
    const token = await redeemTicket(ctx, id, ticket);
    if (!token) return say(401, `This link was used already, or is more than a minute old. Open the preview again: ${ctx.publicUrl}/v1/previews/${id}/open`);
    return go("/__mue/auth", { "set-cookie": `${VIEWER_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${VIEWER_S}` });
  };

  /** Send the app what its viewer sent; settles once the app has room for more. */
  const pass = async (s: Stream, b: Uint8Array): Promise<void> => {
    const stalled = setTimeout(() => s.reset("the app stopped reading"), o.stall ?? STALL_MS);
    await s.write(b);
    clearTimeout(stalled);
  };

  /** Answer a viewer: what the gateway says itself is returned, what the app says is passed on from here. */
  const answer = async (viewer: Viewer, r: ViewerRequest): Promise<Said | undefined> => {
    const req = askedBy(r);
    const id = previewOf(req.headers.get("host") ?? "", domain);
    if (!id) return say(404, "There is no preview at this address.");
    const origin = mine(id);
    const url = new URL(origin + r.target);
    if (url.pathname === "/__mue/auth") return auth(req, url, id);
    if (url.pathname.startsWith("/__mue/")) return say(404, "There is nothing at this address.");
    const why = foreign(req, origin);
    if (why) return say(403, why);
    const token = cookiesOf(req).find(isOurs)?.slice(VIEWER_COOKIE.length + 1) ?? "";
    const v = token ? await viewing(ctx, id, token) : null;
    if (!v) {
      // A visit goes back through Mue; a page's own request cannot, so it is told.
      const visit = req.method === "GET" && !req.headers.has("upgrade") && ["navigate", null].includes(req.headers.get("sec-fetch-mode"));
      return visit ? go(`${ctx.publicUrl}/v1/previews/${id}/open`) : say(401, "This preview is not open in this browser any more. Reload the page.");
    }
    if (v.stale) void usedPreview(ctx, id).catch(() => {});
    const s = tunnels.open(v.hostId, id);
    if (!s) return say(503, "The machine that runs this preview is not connected right now. Try again in a few seconds.", { "retry-after": "3" });
    // Not only the viewer: a WebSocket's stream would first give the app what was sent.
    const seat = { id, token, end: () => (s.reset("its viewer may not see it any more"), viewer.cut()) };
    open.add(seat);
    s.onClose(() => void open.delete(seat));
    const socket = req.method === "GET" && req.headers.get("upgrade")?.toLowerCase() === "websocket";
    let begun = false;
    let malformed: unknown;
    // A request is over with its viewer. Once a socket is open, what its viewer said last still goes to the app.
    const left = () => void (socket && begun || s.reset("the viewer left"));
    viewer.onGone(left);
    if (viewer.gone) left();
    try {
      const headers = toApp(req, origin, v.port);
      if (socket) {
        // The two speak to each other from the handshake on: the gateway passes their bytes and reads none.
        headers.push(["connection", "Upgrade"], ["upgrade", "websocket"], ...r.headers.filter(([k]) => k.startsWith("sec-websocket-")));
      } else {
        headers.push(["connection", "close"]);
        const length = r.headers.find(([k]) => k === "content-length");
        if (length) headers.push(length);
        else if (r.body) headers.push(["transfer-encoding", "chunked"]);
      }
      void s.write(head(`${r.method} ${url.pathname}${url.search} HTTP/1.1`, headers));
      if (socket) viewer.watch();
      else {
        if (r.body && req.headers.get("expect")?.toLowerCase() === "100-continue") void viewer.write(answerHead(100, []));
        viewer.idle = o.idle ?? IDLE_MS;
        const sized = !headers.some(([k]) => k === "transfer-encoding");
        void viewer.take(r.body, (b) => pass(s, sized ? b : chunk(b))).then(() => (sized ? undefined : pass(s, LAST_CHUNK)), (e) => {
          malformed = e;
          s.reset("a bad request");
        });
      }
      const a = await readAnswer(r.method, () => s.read());
      if (a.status === 101 && !socket) throw new Error("the app switched protocols unasked");
      const out = toViewer(a, v.port);
      if (a.status === 101) {
        const first = answerHead(101, [...out, ["connection", "Upgrade"], ["upgrade", "websocket"]]);
        begun = true;
        await viewer.write(first);
        void viewer.take(r.rest.all(), (b) => pass(s, b)).finally(() => s.end());
        for await (const b of a.rest.all()) if (!(await viewer.write(b))) return undefined;
        viewer.done();
        viewer.end();
        return undefined;
      }
      if (socket) viewer.done();
      // Its length when the app gave one, else in chunks: either way, one that breaks off is seen to.
      const length = a.headers.find(([k]) => k === "content-length")?.[1];
      const chunked = a.body !== null && (length === undefined || a.headers.some(([k]) => k === "transfer-encoding"));
      if (chunked) out.push(["transfer-encoding", "chunked"]);
      else if (length !== undefined && (a.body || r.method === "HEAD" || a.status === 304)) out.push(["content-length", length]);
      const first = answerHead(a.status, [...out, ["connection", "close"]]);
      begun = true;
      await viewer.write(first);
      for await (const b of a.body ?? []) if (!(await viewer.write(chunked ? chunk(b) : b))) return undefined;
      if (chunked) await viewer.write(LAST_CHUNK);
      viewer.end();
      // Answered in the middle of an upload, the app gets no more of it.
      if (s.pending) s.reset("done");
      else void s.end();
    } catch (e) {
      s.reset("failed");
      // Half an answer is left unfinished: closed as if complete, a browser would keep half a module in its cache.
      if (begun) viewer.cut();
      else if (malformed) return unreadable(malformed);
      else return say(502, `The preview did not answer: ${e instanceof Error ? e.message : e}.`);
    }
  };

  const serve = async (viewer: Viewer): Promise<void> => {
    const late = setTimeout(() => viewer.cut(), o.head ?? HEAD_MS);
    let r: ViewerRequest | undefined;
    let said: Said | undefined;
    try {
      r = await readRequest(() => viewer.read());
      clearTimeout(late);
      said = await answer(viewer, r);
    } catch (e) {
      clearTimeout(late);
      if (r) complain(e);
      said = r ? say(500, "The preview gateway failed.") : unreadable(e);
    }
    if (!said) return;
    if (r) void viewer.take(r.body).catch(() => {});
    const text = Buffer.from(said.text);
    const first = answerHead(said.status, [...Object.entries(said.headers), ["content-length", String(text.length)], ["connection", "close"]]);
    await viewer.write(r?.method === "HEAD" ? first : Buffer.concat([first, text]));
    viewer.end();
  };

  // One request each: whatever a connection still holds after its request is never taken for another one.
  const sockets = new Set<Socket>();
  const server = createServer({ noDelay: true, keepAlive: true, keepAliveInitialDelay: 30_000 }, (c) => {
    sockets.add(c);
    c.on("close", () => void sockets.delete(c));
    void serve(new Viewer(c, o.waits));
  });
  await new Promise<void>((up, no) => server.once("error", (e) => no(new Error(`the gateway cannot listen on ${o.port} (MUE_PREVIEW_PORT): ${e.message}`))).listen(o.port, "127.0.0.1", up));
  server.on("error", complain);
  const port = (server.address() as { port: number }).port;
  ctx.previewPort = port;
  const timer = setInterval(() => void recheck().catch(complain), o.recheck ?? RECHECK_MS);
  timer.unref();
  const off = o.tailer?.subscribe((events) => {
    // Of any preview: a member who is out, or whose sign-in account was unlinked or ended, may be looking at several.
    if (events.some((e) => cutsSessions(e.kind))) return void recheck().catch(complain);
    const ids = new Set(events.filter((e) => e.kind.startsWith("preview.")).map((e) => String(e.payload?.["preview"])));
    if (ids.size) void recheck(ids).catch(complain);
  });
  return {
    port, recheck,
    stop: (): void => {
      off?.();
      clearInterval(timer);
      server.close();
      for (const c of sockets) c.destroy();
    },
  };
}
