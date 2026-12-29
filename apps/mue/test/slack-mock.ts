#!/usr/bin/env bun
// A mock Slack for tests and demos (ADR 0016): the Web API methods the adapter calls, Socket Mode connections, signed
// HTTP event and slash-command delivery with Slack's retries, the manifest, OAuth install and "Sign in with Slack"
// flows, a per-channel rate limit, and a way for scripted people to post, in channels or directly to one app. Every
// app is in every channel of its workspace. Run it alone with `bun test/slack-mock.ts` to poke at it.
import type { ServerWebSocket } from "bun";
import { signSlack } from "../src/connectors/slack/slack.ts";

export interface MockApp {
  name: string;
  app_id: string;
  team: string;
  bot_user: string;
  bot_token?: string;
  app_token?: string;
  signing_secret: string;
  client_id: string;
  client_secret: string;
  request_url?: string;
  command_url?: string;
  socket_mode: boolean;
  /** Every manifest it was created or updated with, in order. */
  manifests: Record<string, unknown>[];
}

export interface MockMessage {
  channel: string;
  ts: string;
  thread_ts?: string;
  user?: string;
  bot_id?: string;
  app?: string;
  text: string;
  /** Shown only to this user. */
  ephemeral_to?: string;
}

interface Envelope { id: string; app: string; body: string; acked: boolean }

