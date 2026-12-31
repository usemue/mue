// The preview gateway (ADR 0022, step 2) over real sockets: Mue's own routes, the tunnel, the wrapper's end of it and an app.
// Who gets in and how, what one preview may do to another, and what the app and the viewer each get of the other, and how fast.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createBunWebSocket } from "hono/bun";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Actor } from "../src/domain/access.ts";
import { bunTooOld, gatewayPort, PREVIEW_BUN, previewOf, previewOrigin } from "../src/domain/previews.ts";
import { tunnelTo } from "../src/host/tunnel.ts";
import { createSession, issueTicketAs, revokeSession } from "../src/server/auth.ts";
import { active, createDraft, mergeDraft } from "../src/server/config.ts";
import { tx } from "../src/server/db.ts";
import { emit, Tailer } from "../src/server/events.ts";
import { buildApp } from "../src/server/http.ts";
import * as people from "../src/server/people.ts";
import { previewGateway, Tunnels } from "../src/server/preview-gateway.ts";
import { Viewer } from "../src/server/preview-viewer.ts";
import * as w from "../src/server/work.ts";
import { testEnv, type TestEnv } from "../src/testkit.ts";

test("a host name is one preview's, and a preview's address is HTTPS except on this machine", () => {
  const id = `pv_${"0".repeat(26)}`;
  expect(previewOrigin(id, "p.dev", 7421)).toBe(`https://pv-${"0".repeat(26)}.p.dev`);
  expect(previewOrigin(id, "p.localhost", 7421)).toBe(`http://pv-${"0".repeat(26)}.p.localhost:7421`);
  const host = `pv-${"0".repeat(26)}.p.dev`;
  for (const ok of [host, `${host}:443`, host.toUpperCase()]) expect(previewOf(ok, "p.dev")).toBe(id);
  for (const no of ["", "p.dev", `x.${host}`, `${host}.evil.com`, `pv_${"0".repeat(26)}.p.dev`, `pv-1.p.dev`, `pv-${"0".repeat(26)}.q.dev`, `${host}.`, `${host}:x`]) expect(previewOf(no, "p.dev")).toBeNull();
});

test("the gateway's port is one, and not Mue's own", () => {
  expect([gatewayPort(undefined, 7420), gatewayPort("8000", 7420), gatewayPort("65535", 7420)]).toEqual([{ port: 7421 }, { port: 8000 }, { port: 65_535 }]);
  for (const no of ["", "abc", "0", "70000", "65536", "-1", "80.5", " 80", "1e3", "7420"]) expect([no, gatewayPort(no, 7420)]).toEqual([no, { problem: expect.stringContaining("port") }]);
  expect(gatewayPort(undefined, 7421)).toHaveProperty("problem");
});

const RUN = { adapter: "t3code", workspace: "monorepo", provider: "claudeAgent", model: "claude-opus-5-5", effort: "high" };
const HELLO = { version: "test", workspaces: ["monorepo"], runs: [{ provider: "claudeAgent", model: "claude-opus-5-5", efforts: ["high"] }], capacity: 50, previews: 2 };
const member = (key: string, kind: string, extra = "") => `id: mb_01pgw${key.padEnd(21, "0")}\nname: ${key}\nkind: ${kind}\nrole: member\n${extra}`;
let env: TestEnv;
let ada: Actor;
let mue: ReturnType<typeof Bun.serve>;
let gate: Awaited<ReturnType<typeof previewGateway>>;
let app: ReturnType<typeof Bun.serve>;
/** An app that is plain bytes, for what a well-behaved server does not do; the previews it serves. */
let rude: Server;
const rudes = new Set<string>();
/** How many bytes of body the rude app handed to its socket, by path. */
const wrote: Record<string, number> = {};
const LARGE = 80_000_000;
/** The rude app's connections open now. */
const calls = new Set<Socket>();
const tunnels = new Tunnels();
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
/** What reached the app, newest last. */
const reached: { method: string; path: string; headers: Record<string, string>; body: number }[] = [];
const wrappers: ReturnType<typeof tunnelTo>[] = [];
/** Holds the app's `/half` answer open: it never settles. */
const held = new Promise<void>(() => {});
/** What each wrapper runs. */
/** Shorter than live: an ended connection is kept for 0.5 s, not 5. */
const WAITS = { linger: 1_000, close: 500 };
const runs: Record<string, Set<string>> = { bot: new Set(), bot2: new Set() };

beforeAll(async () => {
  process.env["MUE_LOG"] = "0";
  env = await testEnv();
  ada = env.actor("ada");
  const d = await createDraft(env.ctx, ada.memberId, {
    "people/members/own.yaml": member("own", "human"),
    "people/members/opr.yaml": member("opr", "human", "capabilities: [operator]\n"),
    "people/members/rdr.yaml": member("rdr", "human"),
    "people/members/out.yaml": member("out", "human"),
    "people/members/out2.yaml": member("out2", "human"),
    "people/members/bot.yaml": member("bot", "agent"),
    "people/members/bot2.yaml": member("bot2", "agent"),
    "channels/pgw/channel.yaml": `schema: 1\nid: ch_01pgw${"pgw".padEnd(21, "0")}\ntitle: pgw\nprocess:\n  run: ${JSON.stringify(RUN)}\n  exits:\n    done: { kind: settle, summary: { required: false } }\naccess:\n  grants:\n    read: [member:rdr, member:out2, member:own]\n    post: [member:own]\n    work: [member:bot, member:bot2]\n`,
  }, "gateway");
  await mergeDraft(env.ctx, ada, d.id, d.version, d.diff_hash);
  const snap = await active(env.ctx);
  for (const m of ["ada", "own", "opr", "rdr", "out", "out2", "bot", "bot2"]) ids[m] = snap.byHandle.get(m)!;
  env.ctx.previewDomain = "preview.localhost";
  gate = await previewGateway(env.ctx, tunnels, { port: 0, recheck: 200, stall: 4_000, waits: WAITS, bun: PREVIEW_BUN });
  const { upgradeWebSocket, websocket } = createBunWebSocket();
  const routes = buildApp(env.ctx, { upgradeWebSocket, tunnels });
  mue = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: routes.fetch, websocket });
  env.ctx.publicUrl = `http://127.0.0.1:${mue.port}`;
  app = Bun.serve<{ path: string }>({
    port: 0, hostname: "127.0.0.1", idleTimeout: 60,
    async fetch(req, server) {
      const url = new URL(req.url);
      const seen = { method: req.method, path: url.pathname + url.search, headers: Object.fromEntries(req.headers), body: 0 };
      reached.push(seen);
      if (req.headers.has("upgrade") && url.pathname !== "/no-ws") return void server.upgrade(req, { data: { path: url.pathname } }) as never;
      seen.body = (await req.bytes()).length;
      switch (url.pathname) {
        case "/gzip": return new Response(gzipSync("x".repeat(5_000)), { headers: { "content-encoding": "gzip" } });
        case "/big": return new Response(new Uint8Array(3_000_000).fill(97));
        case "/cookies": return new Response("set", { headers: [["set-cookie", "a=1; Path=/; Domain=.preview.localhost; HttpOnly"], ["set-cookie", "b=2; domain = preview.localhost"], ["set-cookie", "__Host-mue_preview=mine; Path=/"]] });
        case "/away": return new Response(null, { status: 302, headers: { location: `http://localhost:${app.port}/there?x=1` } });
        case "/etag": return new Response(null, { status: 304, headers: { etag: "x" } });
        case "/events": return new Response(new ReadableStream({ start: (c) => c.enqueue("data: 1\n\n") }), { headers: { "content-type": "text/event-stream" } });
        case "/half": return new Response(new ReadableStream({ async start(c) { c.enqueue("half"); await held; c.close(); } }));
        case "/no-ws": return new Response("no sockets", { status: 426 });
        default: return new Response(`app ${req.method}`, { headers: { "x-app": "1", connection: "x-private", "x-private": "1" } });
      }
    },
    websocket: {
      maxPayloadLength: 16 * 1024 * 1024,
      open: (ws) => void ws.send("welcome"),
      message: (ws, m) => (m === "bye" ? ws.close(4001, "bye") : void ws.send(m)),
    },
  });
  rude = createServer((c) => {
    calls.add(c);
    c.on("error", () => {}).on("close", () => calls.delete(c)).on("data", () => {}).on("end", () => c.destroy());
    c.once("data", async (b: Buffer) => {
      const path = b.toString("latin1").split(" ")[1]!;
      wrote[path] = 0;
      const stream = async (size: number, piece = new Uint8Array(64_000).fill(97)) => {
        for (let left = size; left > 0 && !c.destroyed; left -= piece.length) {
          const more = c.write(piece.subarray(0, Math.min(left, piece.length)));
          wrote[path]! += Math.min(left, piece.length);
          if (!more) await room(c);
        }
        c.end();
      };
      if (path.startsWith("/endless")) c.write("HTTP/1.1 200 OK\r\n\r\n"), await stream(Infinity);
      if (path === "/large") c.write(`HTTP/1.1 200 OK\r\ncontent-length: ${LARGE}\r\n\r\n`), await stream(LARGE);
      if (path === "/drip") c.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n"), await stream(Infinity, new Uint8Array(Buffer.from("1\r\na\r\n".repeat(10_000))));
      if (path === "/interim") await stream(Infinity, new Uint8Array(Buffer.from("HTTP/1.1 100 Continue\r\n\r\n".repeat(2_000))));
      if (path === "/many") c.end(`HTTP/1.1 200 OK\r\n${Array.from({ length: 5_000 }, (_, i) => `a${i}:\r\n`).join("")}\r\n`);
      if (path === "/short") c.end("HTTP/1.1 200 OK\r\ncontent-length: 9\r\n\r\nhalf");
      if (path === "/clear") c.end("HTTP/1.1 200 OK\r\nClear-Site-Data: \"cookies\"\r\nclear-site-data: \"cache\", \"*\"\r\ncontent-length: 2\r\n\r\nok");
      if (path === "/refuse") c.end("HTTP/1.1 413 Too Large\r\ncontent-length: 3\r\n\r\nbig");
      if (path === "/unread") c.pause();
      if (path === "/ws-unread") c.pause(), c.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
      if (path === "/ws-endless") c.write("HTTP/1.1 101 Switching Protocols\r\n\r\n"), await stream(Infinity);
    });
  });
  await new Promise<void>((r) => rude.listen(0, "127.0.0.1", r));
  const rudePort = (rude.address() as { port: number }).port;
  for (const m of ["bot", "bot2"]) {
    const host = await createSession(env.ctx, ids[m]!, "host");
    tokens[m] = host;
    expect((await as(host, "POST", "/v1/host/hello", HELLO)).status).toBe(200);
    const t = tunnelTo({ server: env.ctx.publicUrl, token: () => host, portOf: (id) => (rudes.has(id) ? rudePort : runs[m]!.has(id) ? app.port! : null), log: () => {}, timing: { retryMin: 20 } });
    wrappers.push(t);
    t.want(true);
  }
  await until(() => ["bot", "bot2"].every((m) => {
    const s = tunnels.open(ids[m]!, "pv_probe");
    s?.reset();
    return !!s;
  }), "both tunnels");
});
afterAll(async () => {
  wrappers.forEach((t) => t.want(false));
  gate.stop();
  // Not awaited: in Bun 1.3 it never settles once a WebSocket was closed from the server.
  void mue.stop(true);
  void app.stop(true);
  rude.close();
  await env.close();
});
afterEach(() => void reached.splice(0));

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}
/** Until a socket takes more, or is closed. */
const room = (c: Socket) => new Promise<void>((r) => {
  const go = () => (c.off("drain", go).off("close", go), r());
  c.on("drain", go).on("close", go);
});
/** The wrappers' connections to the rude app, whatever state the kernel has them in. */
const ways = () => {
  const port = (rude.address() as { port: number }).port.toString(16).toUpperCase().padStart(4, "0");
  return readFileSync("/proc/net/tcp", "utf8").split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f[2]?.endsWith(`:${port}`) && f[3] !== "06").length;
};
/** The slowest of `n` of Mue's own answers, one after another, in ms. */
const slowest = async (n: number) => {
  let most = 0;
  for (let i = 0; i < n; i++) {
    const at = performance.now();
    await (await fetch(`${env.ctx.publicUrl}/v1/me`)).text();
    most = Math.max(most, performance.now() - at);
  }
  if (process.env["MUE_TEST_TIMES"]) console.log("slowest", most);
  return most;
};
const as = (token: string, method: string, path: string, body?: unknown) => fetch(`${env.ctx.publicUrl}${path}`, {
  method, redirect: "manual", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
});