export function startSlackMock(opts: { port?: number; team?: string } = {}) {
  const team = opts.team ?? "T0MOCK";
  const apps = new Map<string, MockApp>();
  const users = new Map<string, string>();
  const messages: MockMessage[] = [];
  const reactions: { app: string; channel: string; ts: string; name: string }[] = [];
  const calls: { method: string; args: Record<string, string> }[] = [];
  const refreshTokens = new Set<string>();
  const configTokens = new Set<string>();
  const codes = new Map<string, { app: string; scope: string }>(); // OAuth code -> app name, and the scopes asked for
  const signIns = new Map<string, { app: string; user: string }>(); // OpenID code -> who signed in
  let signedIn: string | null = null;
  const sockets = new Map<string, Set<ServerWebSocket<{ app: string }>>>();
  const pending = new Map<string, Envelope>();
  const answers = new Map<string, (payload: unknown) => void>();
  /** Channel -> how many more posts there get a 429, and its Retry-After. */
  const limits = new Map<string, { times: number; after: number }>();
  /** Channel -> the error every post there is answered with. */
  const refusals = new Map<string, string>();
  let seq = 0;
  const nextTs = () => `${1_800_000_000 + Math.floor(seq / 1000)}.${String(seq++ % 1000).padStart(6, "0")}`;
  const rand = (p: string) => `${p}${crypto.randomUUID().replace(/-/g, "").slice(0, 20).toUpperCase()}`;

  const byToken = (token: string | null, kind: "bot" | "app") => [...apps.values()].find((a) => (kind === "bot" ? a.bot_token : a.app_token) === token);

  /** One event to every installed app, as Slack does for each app in the channel (an app_mention too for the one named). */
  function fanOut(ev: Record<string, unknown>): void {
    for (const a of apps.values()) {
      if (!a.bot_token) continue;
      const text = String(ev["text"] ?? "");
      for (const type of ["message", ...(text.includes(`<@${a.bot_user}>`) && !ev["bot_id"] ? ["app_mention"] : [])]) {
        const body = JSON.stringify({ type: "event_callback", team_id: team, api_app_id: a.app_id, event_id: rand("Ev"), event: { ...ev, type } });
        deliver(a, body);
      }
    }
  }

  function deliver(a: MockApp, body: string): void {
    if (a.socket_mode) sendSocket(a, "events_api", JSON.parse(body), 0);
    else if (a.request_url) void sendHttp(a.request_url, a, body, "application/json", 0);
  }

  function sendSocket(a: MockApp, type: string, payload: unknown, retry: number, id = rand("env")): void {
    const conns = [...(sockets.get(a.name) ?? [])];
    const ws = conns[Math.floor(Math.random() * conns.length)];
    if (!ws) {
      // No connection: Slack keeps trying for a while.
      if (retry < 5) setTimeout(() => sendSocket(a, type, payload, retry + 1, id), 1_000);
      return;
    }
    const env: Envelope = pending.get(id) ?? { id, app: a.name, body: JSON.stringify(payload), acked: false };
    pending.set(id, env);
    ws.send(JSON.stringify({ type, envelope_id: id, payload, accepts_response_payload: type !== "events_api", retry_attempt: retry }));
    setTimeout(() => { if (!env.acked && retry < 3) sendSocket(a, type, payload, retry + 1, id); }, 3_000);
  }

  async function sendHttp(url: string, a: MockApp, body: string, type: string, retry: number): Promise<Response | null> {
    const res = await fetch(url, { method: "POST", headers: { "content-type": type, ...signSlack(a.signing_secret, body), ...(retry ? { "x-slack-retry-num": String(retry) } : {}) }, body, signal: AbortSignal.timeout(3_000) }).catch(() => null);
    if (!res?.ok && retry < 3 && type === "application/json") setTimeout(() => void sendHttp(url, a, body, type, retry + 1), 1_000 * (retry + 1));
    return res;
  }

  const post = (a: MockApp, args: Record<string, string>) => {
    const m: MockMessage = { channel: args["channel"]!, ts: nextTs(), ...(args["thread_ts"] ? { thread_ts: args["thread_ts"] } : {}), bot_id: `B${a.bot_user}`, app: a.name, text: args["text"]! };
    messages.push(m);
    // Slack sends a bot's own post back to every app as an event; adapters must ignore it.
    fanOut({ channel: m.channel, ts: m.ts, ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}), bot_id: m.bot_id, user: a.bot_user, text: m.text });
    return m;
  };

  const api: Record<string, (token: string | null, args: Record<string, string>) => Record<string, unknown>> = {
    "auth.test": (token) => {
      const a = byToken(token, "bot");
      return a ? { ok: true, user_id: a.bot_user, team_id: team, bot_id: `B${a.bot_user}` } : { ok: false, error: "invalid_auth" };
    },
    "apps.connections.open": (token) => {
      const a = byToken(token, "app");
      return a ? { ok: true, url: `ws://127.0.0.1:${server.port}/socket?app=${a.name}` } : { ok: false, error: "invalid_auth" };
    },
    "users.info": (token, args) => {
      if (!byToken(token, "bot")) return { ok: false, error: "invalid_auth" };
      const name = users.get(args["user"] ?? "");
      return name ? { ok: true, user: { id: args["user"], name: name.toLowerCase(), real_name: name, profile: { display_name: name, real_name: name } } } : { ok: false, error: "user_not_found" };
    },
    "chat.postMessage": (token, args) => {
      const a = byToken(token, "bot");
      if (!a) return { ok: false, error: "invalid_auth" };
      if (!args["channel"] || !args["text"]) return { ok: false, error: "no_text" };
      const refused = refusals.get(args["channel"]);
      if (refused) return { ok: false, error: refused };
      return { ok: true, ts: post(a, args).ts, channel: args["channel"] };
    },
    "chat.postEphemeral": (token, args) => {
      const a = byToken(token, "bot");
      if (!a) return { ok: false, error: "invalid_auth" };
      messages.push({ channel: args["channel"]!, ts: nextTs(), ...(args["thread_ts"] ? { thread_ts: args["thread_ts"] } : {}), app: a.name, text: args["text"]!, ephemeral_to: args["user"]! });
      return { ok: true, message_ts: nextTs() };
    },
    "chat.getPermalink": (token, args) => byToken(token, "bot")
      ? { ok: true, channel: args["channel"], permalink: `https://mock.slack.test/archives/${args["channel"]}/p${(args["message_ts"] ?? "").replace(".", "")}` }
      : { ok: false, error: "invalid_auth" },
    "reactions.add": (token, args) => {
      const a = byToken(token, "bot");
      if (!a) return { ok: false, error: "invalid_auth" };
      if (reactions.some((r) => r.app === a.name && r.channel === args["channel"] && r.ts === args["timestamp"] && r.name === args["name"])) return { ok: false, error: "already_reacted" };
      reactions.push({ app: a.name, channel: args["channel"]!, ts: args["timestamp"]!, name: args["name"]! });
      return { ok: true };
    },
    "conversations.replies": (token, args) => {
      if (!byToken(token, "bot")) return { ok: false, error: "invalid_auth" };
      const thread = args["ts"];
      const list = messages.filter((m) => m.channel === args["channel"] && !m.ephemeral_to && (m.ts === thread || m.thread_ts === thread));
      return { ok: true, messages: list.map((m) => ({ type: "message", ts: m.ts, ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}), ...(m.user ? { user: m.user } : {}), ...(m.bot_id ? { bot_id: m.bot_id } : {}), text: m.text })) };
    },
    "tooling.tokens.rotate": (_t, args) => {
      if (!refreshTokens.delete(args["refresh_token"] ?? "")) return { ok: false, error: "invalid_refresh_token" };
      const refresh = rand("xoxe-");
      const token = rand("xoxe.xoxp-");
      refreshTokens.add(refresh);
      configTokens.add(token);
      return { ok: true, token, refresh_token: refresh, exp: Math.floor(Date.now() / 1000) + 43_200 };
    },
    "apps.manifest.create": (token, args) => {
      if (!configTokens.has(token ?? "")) return { ok: false, error: "invalid_auth" };
      const m = JSON.parse(args["manifest"] ?? "{}") as Record<string, any>;
      const name = m["features"]?.bot_user?.display_name ?? rand("app");
      const a: MockApp = { name, app_id: rand("A"), team, bot_user: rand("U"), signing_secret: rand("sig"), client_id: rand("cid"), client_secret: rand("csec"), socket_mode: false, manifests: [] };
      apps.set(name, a);
      applyManifest(a, m);
      return { ok: true, app_id: a.app_id, credentials: { client_id: a.client_id, client_secret: a.client_secret, signing_secret: a.signing_secret, verification_token: "unused" }, oauth_authorize_url: `http://127.0.0.1:${server.port}/oauth/v2/authorize?client_id=${a.client_id}` };
    },
    "apps.manifest.update": (token, args) => {
      if (!configTokens.has(token ?? "")) return { ok: false, error: "invalid_auth" };
      const a = [...apps.values()].find((x) => x.app_id === args["app_id"]);
      if (!a) return { ok: false, error: "invalid_app_id" };
      applyManifest(a, JSON.parse(args["manifest"] ?? "{}"));
      return { ok: true, app_id: a.app_id, permissions_updated: false };
    },
    "openid.connect.token": (_t, args) => {
      const s = signIns.get(args["code"] ?? "");
      const a = s ? apps.get(s.app) : undefined;
      if (!s || !a || a.client_id !== args["client_id"] || a.client_secret !== args["client_secret"]) return { ok: false, error: "invalid_code" };
      signIns.delete(args["code"]!);
      const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      return { ok: true, access_token: rand("xoxp-"), id_token: `${b64({ alg: "none" })}.${b64({ "https://slack.com/team_id": team, "https://slack.com/user_id": s.user })}.` };
    },
    "oauth.v2.access": (_t, args) => {
      const install = codes.get(args["code"] ?? "");
      const a = install ? apps.get(install.app) : undefined;
      if (!install || !a || a.client_id !== args["client_id"] || a.client_secret !== args["client_secret"]) return { ok: false, error: "invalid_code" };
      codes.delete(args["code"]!);
      a.bot_token = rand("xoxb-");
      return { ok: true, access_token: a.bot_token, scope: install.scope, bot_user_id: a.bot_user, team: { id: team } };
    },
  };

  function applyManifest(a: MockApp, m: Record<string, any>): void {
    a.manifests.push(m);
    a.socket_mode = !!m["settings"]?.socket_mode_enabled;
    const url = m["settings"]?.event_subscriptions?.request_url;
    if (url) a.request_url = url;
    else delete a.request_url;
    const cmd = m["features"]?.slash_commands?.[0]?.url;
    if (cmd) a.command_url = cmd;
  }

  const server = Bun.serve<{ app: string }, never>({
    port: opts.port ?? 0, hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/socket") {
        const app = url.searchParams.get("app") ?? "";
        return srv.upgrade(req, { data: { app } }) ? undefined : new Response("no", { status: 400 });
      }
      if (url.pathname === "/openid/connect/authorize") {
        // "Sign in with Slack": whoever is signed in to Slack in this browser (`signInAs`).
        const a = [...apps.values()].find((x) => x.client_id === url.searchParams.get("client_id"));
        if (!a || !signedIn || url.searchParams.get("scope") !== "openid") return new Response("cannot sign in", { status: 400 });
        const code = rand("oidc");
        signIns.set(code, { app: a.name, user: signedIn });
        return Response.redirect(`${url.searchParams.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(url.searchParams.get("state") ?? "")}`, 302);
      }
      if (url.pathname === "/oauth/v2/authorize") {
        // The person approves at once: back to the app's redirect with a code.
        const a = [...apps.values()].find((x) => x.client_id === url.searchParams.get("client_id"));
        if (!a) return new Response("unknown client", { status: 400 });
        const code = rand("code");
        codes.set(code, { app: a.name, scope: url.searchParams.get("scope") ?? "" });
        return Response.redirect(`${url.searchParams.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(url.searchParams.get("state") ?? "")}`, 302);
      }
      const m = /^\/api\/([\w.]+)$/.exec(url.pathname);
      if (!m || req.method !== "POST") return new Response("not found", { status: 404 });
      const raw = await req.text();
      const args: Record<string, string> = (req.headers.get("content-type") ?? "").includes("json")
        ? Object.fromEntries(Object.entries(JSON.parse(raw || "{}") as Record<string, unknown>).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]))
        : Object.fromEntries(new URLSearchParams(raw));
      calls.push({ method: m[1]!, args });
      const limit = m[1] === "chat.postMessage" ? limits.get(args["channel"] ?? "") : undefined;
      if (limit && limit.times > 0) {
        limit.times--;
        return new Response("", { status: 429, headers: { "retry-after": String(limit.after) } });
      }
      const fn = api[m[1]!];
      return Response.json(fn ? fn(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? null, args) : { ok: false, error: "unknown_method" });
    },
    websocket: {
      open(ws) {
        if (!apps.has(ws.data.app)) return ws.close();
        if (!sockets.has(ws.data.app)) sockets.set(ws.data.app, new Set());
        sockets.get(ws.data.app)!.add(ws);
        ws.send(JSON.stringify({ type: "hello", num_connections: sockets.get(ws.data.app)!.size }));
      },
      message(_ws, raw) {
        const { envelope_id, payload } = JSON.parse(String(raw)) as { envelope_id?: string; payload?: unknown };
        const env = envelope_id ? pending.get(envelope_id) : undefined;
        if (env) env.acked = true;
        if (envelope_id) answers.get(envelope_id)?.(payload);
      },
      close(ws) {
        sockets.get(ws.data.app)?.delete(ws);
      },
    },
  });

  return {
    team,
    url: `http://127.0.0.1:${server.port}`,
    api: `http://127.0.0.1:${server.port}/api`,
    authorize: `http://127.0.0.1:${server.port}/oauth/v2/authorize`,
    signInUrl: `http://127.0.0.1:${server.port}/openid/connect/authorize`,
    messages, reactions, calls, users,
    app: (name: string) => apps.get(name),
    /** A configuration refresh token, as a workspace admin makes once. */
    configRefreshToken(): string {
      const t = rand("xoxe-");
      refreshTokens.add(t);
      return t;
    },
    /** A person posts: a new thread, or a reply in `thread_ts`. Returns the message's ts. */
    say(m: { channel: string; user: string; text: string; thread_ts?: string }): string {
      const msg: MockMessage = { channel: m.channel, ts: nextTs(), user: m.user, text: m.text, ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}) };
      messages.push(msg);
      fanOut({ channel: msg.channel, ts: msg.ts, user: msg.user, text: msg.text, ...(msg.thread_ts ? { thread_ts: msg.thread_ts } : {}) });
      return msg.ts;
    },
    /** A person writes to app `name` directly (its App Home messages tab): only that app hears it. Returns the DM's channel and the ts. */
    dm(name: string, user: string, text: string, thread_ts?: string): { channel: string; ts: string } {
      const a = apps.get(name)!;
      const msg: MockMessage = { channel: `D${a.app_id.slice(1, 6)}${user}`, ts: nextTs(), user, text, ...(thread_ts ? { thread_ts } : {}) };
      messages.push(msg);
      deliver(a, JSON.stringify({ type: "event_callback", team_id: team, api_app_id: a.app_id, event_id: rand("Ev"),
        event: { type: "message", channel_type: "im", channel: msg.channel, ts: msg.ts, user, text, ...(thread_ts ? { thread_ts } : {}) } }));
      return { channel: msg.channel, ts: msg.ts };
    },
    /** A person types `/mue <text>` where app `name` is: the app's private answer. */
    async slash(name: string, user: string, text: string, channel = "CSLASH"): Promise<string> {
      const a = apps.get(name)!;
      const form = new URLSearchParams({ command: "/mue", text, team_id: team, user_id: user, user_name: (users.get(user) ?? user).toLowerCase(), channel_id: channel }).toString();
      if (a.socket_mode) {
        const id = rand("env");
        const answered = new Promise<unknown>((go) => answers.set(id, go));
        sendSocket(a, "slash_commands", Object.fromEntries(new URLSearchParams(form)), 0, id);
        return ((await answered) as { text: string }).text;
      }
      const res = await sendHttp(a.command_url!, a, form, "application/x-www-form-urlencoded", 0);
      return ((await res!.json()) as { text: string }).text;
    },
    /** What was posted in a thread, or a channel's top level (`ts` omitted); ephemeral ones only for `to`. */
    thread(channel: string, ts?: string, to?: string): MockMessage[] {
      return messages.filter((m) => m.channel === channel && (ts ? m.ts === ts || m.thread_ts === ts : !m.thread_ts) && (!m.ephemeral_to || m.ephemeral_to === to));
    },
    /** Close every Socket Mode connection, as Slack does on a refresh. */
    disconnect(): void {
      for (const set of sockets.values()) for (const ws of set) ws.close();
    },
    connected: (name: string) => (sockets.get(name)?.size ?? 0) > 0,
    /** Who is signed in to Slack in the browser that signs in ("Sign in with Slack"); null: nobody. */
    signInAs(user: string | null): void {
      signedIn = user;
    },
    /** A person makes an app-level token in the app's settings (Slack has no API for it). */
    makeAppToken(name: string): string {
      const a = apps.get(name)!;
      a.app_token = rand("xapp-1-");
      return a.app_token;
    },
    /** Every post to `channel` is answered with Slack's `error` (null: posts go through again). */
    refusePosts(channel: string, error: string | null): void {
      if (error) refusals.set(channel, error);
      else refusals.delete(channel);
    },
    /** A workspace admin revokes the configuration tokens: every access and refresh token made so far is refused. */
    revokeConfigTokens(): void {
      configTokens.clear();
      refreshTokens.clear();
    },
    /** The next `times` posts to `channel` are answered 429 with Retry-After `after` seconds. */
    rateLimit(channel: string, times: number, after: number): void {
      limits.set(channel, { times, after });
    },
    stop: () => server.stop(true),
  };
}

export type SlackMock = ReturnType<typeof startSlackMock>;

if (import.meta.main) {
  const m = startSlackMock({ port: Number(process.env["PORT"] ?? 7599) });
  console.log(`mock Slack at ${m.url} (API ${m.api}); add apps from a script that imports startSlackMock`);
}