/** A live preview of @own's thread, run by `bot`'s wrapper (or `bot2`'s). */
async function preview(o: { by?: "bot" | "bot2"; untrusted?: boolean } = {}) {
  const by = o.by ?? "bot";
  const th = await w.postRoot(env.ctx, { memberId: ids["own"]!, sessionKind: "cli" }, "pgw", { title: "T", body: "" });
  const offer = await (await as(tokens[by]!, "POST", "/v1/host/offer", { wait_ms: 0, thread: th.id })).json() as { claim_id: string; claim_token: string };
  await as(tokens[by]!, "POST", `/v1/claims/${offer.claim_id}/activate`);
  const { id } = await (await as(tokens[by]!, "POST", "/v1/host/previews", { claim_id: offer.claim_id })).json() as { id: string };
  expect((await as(tokens[by]!, "POST", `/v1/host/previews/${id}`, { state: "live", port: 47_100 })).status).toBe(200);
  await env.sql`update previews set port = ${app.port!} where id = ${id}`; // the app's, outside the wrapper's range
  if (o.untrusted) await env.sql`update threads set trust = 'untrusted' where id = ${th.id}`;
  runs[by]!.add(id);
  return { id, thread: th.id, claim: offer.claim_token, origin: previewOrigin(id, "preview.localhost", gate.port), host: new URL(previewOrigin(id, "preview.localhost", gate.port)).host };
}
type P = Awaited<ReturnType<typeof preview>>;
/** A request to a preview's origin, as a browser on it makes one. */
const visit = (p: P, path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  fetch(`http://127.0.0.1:${gate.port}${path}`, { redirect: "manual", decompress: false, ...init, headers: { host: p.host, ...init.headers } } as RequestInit);
/** The same, as the bytes that came until the connection closed. */
const raw = (p: P, path: string, cookie: string, port = gate.port) => new Promise<string>((done) => {
  let s = "";
  const c = connect(port, "127.0.0.1", () => c.write(`GET ${path} HTTP/1.1\r\nHost: ${p.host}\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`));
  c.on("data", (b) => void (s += b.toString("latin1"))).on("error", () => {}).on("close", () => done(s));
});
const session = (who: string) => createSession(env.ctx, ids[who]!, "browser");
/** Follow a person's open link to the preview's cookie. */
async function signedIn(p: P, who = "own") {
  const token = await session(who);
  const r = await fetch(`${env.ctx.publicUrl}/v1/previews/${p.id}/open`, { redirect: "manual", headers: { cookie: `mue_session=${token}` } });
  expect(r.status).toBe(302);
  const to = new URL(r.headers.get("location")!);
  expect(to.origin).toBe(p.origin);
  const back = await visit(p, to.pathname + to.search);
  expect(back.status).toBe(303);
  return { cookie: back.headers.get("set-cookie")!.split(";")[0]!, ticket: to.pathname + to.search, mue: token };
}
const own = (p: P, cookie: string) => ({ origin: p.origin, cookie, "sec-fetch-site": "same-origin" });
const socket = (p: P, headers: Record<string, string>, path = "/ws", protocols: string[] = []) => {
  const ws = new WebSocket(`ws://127.0.0.1:${gate.port}${path}`, { headers: { host: p.host, ...headers }, protocols } as never);
  ws.binaryType = "arraybuffer";
  const got: unknown[] = [];
  const state = { ws, got, closed: null as null | { code: number; reason: string }, opened: false };
  ws.onopen = () => void (state.opened = true);
  ws.onmessage = (e) => void got.push(e.data);
  ws.onclose = (e) => void (state.closed = { code: e.code, reason: e.reason });
  return state;
};

describe("signing in", () => {
  test("a ticket from Mue becomes the preview's own cookie, once, and leaves the address", async () => {
    const p = await preview();
    const open = await fetch(`${env.ctx.publicUrl}/v1/previews/${p.id}/open`, { redirect: "manual", headers: { cookie: `mue_session=${await session("own")}` } });
    expect([open.headers.get("referrer-policy"), open.headers.get("cache-control")]).toEqual(["no-referrer", "no-store"]);
    const at = new URL(open.headers.get("location")!);
    const first = await visit(p, at.pathname + at.search);
    const cookie = first.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-mue_preview=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=43200$/);
    expect([first.status, first.headers.get("location"), first.headers.get("referrer-policy")]).toEqual([303, "/__mue/auth", "no-referrer"]);
    // The next step sees that the browser kept it; one that did not is told, not sent round again.
    expect((await visit(p, "/__mue/auth", { headers: { cookie: cookie.split(";")[0]! } })).headers.get("location")).toBe("/");
    expect(await (await visit(p, "/__mue/auth")).text()).toContain("did not keep this preview's cookie");
    expect(await (await visit(p, "/", { headers: { cookie: cookie.split(";")[0]! } })).text()).toBe("app GET");
    // Used, it is worth nothing; nothing in the database would let anyone in.
    const again = await visit(p, at.pathname + at.search);
    expect([again.status, again.headers.get("set-cookie")]).toEqual([401, null]);
    const [row] = await env.sql`select * from preview_viewers where preview_id = ${p.id} and token_hash is not null`;
    expect(JSON.stringify(row)).not.toContain(cookie.split(/[=;]/)[1]!);
    expect(JSON.stringify(row)).not.toContain(at.searchParams.get("t")!);
  });

  test("an old ticket, another preview's, and none at all are refused", async () => {
    const p = await preview();
    const q = await preview();
    const ticketOf = async () => new URL((await as(await session("own"), "GET", `/v1/previews/${p.id}/open`)).headers.get("location")!).search;
    const t = await ticketOf();
    expect((await visit(q, `/__mue/auth${t}`)).status).toBe(401);
    await env.sql`update preview_viewers set expires_at = now() - interval '1 second' where preview_id = ${p.id}`;
    expect((await visit(p, `/__mue/auth${t}`)).status).toBe(401);
    const fresh = await ticketOf();
    expect((await env.sql<{ s: number }[]>`select extract(epoch from expires_at - now())::float s from preview_viewers where preview_id = ${p.id} order by expires_at desc limit 1`)[0]!.s).toBeWithin(55, 61);
    expect((await visit(q, `/__mue/auth${fresh}`)).status).toBe(401); // trying it elsewhere does not use it up
    expect((await visit(p, `/__mue/auth${fresh}`)).status).toBe(303);
    for (const bad of ["?t=", "?t=nope"]) expect((await visit(p, `/__mue/auth${bad}`)).status).toBe(401);
  });

  test("without the cookie a visit goes back to Mue, anything else is refused, and nothing reaches the app", async () => {
    const p = await preview();
    const q = await preview();
    const { cookie } = await signedIn(q);
    for (const headers of [{}, { cookie: "__Host-mue_preview=nope" }, { cookie }, { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none" }] as Record<string, string>[]) {
      const r = await visit(p, "/secret", { headers });
      expect([r.status, r.headers.get("location")]).toEqual([303, `${env.ctx.publicUrl}/v1/previews/${p.id}/open`]);
    }
    expect((await visit(p, "/a.js", { headers: { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" } })).status).toBe(401);
    expect((await visit(p, "/", { method: "POST", body: "x", headers: { origin: p.origin } })).status).toBe(401);
    const s = socket(p, { origin: p.origin });
    await until(() => !!s.closed, "the refusal");
    expect(s.opened).toBe(false);
    expect(reached).toEqual([]);
  });

  test("signed out, the open link leads to signing in; for a page it says no in words", async () => {
    const p = await preview();
    const open = (headers: Record<string, string>, id = p.id) => fetch(`${env.ctx.publicUrl}/v1/previews/${id}/open`, { redirect: "manual", headers });
    const html = { accept: "text/html,*/*" };
    const out = await open(html);
    expect([out.status, out.headers.get("location")]).toEqual([302, `/previews/${p.id}`]);
    expect((await open({})).status).toBe(401);
    // Someone who then signs in with a login link, in a page of its own, goes on to it as well; only once.
    const jar = out.headers.get("set-cookie")!;
    expect(jar).toMatch(/^mue_next_preview=pv_\w{26}; Max-Age=600; Path=\/login; HttpOnly; SameSite=Lax$/);
    const login = async (cookie: string) => fetch(`${env.ctx.publicUrl}/login?t=${(await issueTicketAs(env.ctx, ada, "login", "own")).ticket}`, { redirect: "manual", headers: { cookie } });
    const back = await login(jar.split(";")[0]!);
    expect(back.headers.get("location")).toBe(`/v1/previews/${p.id}/open`);
    expect(back.headers.getSetCookie().find((c) => c.startsWith("mue_next_preview="))).toContain("Max-Age=0");
    for (const cookie of ["", "mue_next_preview=//evil.com"]) expect((await login(cookie)).headers.get("location")).toBe("/");
    const no = await open({ ...html, cookie: `mue_session=${await session("out")}` });
    expect([no.status, no.headers.get("content-type")]).toEqual([404, "text/plain; charset=UTF-8"]);
    expect((await open({ cookie: `mue_session=${await session("out")}` })).status).toBe(404);
    expect((await open(html, "%2f%2fevil.com")).status).toBe(404);
  });

  test("it serves nothing of Mue's, and no host but a preview's", async () => {
    const p = await preview();
    const { cookie, mue: token } = await signedIn(p);
    for (const path of ["/v1/me", "/v1/previews", "/login?t=x"]) expect(await (await visit(p, path, { headers: { cookie: `${cookie}; mue_session=${token}`, authorization: `Bearer ${token}` } })).text()).toBe("app GET");
    // Nor Mue's page policy: an app's pages load what they load.
    for (const h of ["content-security-policy", "x-content-type-options", "referrer-policy"]) expect([h, (await visit(p, "/", { headers: { cookie } })).headers.get(h)]).toEqual([h, null]);
    expect((await visit(p, "/__mue/other", { headers: { cookie } })).status).toBe(404);
    for (const host of ["127.0.0.1", "preview.localhost", `x.${p.host}`, "localhost:7421"]) expect((await visit({ ...p, host }, "/", { headers: { cookie } })).status).toBe(404);
  });
});

describe("previews are kept apart", () => {
  test("another origin, another preview and a missing origin are refused before the app", async () => {
    const p = await preview();
    const q = await preview();
    const { cookie } = await signedIn(p);
    const no: [string, RequestInit & { headers: Record<string, string> }][] = [
      ["a write from another preview", { method: "POST", headers: { cookie, origin: q.origin, "sec-fetch-site": "same-site" } }],
      ["a write from another site", { method: "POST", headers: { cookie, origin: "https://evil.example" } }],
      ["a write from this host on another scheme", { method: "DELETE", headers: { cookie, origin: p.origin.replace("http:", "https:") } }],
      ["a write that names no origin", { method: "PUT", headers: { cookie } }],
      ["a write from a null origin", { method: "POST", headers: { cookie, origin: "null" } }],
      ["a read from another preview's page", { headers: { cookie, origin: q.origin } }],
      ["a script tag on another preview", { headers: { cookie, "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" } }],
      ["a frame on another preview", { headers: { cookie, "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" } }],
      ["an image on another site", { headers: { cookie, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" } }],
    ];
    for (const [what, init] of no) expect([what, (await visit(p, "/x", init)).status]).toEqual([what, 403]);
    for (const origin of [q.origin, "https://evil.example", undefined]) {
      const s = socket(p, { cookie, ...(origin ? { origin } : {}) });
      await until(() => !!s.closed, "the refusal");
      expect(s.opened).toBe(false);
    }
    expect(reached).toEqual([]);
    // Its own page may do all of it, and a link from another preview may lead here.
    expect((await visit(p, "/x", { method: "POST", body: "abc", headers: own(p, cookie) })).status).toBe(200);
    expect((await visit(p, "/x", { headers: { cookie, "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } })).status).toBe(200);
  });

  test("a wrapper is asked only for its own previews, and refuses an ID that is not one", async () => {
    const p = await preview({ by: "bot2" });
    const { cookie } = await signedIn(p);
    runs["bot"]!.add(p.id); // even if the other wrapper would serve that ID
    runs["bot2"]!.delete(p.id);
    const r = await visit(p, "/", { headers: { cookie } });
    expect([r.status, await r.text()]).toEqual([502, "The preview did not answer: no such preview here.\n"]);
    expect(reached).toEqual([]);
    runs["bot2"]!.add(p.id);
    expect((await visit(p, "/", { headers: { cookie } })).status).toBe(200);
  });
});

describe("what passes through", () => {
  test("the app sees itself visited at localhost, and nothing of the gateway's or the viewer's connection", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    await visit(p, "/a%20b/..;/c?d=%2F&e", { method: "POST", body: "hello", headers: { ...own(p, `theme=dark; ${cookie}; x=y`), "x-forwarded-for": "9.9.9.9", "x-forwarded-host": "evil", forwarded: "for=9.9.9.9", "x-custom": "kept", authorization: "Basic abc", connection: "x-hop", "x-hop": "1" } });
    const [r] = reached;
    expect(r).toMatchObject({ method: "POST", path: "/a%20b/..;/c?d=%2F&e", body: 5 });
    expect(r!.headers).toMatchObject({ host: `localhost:${app.port}`, origin: `http://localhost:${app.port}`, cookie: "theme=dark; x=y", "x-forwarded-host": p.host, "x-forwarded-proto": "http", "x-custom": "kept", authorization: "Basic abc", "content-length": "5" });
    expect(Object.keys(r!.headers).filter((k) => ["x-forwarded-for", "forwarded", "x-hop"].includes(k))).toEqual([]);
    reached.splice(0);
    await visit(p, "/", { headers: { cookie } });
    expect(reached[0]!.headers["cookie"]).toBeUndefined();
    expect(reached[0]!.headers["origin"]).toBeUndefined();
  });

  test("bodies of any size, encodings, statuses, redirects and cookies come back right", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    const get = (path: string, init: RequestInit = {}) => visit(p, path, { ...init, headers: { cookie } });
    const big = await get("/big");
    expect((await big.bytes()).length).toBe(3_000_000);
    const zip = await get("/gzip");
    expect(zip.headers.get("content-encoding")).toBe("gzip");
    expect(Buffer.from(Bun.gunzipSync(await zip.bytes())).toString()).toBe("x".repeat(5_000));
    expect([(await get("/etag")).status, (await get("/etag")).headers.get("etag")]).toEqual([304, "x"]);
    const head = await get("/big", { method: "HEAD" });
    expect([head.status, head.headers.get("content-length"), (await head.text()).length]).toEqual([200, "3000000", 0]);
    expect((await get("/away")).headers.get("location")).toBe("/there?x=1");
    // For this preview alone, and never the gateway's own.
    expect((await get("/cookies")).headers.getSetCookie()).toEqual(["a=1; Path=/; HttpOnly", "b=2"]);
    const plain = await get("/");
    expect([plain.headers.get("x-app"), plain.headers.get("x-private")]).toEqual(["1", null]);
    // An upload whose length nobody said.
    const parts = new ReadableStream({ async start(c) { for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(50_000)); c.close(); } });
    expect((await visit(p, "/up", { method: "POST", body: parts, headers: own(p, cookie) })).status).toBe(200);
    expect(reached.at(-1)).toMatchObject({ path: "/up", body: 2_000_000 });
    const framing = (await raw(p, "/big", cookie)).toLowerCase().split("\r\n\r\n")[0]!;
    expect(framing.includes("content-length") && framing.includes("transfer-encoding")).toBe(false);
  });

  test("many requests at once, and events as they happen", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    const all = await Promise.all(Array.from({ length: 150 }, (_, i) => visit(p, i % 10 ? `/m${i}.js` : "/big", { headers: { cookie } }).then(async (r) => [r.status, (await r.bytes()).length])));
    expect(all.filter(([s]) => s !== 200)).toEqual([]);
    expect(all.filter(([, n]) => n === 3_000_000)).toHaveLength(15);
    const events = await visit(p, "/events", { headers: { cookie } });
    const { value } = await events.body!.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("data: 1\n\n");
  });

  test("a WebSocket carries text, bytes and large messages both ways, its protocol, and either side's close", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    const s = socket(p, { cookie, origin: p.origin }, "/ws?token=a", ["vite-hmr"]);
    await until(() => s.got.length === 1, "the app's first message");
    expect(s.got).toEqual(["welcome"]);
    expect(reached[0]).toMatchObject({ path: "/ws?token=a", headers: { host: `localhost:${app.port}`, origin: `http://localhost:${app.port}`, "sec-websocket-protocol": "vite-hmr" } });
    expect(reached[0]!.headers["cookie"]).toBeUndefined();
    s.ws.send("é");
    s.ws.send(new Uint8Array([0, 255]));
    s.ws.send(new Uint8Array(4_000_000));
    s.ws.send("last");
    await until(() => s.got.length === 5, "the echoes");
    expect(s.got.map((m) => (typeof m === "string" ? m : (m as ArrayBuffer).byteLength))).toEqual(["welcome", "é", 2, 4_000_000, "last"]);
    s.ws.send("bye");
    await until(() => !!s.closed, "the app's close");
    expect(s.closed).toEqual({ code: 4001, reason: "bye" });
    const no = await visit(p, "/no-ws", { headers: { ...own(p, cookie), connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "wip9r2GgSUqVJb/Ew9U+2w==", "sec-websocket-version": "13" } });
    expect(no.status).toBe(426);
  });
});

describe("neither side is kept in memory for the other", () => {
  /** A viewer that sends `head`, then reads nothing until told; it may go on sending a body of `size` bytes. */
  const stalled = (p: P, first: string, cookie: string, headers = "", size = 0, reading = false) => {
    const v = { c: null as unknown as Socket, sent: 0, got: 0, closed: false };
    v.c = connect(gate.port, "127.0.0.1", async () => {
      if (!reading) v.c.pause(); // before it is connected, Bun forgets it
      v.c.write(`${first} HTTP/1.1\r\nHost: ${p.host}\r\nOrigin: ${p.origin}\r\nCookie: ${cookie}\r\n${headers}\r\n`);
      const piece = new Uint8Array(250_000);
      while (v.sent < size && !v.closed) {
        const more = v.c.write(piece);
        v.sent += piece.length;
        if (!more) await room(v.c);
      }
    });
    v.c.on("error", () => {}).on("close", () => (v.closed = true));
    return v;
  };
  const UPGRADE = "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: wip9r2GgSUqVJb/Ew9U+2w==\r\n";
  /** Waits until `n` grows no more, and says what it is then. */
  const settled = async (n: () => number) => {
    for (let was = -1; was !== n() || !was; await Bun.sleep(400)) {
      was = n();
      if (was > 2e9) break; // it never will
    }
    return n();
  };
  const rudely = async () => {
    const p = await preview();
    rudes.add(p.id);
    return { p, ...(await signedIn(p)) };
  };
  /** What the kernel holds for the three sockets on the way, and the tunnel's window; far less than what is offered. */
  const ROOM = 30_000_000;

  test("a viewer that stops reading holds the app back, and no other viewer", async () => {
    const { p, cookie } = await rudely();
    const before = process.memoryUsage.rss();
    const views = ["/endless", "/large", "/ws-endless"].map((path) => stalled(p, `GET ${path}`, cookie, path.startsWith("/ws") ? UPGRADE : ""));
    await until(() => ["/endless", "/large", "/ws-endless"].every((path) => (wrote[path] ?? 0) > 0), "the answers to begin");
    const other = await preview();
    const { cookie: theirs } = await signedIn(other);
    expect((await (await visit(other, "/big", { headers: { cookie: theirs } })).bytes()).length).toBe(3_000_000);
    for (const path of ["/endless", "/large", "/ws-endless"]) expect([path, (await settled(() => wrote[path]!)) < ROOM]).toEqual([path, true]);
    expect(process.memoryUsage.rss() - before).toBeLessThan(150_000_000);
    // Reading on, it gets the rest; leaving, it ends the app's work.
    const large = views[1]!;
    let got = 0;
    let end = "";
    large.c.on("data", (b: Buffer) => {
      got += b.length;
      end = b.subarray(-1).toString();
    }).resume();
    await until(() => large.closed, "the rest of the answer", 15_000);
    expect([wrote["/large"], got > LARGE && got < LARGE + 1_000, end]).toEqual([LARGE, true, "a"]);
    views[0]!.c.destroy();
    views[2]!.c.destroy();
    await until(() => calls.size === 0, "the app to be let go");
  }, 40_000);

  test("an answer that was all sent reaches a viewer that reads it only after the gateway let go", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    const v = stalled(p, "GET /big", cookie);
    await Bun.sleep(WAITS.close * 3); // longer than an ended connection is kept
    v.c.on("data", (b: Buffer) => void (v.got += b.length)).resume();
    await until(() => v.closed, "the rest of the answer");
    expect(v.got).toBeGreaterThan(3_000_000);
  }, 20_000);

  test("an answer whose last bytes still wait for a slow viewer when it ends is not cut short", async () => {
    let sent = 0;
    let waiting = 0;
    const server = createServer(async (c) => {
      const viewer = new Viewer(c, WAITS);
      const piece = new Uint8Array(64_000).fill(97);
      // More than the kernel takes: the last piece waits here, and the answer ends while it does.
      while (!c.writableLength) {
        void viewer.write(piece);
        sent += piece.length;
        await Bun.sleep(1);
      }
      viewer.done();
      viewer.end();
      waiting = c.writableLength;
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const v = { got: 0, closed: false };
    const c = connect((server.address() as { port: number }).port, "127.0.0.1", () => void c.pause());
    c.on("error", () => {}).on("close", () => (v.closed = true));
    try {
      await until(() => waiting > 0, "the answer to end with bytes waiting");
      await Bun.sleep(WAITS.close * 3); // longer than an ended connection is kept once its last byte is out
      c.on("data", (b: Buffer) => void (v.got += b.length)).resume();
      await until(() => v.closed, "the rest of the answer");
      expect(v.got).toBe(sent);
    } finally {
      c.destroy();
      server.close();
    }
  }, 20_000);

  test("uploads the app does not read stay with their viewers, all together too", async () => {
    const { p, cookie } = await rudely();
    const SIZE = 60_000_000;
    const before = process.memoryUsage.rss();
    const views = [
      ...Array.from({ length: 6 }, () => stalled(p, "POST /unread", cookie, `Content-Length: ${SIZE}\r\n`, SIZE)),
      stalled(p, "GET /ws-unread", cookie, UPGRADE, SIZE),
    ];
    await until(() => views.every((v) => v.sent > 0), "the uploads to begin");
    await settled(() => views.reduce((n, v) => n + v.sent, 0));
    expect(views.filter((v) => v.sent >= ROOM)).toEqual([]);
    expect(process.memoryUsage.rss() - before).toBeLessThan(150_000_000);
    // Nothing more is read from them, so nobody sees one leave: the app is given up instead.
    let said = "";
    views[0]!.c.on("data", (b: Buffer) => void (said += b.toString("latin1"))).resume();
    await until(() => said.includes("the app stopped reading"), "the app to be given up", 10_000);
    expect(said).toStartWith("HTTP/1.1 502 ");
    if (process.platform === "linux") await until(() => ways() === 0, "the wrapper to let go of the app", 10_000);
    views.forEach((v) => v.c.destroy());
  }, 40_000);

  test.skipIf(process.platform !== "linux")("revoked, an upload the app does not read leaves nothing at the wrapper", async () => {
    const { p, cookie } = await rudely();
    // The last one is small enough to have left its viewer altogether.
    const views = [stalled(p, "POST /unread", cookie, "Content-Length: 60000000\r\n", 60_000_000), stalled(p, "GET /ws-unread", cookie, UPGRADE, 60_000_000), stalled(p, "GET /ws-unread", cookie, UPGRADE, 1_000_000)];
    await until(() => ways() === 3 && views.every((v) => v.sent > 0), "the uploads to begin");
    await Bun.sleep(300);
    expect((await as(await createSession(env.ctx, ids["own"]!, "cli"), "POST", `/v1/previews/${p.id}/revoke`)).status).toBe(200);
    await until(() => ways() === 0, "the wrapper to let go of the app", 2_000); // sooner than the app is given up
    views.forEach((v) => v.c.destroy());
  }, 20_000);

  test("an answer that comes before the upload was read arrives, and one that breaks off arrives broken", async () => {
    const { p, cookie } = await rudely();
    const early = stalled(p, "POST /refuse", cookie, "Content-Length: 5000000\r\n", 5_000_000, true);
    let said = "";
    early.c.on("data", (b: Buffer) => void (said += b.toString("latin1")));
    await until(() => said.endsWith("big"), "the refusal");
    expect(said).toStartWith("HTTP/1.1 413 ");
    early.c.destroy();
    const short = (await raw(p, "/short", cookie)).toLowerCase();
    expect([short.includes("content-length: 9"), short.endsWith("\r\n\r\nhalf")]).toEqual([true, true]);
    await expect(visit(p, "/short", { headers: { cookie } }).then((r) => r.bytes())).rejects.toThrow();
  });

  test("an answer in tiny pieces, or one that never comes to its point, holds up nobody else", async () => {
    const { p, cookie } = await rudely();
    const views = Array.from({ length: 10 }, () => stalled(p, "GET /drip", cookie, "", 0, true));
    let got = 0;
    for (const v of views) v.c.on("data", (b: Buffer) => void (got += b.length));
    await until(() => got > 1_000_000, "the answers to begin");
    expect(await slowest(20)).toBeLessThan(400);
    views.forEach((v) => v.c.destroy());
    for (const [path, why] of [["/interim", "does not come to an end"], ["/many", "too many headers"]] as const) {
      const r = await visit(p, path, { headers: { cookie } });
      expect([r.status, (await r.text()).includes(why)]).toEqual([502, true]);
    }
  }, 40_000);

  test("a preview cannot clear the cookies of the others", async () => {
    const { p, cookie } = await rudely();
    const r = await visit(p, "/clear", { headers: { cookie } });
    expect([await r.text(), r.headers.get("clear-site-data")]).toEqual(["ok", null]);
  });
});

describe("the listener", () => {
  const send = (bytes: string, port = gate.port) => new Promise<string>((done) => {
    let s = "";
    const c = connect(port, "127.0.0.1", () => c.write(bytes));
    c.on("data", (b) => void (s += b.toString("latin1"))).on("error", () => {}).on("close", () => done(s));
  });
  test("answers one request on a connection, whatever follows it, and none that is not HTTP/1.1", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    const get = `GET /1 HTTP/1.1\r\nHost: ${p.host}\r\nCookie: ${cookie}\r\n\r\n`;
    const once = await send(get + get.replace("/1", "/2"));
    expect([once.match(/HTTP\/1\.1 200/g)?.length, once.toLowerCase().includes("connection: close"), reached.map((r) => r.path)]).toEqual([1, true, ["/1"]]);
    await Promise.all(["hello\r\n\r\n", get.replace("HTTP/1.1", "HTTP/1.0"), get.replace("\r\n\r\n", "\r\nTransfer-Encoding: chunked\r\nContent-Length: 3\r\n\r\n")].map(async (bad) => expect(await send(bad)).toStartWith("HTTP/1.1 400 ")));
    expect(await send("HEAD / HTTP/1.1\r\nHost: nope\r\n\r\n")).toMatch(/^HTTP\/1\.1 404 [^]*\r\n\r\n$/);
    expect(await send(`POST /up HTTP/1.1\r\nHost: ${p.host}\r\nOrigin: ${p.origin}\r\nCookie: ${cookie}\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\nab`)).toMatch(/^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 /);
    expect(reached.map((r) => [r.path, r.body])).toEqual([["/1", 0], ["/up", 2]]);
  });

  test("refuses a request of many headers unread, and answers the others meanwhile", async () => {
    const many = `GET / HTTP/1.1\r\nHost: nobody\r\n${Array.from({ length: 10_000 }, (_, i) => `${i.toString(36)}:\r\n`).join("")}\r\n`;
    const all = Promise.all(Array.from({ length: 10 }, () => send(many)));
    expect(await slowest(20)).toBeLessThan(400);
    for (const s of await all) expect(s).toMatch(/^HTTP\/1\.1 400 [^]*too many headers/);
    expect(await send(`GET / HTTP/1.1\r\nHost: nobody\r\n${"a: b\r\n".repeat(150)}\r\n`)).toStartWith("HTTP/1.1 404 ");
  });

  test("tells a viewer its body cannot be read, and cuts off one that says nothing", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    const post = (origin: string, rest: string) => `POST /up HTTP/1.1\r\nHost: ${p.host}\r\nOrigin: ${origin}\r\nCookie: ${cookie}\r\n${rest}`;
    expect(await send(post(p.origin, "Transfer-Encoding: chunked\r\n\r\nzz\r\n"))).toMatch(/^HTTP\/1\.1 400 [^]*bad chunk/);
    const quick = await previewGateway({ ...env.ctx }, tunnels, { port: 0, head: 200, idle: 200, bun: PREVIEW_BUN });
    try {
      const at = previewOrigin(p.id, "preview.localhost", quick.port);
      expect(await send("GET / HTTP/1.1\r\nHost:", quick.port)).toBe("");
      expect(await send(post(at, "Content-Length: 5\r\n\r\nab"), quick.port)).not.toContain("200 OK");
      // An open WebSocket may be quiet as long as it likes.
      let closed = false;
      const ws = new WebSocket(`ws://127.0.0.1:${quick.port}/ws`, { headers: { host: new URL(at).host, origin: at, cookie } } as never);
      ws.onclose = () => void (closed = true);
      await new Promise((r) => (ws.onmessage = r));
      await Bun.sleep(500);
      expect(closed).toBe(false);
      ws.close();
    } finally {
      quick.stop();
    }
  });

  test("a refusal closes at once without a body, reads little of one, and is seen by whoever goes on sending", async () => {
    const at = performance.now();
    expect(await send("GET / HTTP/1.1\r\nHost: nobody\r\n\r\n")).toStartWith("HTTP/1.1 404 ");
    expect(performance.now() - at).toBeLessThan(1_000); // not after the 2 seconds a sender gets
    let said = "";
    let closed = false;
    const c = connect(gate.port, "127.0.0.1", async () => {
      c.write("POST / HTTP/1.1\r\nHost: nobody\r\nContent-Length: 999999999999\r\n\r\n");
      for (; !closed; await Bun.sleep(1)) c.write(new Uint8Array(64_000));
    });
    c.on("data", (b) => void (said += b.toString("latin1"))).on("error", () => {}).on("close", () => void (closed = true));
    await until(() => closed, "the connection to be closed");
    expect(said).toMatch(/^HTTP\/1\.1 404 [^]*no preview at this address/);
  });

  test("a viewer that never closes its side is let go soon after its answer", async () => {
    let gone = false;
    const server = createServer((c) => {
      c.on("close", () => void (gone = true));
      const viewer = new Viewer(c, { linger: 50, close: 50 });
      viewer.done();
      void viewer.write(Buffer.from("no"));
      viewer.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const c = connect({ port: (server.address() as { port: number }).port, host: "127.0.0.1", allowHalfOpen: true });
    c.on("data", () => {}).on("error", () => {});
    try {
      await until(() => gone, "the connection to be dropped");
    } finally {
      c.destroy();
      server.close();
    }
  });

  test("one that sends on and on after its request is cut off, though the app has not answered", async () => {
    const p = await preview();
    rudes.add(p.id);
    const { cookie } = await signedIn(p);
    let closed = false;
    const c = connect(gate.port, "127.0.0.1", async () => {
      c.write(`GET /unread HTTP/1.1\r\nHost: ${p.host}\r\nCookie: ${cookie}\r\n\r\n`);
      for (; !closed; await Bun.sleep(1)) c.write(new Uint8Array(64_000));
    });
    c.on("error", () => {}).on("close", () => void (closed = true));
    await until(() => closed, "the connection to be cut");
  });

  test("one that cannot listen leaves nothing behind", async () => {
    let following = 0;
    const tailer = { subscribe: () => (following++, () => void following--) } as never;
    const was = env.ctx.previewPort;
    await expect(previewGateway(env.ctx, tunnels, { port: gate.port, tailer, bun: PREVIEW_BUN })).rejects.toThrow("MUE_PREVIEW_PORT");
    expect([following, env.ctx.previewPort]).toEqual([0, was]);
    const second = await previewGateway({ ...env.ctx }, tunnels, { port: 0, tailer, bun: PREVIEW_BUN });
    expect(following).toBe(1);
    second.stop();
    expect(following).toBe(0);
  });
  test("it does not start on too old a Bun, this one included", async () => {
    const ctx = { ...env.ctx };
    delete ctx.previewPort;
    for (const bun of ["1.3.3", ...(bunTooOld(Bun.version) ? [undefined] : [])]) {
      await expect(previewGateway(ctx, tunnels, { port: 0, ...(bun ? { bun } : {}) })).rejects.toThrow("live previews need Bun 1.4.4 or later");
    }
    expect(ctx.previewPort).toBeUndefined();
  });
});

describe("access is asked again", () => {
  /** A viewer with a page, an event stream and a WebSocket open; whether each still is. */
  const watching = async (p: P, who = "own") => {
    const { cookie, mue: token } = await signedIn(p, who);
    const s = socket(p, { cookie, origin: p.origin });
    await until(() => s.got.length === 1, "the socket");
    const events = { over: false };
    void (await visit(p, "/events", { headers: { cookie } })).bytes().catch(() => {}).finally(() => (events.over = true));
    const gets = async () => (await visit(p, "/", { headers: { cookie } })).status === 200;
    return { gets, token, over: () => !!s.closed && events.over, still: () => !s.closed && !events.over };
  };

  test("revoke ends every session, ticket and open connection, and the sharing; the preview stays", async () => {
    const p = await preview();
    const token = await createSession(env.ctx, ids["own"]!, "cli");
    expect(await (await as(token, "POST", `/v1/previews/${p.id}/share`)).json()).toEqual({ id: p.id, shared: true });
    const mine = await watching(p);
    const reader = await watching(p, "rdr");
    const other = await watching(await preview());
    const ticket = new URL((await as(token, "GET", `/v1/previews/${p.id}/open`)).headers.get("location")!);
    expect((await as(token, "POST", `/v1/previews/${p.id}/revoke`)).status).toBe(200);
    expect([await mine.gets(), await reader.gets(), await other.gets()]).toEqual([false, false, true]);
    expect((await visit(p, ticket.pathname + ticket.search)).status).toBe(401);
    await until(() => mine.over() && reader.over(), "the open connections to end", 10_000);
    expect(other.still()).toBe(true);
    expect((await env.sql`select state from previews where id = ${p.id}`)[0]!["state"]).toBe("live");
    // A default viewer opens it again; a reader needs it shared again.
    await signedIn(p);
    expect((await as(await session("rdr"), "GET", `/v1/previews/${p.id}/open`)).status).toBe(404);
  }, 20_000);

  test("unsharing, a thread turned untrusted, a sign-out, a suspension and the preview's end each do", async () => {
    const token = await createSession(env.ctx, ids["own"]!, "cli");
    const gone = async (what: string, change: (p: P, v: Awaited<ReturnType<typeof watching>>) => Promise<unknown>, who = "rdr") => {
      const p = await preview();
      await as(token, "POST", `/v1/previews/${p.id}/share`);
      const v = await watching(p, who);
      expect(await v.gets()).toBe(true);
      await change(p, v);
      expect([what, await v.gets()]).toEqual([what, false]);
      await until(v.over, `the open connections to end: ${what}`, 10_000);
    };
    await Promise.all([
      gone("unshared", (p) => as(token, "POST", `/v1/previews/${p.id}/share`, { undo: true })),
      gone("untrusted", (p) => env.sql`update threads set trust = 'untrusted' where id = ${p.thread}`),
      gone("untrusted, for an operator", (p) => env.sql`update threads set trust = 'untrusted' where id = ${p.thread}`, "opr"),
      gone("signed out of Mue", async (_p, v) => revokeSession(env.ctx, (await env.sql<{ id: string }[]>`select id from sessions where token_hash = ${new Bun.CryptoHasher("sha256").update(v.token).digest("hex")}`)[0]!.id)),
      gone("its provider sign-in ran out", (_p, v) => env.sql`update sessions set reauth_at = now() where token_hash = ${new Bun.CryptoHasher("sha256").update(v.token).digest("hex")}`),
      gone("ended", (p) => w.threadVerb(env.ctx, ada, p.thread, "cancel")),
      gone("ran out", (p) => env.sql`update preview_viewers set expires_at = now() where preview_id = ${p.id}`),
      gone("suspended", () => people.suspend(env.ctx, ada, "out2", true), "out2"),
    ]);
  }, 20_000);

  test("a suspension, or a sign-in account its provider refuses, closes what its member has open at once, not at the next look", async () => {
    const tailer = new Tailer(env.sql, 20);
    await tailer.start();
    const second = await previewGateway({ ...env.ctx }, tunnels, { port: 0, tailer, recheck: 600_000, waits: WAITS, bun: PREVIEW_BUN });
    try {
      const p = await preview();
      const open = async (who: string) => {
        const v = { over: false };
        void raw(p, "/half", (await signedIn(p, who)).cookie, second.port).then(() => (v.over = true));
        return v;
      };
      const [opr, own] = [await open("opr"), await open("own")];
      await until(() => reached.filter((r) => r.path === "/half").length === 2, "the app to be asked");
      await people.suspend(env.ctx, ada, "opr", true);
      await until(() => opr.over, "the open connection to end");
      expect(own.over).toBe(false);
      // As a check of its account does (`sso-check.ts`).
      await tx(env.sql, async (t) => {
        await t`update sessions set revoked_at = now() where member_id = ${ids["own"]!} and id in (select session_id from preview_viewers where preview_id = ${p.id})`;
        await emit(t, { kind: "identity.refused", payload: { member_id: ids["own"]! } });
      });
      await until(() => own.over, "the other open connection to end");
    } finally {
      second.stop();
      tailer.stop();
      await people.suspend(env.ctx, ada, "opr", false);
    }
  });

  test("use is recorded, and a message on an open socket is not use", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    const s = socket(p, { cookie, origin: p.origin });
    await until(() => s.got.length === 1, "the socket");
    const age = async () => (await env.sql<{ s: number }[]>`select extract(epoch from now() - last_used_at)::float s from previews where id = ${p.id}`)[0]!.s;
    await env.sql`update previews set last_used_at = now() - interval '1 hour' where id = ${p.id}`;
    s.ws.send("ping");
    await until(() => s.got.length === 2, "the echo");
    expect(await age()).toBeGreaterThan(3_000);
    await visit(p, "/", { headers: { cookie } });
    await until(async () => (await age()) < 60, "the visit to be recorded");
    s.ws.close();
  });
});

describe("the tunnel", () => {
  test("takes a wrapper's own session and nothing else, and only while previews are on", async () => {
    const claim = (await preview()).claim;
    const knock = (token?: string) => fetch(`${env.ctx.publicUrl}/v1/host/tunnel`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "wip9r2GgSUqVJb/Ew9U+2w==", "sec-websocket-version": "13" } }).then((r) => r.status);
    expect([await knock(), await knock("nope"), await knock(await createSession(env.ctx, ada.memberId, "cli")), await knock(claim)]).toEqual([401, 401, 403, 403]);
    delete env.ctx.previewDomain;
    try {
      expect(await knock(tokens["bot"])).toBe(409);
      expect((await as(await session("own"), "GET", `/v1/previews/pv_${"0".repeat(26)}/open`)).status).toBe(409);
    } finally {
      env.ctx.previewDomain = "preview.localhost";
    }
  });

  test("dropped, the preview says so, and works again once its wrapper is back", async () => {
    const p = await preview();
    const { cookie } = await signedIn(p);
    const s = socket(p, { cookie, origin: p.origin });
    await until(() => s.got.length === 1, "the socket");
    const half = raw(p, "/half", cookie);
    await until(() => reached.some((r) => r.path === "/half"), "the app to be asked");
    await Bun.sleep(50);
    wrappers[0]!.want(false);
    await until(() => !!s.closed, "the socket to close");
    // Broken off, not finished: a browser must not keep half a module.
    const cut = await half;
    expect([cut.includes("half"), cut.endsWith("0\r\n\r\n")]).toEqual([true, false]);
    const r = await visit(p, "/", { headers: { cookie } });
    expect([r.status, r.headers.get("retry-after")]).toEqual([503, "3"]);
    wrappers[0]!.want(true);
    await until(async () => (await visit(p, "/", { headers: { cookie } })).status === 200, "the preview to be back");
  }, 20_000);
});
